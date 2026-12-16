import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAgentLoop, type ChatFn, type ChatResult } from "../../src/apps/ide/agent-loop.js";
import { botCapacityFallback, botComputeChat, type BotRunContext } from "../../src/apps/ide/bots.js";
import { SessionHub, modelIdOf, type ClientRef, type SessionData } from "../../src/apps/ide/sessions.js";
import { ToolExecutor } from "../../src/apps/ide/tool-executor.js";
import { CheckpointStore } from "../../src/apps/ide/checkpoints.js";
import type { IdeStreamEvent } from "../../src/apps/ide/tool-types.js";
import { capacityFallbackBackend } from "../../src/inference-api/backends.js";
import { ChatBackendError, type ChatBackend, type ChatPiece } from "../../src/inference-api/types.js";
import type { ComputePolicy, PlanOptions, Route } from "../../src/inference-api/auto-route.js";
import { defaultFallbackModel } from "../../src/common/capacity-fallback.js";

const FB = defaultFallbackModel()!;
const NO_CAPACITY = () => new ChatBackendError("Every machine that runs qwen3-coder:30b is busy and none could start this request in time. Nothing was charged; try again in 15 s.", 503, 15);
const GLITCH = () => new ChatBackendError("The machine running qwen3-coder:30b reported: XML syntax error on line 3: unexpected EOF", 502);
const ok = (content: string): ChatResult => ({ content, toolCalls: [] });

/** A chat that answers from a script (an Error is thrown), streaming each answer first. */
function scripted(replies: Array<ChatResult | Error>, opts: { streamBeforeError?: string } = {}) {
  let calls = 0;
  const chat: ChatFn = async (_req, onDelta) => {
    calls++;
    const next = replies.shift();
    if (!next) throw new Error("no more replies");
    if (next instanceof Error) {
      if (opts.streamBeforeError) onDelta?.(opts.streamBeforeError);
      throw next;
    }
    onDelta?.(next.content);
    return next;
  };
  return { chat, calls: () => calls };
}

async function run(chat: ChatFn, extra: Partial<Parameters<typeof runAgentLoop>[0]> = {}) {
  const events: IdeStreamEvent[] = [];
  await runAgentLoop({
    chat,
    systemPrompt: () => "system",
    messages: [{ role: "user", content: "fix it" }],
    sendEvent: (e) => events.push(e),
    isCancelled: () => false,
    runTool: async () => "ok",
    native: true,
    retryDelaysMs: [0, 0],
    ...extra,
  });
  return {
    text: events.filter((e) => e.type === "text").map((e) => (e as { content: string }).content).join(""),
    statuses: events.filter((e) => e.type === "status") as Array<Extract<IdeStreamEvent, { type: "status" }>>,
  };
}

describe("agent loop: a host's tool-call parse failure", () => {
  it("is retried once as a fresh call, and the turn goes on", async () => {
    const m = scripted([GLITCH(), ok("done")]);
    const r = await run(m.chat);
    expect(m.calls()).toBe(2);
    expect(r.text).toBe("done");
    expect(r.statuses.some((s) => s.message.startsWith("The machine's reply broke off"))).toBe(true);
  });

  it("twice in a row (interactive, no fallback): the failure is its own paragraph after streamed text, not glued onto it", async () => {
    const m = scripted([GLITCH(), GLITCH()], { streamBeforeError: "Let me look." });
    const r = await run(m.chat);
    expect(m.calls()).toBe(2);
    expect(r.text).toMatch(/Let me look\.\n\nError contacting model: The machine running qwen3-coder:30b reported: XML syntax error/);
  });
});

describe("agent loop: unattended capacity fallback", () => {
  it("no capacity: that call runs on the fallback, said in a status with the activity line", async () => {
    const m = scripted([NO_CAPACITY(), ok("second step")]);
    const fb = scripted([ok("on the fallback")]);
    // The model answers once on the fallback (no tool calls: the turn ends there).
    const r = await run(m.chat, { capacityFallback: { from: "qwen3-coder:30b", model: FB, chat: fb.chat } });
    expect(fb.calls()).toBe(1);
    expect(r.text).toBe("on the fallback");
    const s = r.statuses.find((x) => x.fallback);
    expect(s?.fallback).toBe(`qwen3-coder:30b was busy; used ${FB}`);
  });

  it("the next call goes back to the chosen model (once per call)", async () => {
    const m = scripted([NO_CAPACITY(), ok("back on the pin")]);
    const fb = scripted([{ content: "", toolCalls: [{ name: "read_file", arguments: { path: "a.ts" } }] }]);
    const r = await run(m.chat, { capacityFallback: { from: "qwen3-coder:30b", model: FB, chat: fb.chat } });
    expect(fb.calls()).toBe(1);
    expect(m.calls()).toBe(2);
    expect(r.text).toBe("back on the pin");
  });

  it("a host glitch twice gets the fallback after its one retry", async () => {
    const m = scripted([GLITCH(), GLITCH()]);
    const fb = scripted([ok("fallback answered")]);
    const r = await run(m.chat, { capacityFallback: { from: "qwen3-coder:30b", model: FB, chat: fb.chat } });
    expect(m.calls()).toBe(2);
    expect(fb.calls()).toBe(1);
    expect(r.text).toBe("fallback answered");
  });

  it("when the fallback can't run either (over the budget), the call fails as before with the original error", async () => {
    const m = scripted([NO_CAPACITY()]);
    const fb = scripted([new ChatBackendError("Not enough cSats: Harry's budget has 0.002 left today", 402)]);
    const r = await run(m.chat, { capacityFallback: { from: "qwen3-coder:30b", model: FB, chat: fb.chat } });
    expect(r.text).toMatch(/^Error contacting model: Every machine that runs qwen3-coder:30b is busy/);
  });

  it("other failures never fall back", async () => {
    const m = scripted([new ChatBackendError("Not enough cSats for this request", 402)]);
    const fb = scripted([ok("should not run")]);
    await run(m.chat, { capacityFallback: { from: "qwen3-coder:30b", model: FB, chat: fb.chat } });
    expect(fb.calls()).toBe(0);
  });
});

describe("bits: which compute falls back", () => {
  it("a pinned network model, and Network only with a model and no class limit", () => {
    expect(botCapacityFallback({ policy: "model", model: "network/qwen3-coder:30b" })).toEqual({ from: "qwen3-coder:30b", model: FB });
    expect(botCapacityFallback({ policy: "network_only", model: "qwen3-coder:30b" })).toEqual({ from: "qwen3-coder:30b", model: FB });
  });

  it("a Network-only bit limited to a class falls back too (to the same model, any class)", () => {
    expect(botCapacityFallback({ policy: "network_only", model: "qwen3-coder:30b", computeClass: "gpu" })).toEqual({ from: "qwen3-coder:30b", model: FB });
    expect(botCapacityFallback({ policy: "network_only", model: "network/qwen3-coder:30b@apple", computeClass: "apple" })).toEqual({ from: "qwen3-coder:30b", model: FB });
    // Still not when its model already is the fallback, or with no model (the network picks one).
    expect(botCapacityFallback({ policy: "network_only", model: FB, computeClass: "gpu" })).toBeUndefined();
    expect(botCapacityFallback({ policy: "network_only", computeClass: "gpu" })).toBeUndefined();
  });

  it("never local only, free machines only, Auto, a model on this computer or your machines, or the fallback itself", () => {
    expect(botCapacityFallback({ policy: "local_only", model: "qwen3-coder:30b" })).toBeUndefined();
    expect(botCapacityFallback({ policy: "mine_only", model: "qwen3-coder:30b" })).toBeUndefined();
    expect(botCapacityFallback({ policy: "auto" })).toBeUndefined();
    expect(botCapacityFallback({ policy: "local_first", model: "network/qwen3-coder:30b" })).toBeUndefined();
    expect(botCapacityFallback({ policy: "model", model: "qwen3-coder:30b" })).toBeUndefined();
    expect(botCapacityFallback({ policy: "model", model: "mine/qwen3-coder:30b" })).toBeUndefined();
    expect(botCapacityFallback({ policy: "model", model: "frontier/anthropic/claude-opus-5-5" })).toBeUndefined();
    expect(botCapacityFallback({ policy: "model", model: `network/${FB}` })).toBeUndefined();
  });

  it("the fallback chat is pinned to the fallback model and gets the same budget left as the bit", async () => {
    const seen: Array<{ policy: ComputePolicy; plan: PlanOptions }> = [];
    const auto = (policy: ComputePolicy, plan: () => PlanOptions, onRoute: (r: Route) => void): ChatBackend =>
      async function* (): AsyncGenerator<ChatPiece> {
        const p = plan();
        seen.push({ policy, plan: p });
        onRoute({ placement: "network", model: (p.model ?? "").replace(/^network\//, ""), computeClass: "any", cSatsPerSecond: 0, reason: "network" });
        yield { delta: "hi" };
        yield { done: true, cSatsSpent: 0.5 };
      };
    const events: IdeStreamEvent[] = [];
    const ctx = {
      bot: { id: "b1", name: "Harry", compute: { policy: "model", model: "network/qwen3-coder:30b" } },
      sendEvent: (e: IdeStreamEvent) => events.push(e),
      signal: new AbortController().signal,
      budgetLeft: () => 7,
    } as unknown as Pick<BotRunContext, "bot" | "sendEvent" | "signal" | "budgetLeft">;
    const chat = botComputeChat(ctx, auto);
    expect(chat.capacityFallback?.model).toBe(FB);
    await chat.capacityFallback!.chat({ messages: [{ role: "user", content: "x" }] });
    expect(seen.at(-1)).toMatchObject({ policy: "model", plan: { model: `network/${FB}`, allowanceCSats: 7 } });
    // Its cost counts like any call (the usage event the bit adds to its run).
    expect(events.find((e) => e.type === "usage")).toMatchObject({ cSats: 0.5, model: `network/${FB}@any` });
  });

  it("a local-only bit has no fallback at all", () => {
    const ctx = { bot: { id: "b2", name: "L", compute: { policy: "local_only" } }, sendEvent: () => undefined, signal: new AbortController().signal, budgetLeft: () => 7 } as unknown as Pick<BotRunContext, "bot" | "sendEvent" | "signal" | "budgetLeft">;
    expect(botComputeChat(ctx, () => async function* () {}).capacityFallback).toBeUndefined();
  });
});

describe("helpers: capacityFallbackBackend", () => {
  const backend = (pieces: ChatPiece[] | Error): ChatBackend =>
    async function* () {
      if (pieces instanceof Error) throw pieces;
      for (const p of pieces) yield p;
    };
  const collect = async (b: ChatBackend) => {
    const out: ChatPiece[] = [];
    for await (const p of b({ messages: [{ role: "user", content: "x" }], hints: { maxCSats: 2 } }, undefined)) out.push(p);
    return out;
  };

  it("a no-capacity refusal runs the same request once on the fallback, and says so where it ran", async () => {
    const notes: string[] = [];
    let req: unknown;
    const fb: ChatBackend = async function* (r) {
      req = r;
      yield { delta: "ok" };
      yield { done: true, cSatsSpent: 1, where: "network cloud" };
    };
    const out = await collect(capacityFallbackBackend(backend(NO_CAPACITY()), { from: "qwen3-coder:30b", to: FB, fallback: () => fb, onFallback: (n) => notes.push(n) }));
    expect(notes).toEqual([`qwen3-coder:30b was busy; used ${FB}`]);
    expect((req as { hints: { maxCSats: number } }).hints.maxCSats).toBe(2);
    expect(out.at(-1)).toMatchObject({ done: true, cSatsSpent: 1, where: `network cloud (qwen3-coder:30b was busy; used ${FB})` });
  });

  it("other errors and a failing fallback leave the original error", async () => {
    await expect(collect(capacityFallbackBackend(backend(new ChatBackendError("Not enough cSats", 402)), { from: "m", to: FB, fallback: () => backend([{ done: true }]) }))).rejects.toThrow("Not enough cSats");
    await expect(collect(capacityFallbackBackend(backend(NO_CAPACITY()), { from: "m", to: FB, fallback: () => backend(new ChatBackendError("Not enough cSats", 402)) }))).rejects.toThrow(/Every machine that runs/);
  });
});

describe("Code sessions: one turn on the fallback model", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "fb-proj-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("runs that turn's calls on the given network model; the session keeps its own", async () => {
    const used: string[] = [];
    const hub = new SessionHub(
      {
        chat: (s: SessionData) => async () => {
          used.push(modelIdOf(s));
          return ok("hi");
        },
        systemPrompt: async () => () => "system",
        executor: (s) => {
          const ex = new ToolExecutor(s.projectRoot);
          return { execute: (tool, args, o) => ex.execute(tool, args, o) };
        },
        checkpoints: new CheckpointStore(),
        branch: () => "main",
      },
      { dir: null },
    );
    const me: ClientRef = { clientId: "desk", kind: "desktop" };
    const s = hub.create({ projectRoot: root, model: "network/qwen3-coder:30b", client: me });
    hub.send(s.id, "again on the fallback", me, { model: `network/${FB}` });
    await hub.idle(s.id);
    expect(used).toEqual([`network/${FB}`]);
    expect(modelIdOf(hub.snapshot(s.id).session)).toBe("network/qwen3-coder:30b");
    // A one-turn override is only ever a network model (never a frontier key or another machine).
    hub.send(s.id, "next", me, { model: "frontier/anthropic/claude-opus-5-5" });
    await hub.idle(s.id);
    expect(used.at(-1)).toBe("network/qwen3-coder:30b");
  });
});

describe("agent loop: interactive capacity fallback (stayForTurn)", () => {
  const tool = { content: "", toolCalls: [{ name: "read_file", arguments: { path: "a.ts" } }] };
  it("falls back on no capacity, then the turn's later calls go straight to the fallback", async () => {
    const m = scripted([NO_CAPACITY()]);
    const fb = scripted([tool, ok("finished on the fallback")]);
    const r = await run(m.chat, { capacityFallback: { from: "qwen3-coder:30b", model: FB, chat: fb.chat, stayForTurn: true } });
    expect(m.calls()).toBe(1);
    expect(fb.calls()).toBe(2);
    expect(r.text).toBe("finished on the fallback");
    expect(r.statuses.filter((s) => s.fallback).map((s) => s.fallback)).toEqual([`qwen3-coder:30b was busy; used ${FB}`]);
    expect(r.statuses.find((s) => s.fallback)?.message).toBe(`qwen3-coder:30b was busy; used ${FB}.`);
  });

  it("a fallback that can't take it either (busy, or over a spend limit) ends the turn with the original error: the apps offer Try with", async () => {
    for (const fbErr of [new ChatBackendError(`Every machine that runs ${FB} is busy and none could start this request in time.`, 503), new ChatBackendError("Not enough cSats for this request", 402), new ChatBackendError("No machine within this call's price ceiling could start it", 503)]) {
      const m = scripted([NO_CAPACITY()]);
      const fb = scripted([fbErr]);
      const r = await run(m.chat, { capacityFallback: { from: "qwen3-coder:30b", model: FB, chat: fb.chat, stayForTurn: true } });
      expect(fb.calls()).toBe(1);
      expect(r.text).toMatch(/^Error contacting model: Every machine that runs qwen3-coder:30b is busy/);
    }
  });

  it("a turn whose chosen model answers never touches the fallback", async () => {
    const m = scripted([ok("on the chosen model")]);
    const fb = scripted([ok("should not run")]);
    await run(m.chat, { capacityFallback: { from: "qwen3-coder:30b", model: FB, chat: fb.chat, stayForTurn: true } });
    expect(fb.calls()).toBe(0);
  });
});

describe("Code sessions: automatic fallback when the session's network model is busy", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "fb-auto-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function hubWith(answer: (modelId: string) => ChatResult | Error, used: string[]) {
    return new SessionHub(
      {
        chat: (s: SessionData) => async (_req, onDelta) => {
          const id = modelIdOf(s);
          used.push(id);
          const a = answer(id);
          if (a instanceof Error) throw a;
          onDelta?.(a.content);
          return a;
        },
        systemPrompt: async () => () => "system",
        executor: (s) => {
          const ex = new ToolExecutor(s.projectRoot);
          return { execute: (tool, args, o) => ex.execute(tool, args, o) };
        },
        checkpoints: new CheckpointStore(),
        branch: () => "main",
      },
      { dir: null },
    );
  }
  const me: ClientRef = { clientId: "desk", kind: "desktop" };

  it("runs the turn on the fallback, says so, and the session keeps its model; the next turn tries it first again", async () => {
    const used: string[] = [];
    const hub = hubWith((id) => (id === "network/qwen3-coder:30b" ? NO_CAPACITY() : ok("from the fallback")), used);
    const s = hub.create({ projectRoot: root, model: "network/qwen3-coder:30b", client: me });
    hub.send(s.id, "hello", me);
    await hub.idle(s.id);
    expect(used).toEqual(["network/qwen3-coder:30b", `network/${FB}`]);
    const snap = hub.snapshot(s.id);
    expect(modelIdOf(snap.session)).toBe("network/qwen3-coder:30b");
    const text = JSON.stringify(snap);
    expect(text).toContain(`qwen3-coder:30b was busy; used ${FB}`);
    expect(text).toContain("from the fallback");
    expect(text).not.toContain("Error contacting model");
    hub.send(s.id, "again", me);
    await hub.idle(s.id);
    expect(used.slice(2, 3)).toEqual(["network/qwen3-coder:30b"]);
  });

  it("when the fallback fails too, the turn ends with the original no-capacity error (the Try with card)", async () => {
    const used: string[] = [];
    const hub = hubWith((id) => (id === "network/qwen3-coder:30b" ? NO_CAPACITY() : new ChatBackendError("Not enough cSats for this request", 402)), used);
    const s = hub.create({ projectRoot: root, model: "network/qwen3-coder:30b", client: me });
    hub.send(s.id, "hello", me);
    await hub.idle(s.id);
    expect(JSON.stringify(hub.snapshot(s.id))).toContain("Error contacting model: Every machine that runs qwen3-coder:30b is busy");
  });

  it("never for Auto, a frontier key, this computer or your own machines", async () => {
    for (const model of ["auto", "frontier/anthropic/claude-opus-5-5", "qwen3.5:9b", "mine/qwen3-coder:30b"]) {
      const used: string[] = [];
      const hub = hubWith(() => NO_CAPACITY(), used);
      const s = hub.create({ projectRoot: root, model, client: me });
      hub.send(s.id, "hello", me);
      await hub.idle(s.id);
      expect(used.some((u) => u === `network/${FB}`)).toBe(false);
    }
  });
});
