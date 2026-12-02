import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAgentLoop, type ChatFn, type ChatResult } from "../../src/apps/ide/agent-loop.js";
import { registerCodeRemoteRoutes, type RemoteSessionSnapshot } from "../../src/apps/ide/code-remote.js";
import { CheckpointStore } from "../../src/apps/ide/checkpoints.js";
import { SessionHub, modelIdOf, type SessionData } from "../../src/apps/ide/sessions.js";
import { ToolExecutor } from "../../src/apps/ide/tool-executor.js";
import type { IdeStreamEvent } from "../../src/apps/ide/tool-types.js";
import { projectIdOf, setProjectTrusted } from "../../src/apps/ide/workspace-trust.js";
import { capacityFallbackBrowserLib, defaultFallbackModel } from "../../src/common/capacity-fallback.js";
import { codeControlRequestSchema } from "../../src/common/code-relay.js";
import { retractEvents, retractText } from "../../src/common/stream-retract.js";
import { ChatBackendError } from "../../src/inference-api/types.js";
import { DisclaimerFilter } from "../../src/web-tool/tools.js";

const FB = defaultFallbackModel()!;
const GLITCH = () => new ChatBackendError("The machine running qwen3-coder:30b reported: XML syntax error on line 3: unexpected EOF", 502);
const NO_CAPACITY = () => new ChatBackendError("Every machine that runs qwen3-coder:30b is busy and none could start this request in time.", 503, 15);
const ok = (content: string): ChatResult => ({ content, toolCalls: [] });

/** A chat that streams `partial` and then fails with each Error, and streams each answer whole. */
function scripted(replies: Array<ChatResult | Error>, partial = "") {
  let calls = 0;
  const chat: ChatFn = async (_req, onDelta) => {
    calls++;
    const next = replies.shift();
    if (!next) throw new Error("no more replies");
    if (next instanceof Error) {
      for (const p of partial.match(/.{1,4}/gs) ?? []) onDelta?.(p);
      throw next;
    }
    for (const p of next.content.match(/.{1,4}/gs) ?? []) onDelta?.(p);
    return next;
  };
  return { chat, calls: () => calls };
}

/** What a screen shows: text events added up, retracts applied. */
function shown(events: IdeStreamEvent[]): string {
  let t = "";
  for (const e of events) {
    if (e.type === "text") t += e.content;
    else if (e.type === "retract") t = retractText(t, e.chars);
  }
  return t;
}

async function loop(chat: ChatFn, extra: Partial<Parameters<typeof runAgentLoop>[0]> = {}) {
  const events: IdeStreamEvent[] = [];
  await runAgentLoop({ chat, systemPrompt: () => "system", messages: [{ role: "user", content: "fix it" }], sendEvent: (e) => events.push(e), isCancelled: () => false, runTool: async () => "ok", native: true, retryDelaysMs: [0, 0], ...extra });
  return events;
}

describe("retract: no duplicated text after a glitch retry", () => {
  it("retractText and retractEvents drop the tail across text events", () => {
    expect(retractText("Hello world", 6)).toBe("Hello");
    expect(retractText("ab", 5)).toBe("");
    expect(retractText("ab", 0)).toBe("ab");
    const ev: Array<{ type: string; content?: string }> = [{ type: "text", content: "Intro. " }, { type: "tool_call" }, { type: "text", content: "Let" }, { type: "status" }, { type: "text", content: " me" }];
    retractEvents(ev, 8);
    expect(ev).toEqual([{ type: "text", content: "Intro" }, { type: "tool_call" }, { type: "status" }]);
  });

  it("a glitch after streamed text: the loop retracts it, so the screen shows only the retry's text", async () => {
    const m = scripted([GLITCH(), ok("The fix is in a.ts.")], "Let me look at");
    const events = await loop(m.chat);
    expect(m.calls()).toBe(2);
    const retract = events.find((e) => e.type === "retract");
    expect(retract).toEqual({ type: "retract", chars: "Let me look at".length });
    // The retract comes before any of the retry's text.
    expect(events.findIndex((e) => e.type === "retract")).toBeLessThan(events.findIndex((e) => e.type === "text" && e.content.startsWith("The")));
    expect(shown(events)).toBe("The fix is in a.ts.");
  });

  it("nothing streamed before the glitch: no retract", async () => {
    const events = await loop(scripted([GLITCH(), ok("done")]).chat);
    expect(events.some((e) => e.type === "retract")).toBe(false);
    expect(shown(events)).toBe("done");
  });

  it("keeps earlier replies' text and the blank line between them", async () => {
    let n = 0;
    const chat: ChatFn = async (_req, onDelta) => {
      n++;
      if (n === 1) {
        onDelta?.("Reading.");
        return { content: "Reading.", toolCalls: [{ name: "read_file", arguments: { path: "a.ts" } }] };
      }
      if (n === 2) {
        onDelta?.("Half an ans");
        throw GLITCH();
      }
      onDelta?.("All done.");
      return ok("All done.");
    };
    const events = await loop(chat);
    expect(shown(events)).toBe("Reading.\n\nAll done.");
  });

  it("twice in a row: the failure follows only the second try's text", async () => {
    const events = await loop(scripted([GLITCH(), GLITCH()], "Let me look.").chat);
    expect(shown(events)).toMatch(/^Let me look\.\n\nError contacting model: .*XML syntax error/);
  });

  it("unattended fallback after streamed text: retracted before the fallback streams", async () => {
    const m = scripted([NO_CAPACITY()], "Partial");
    const fb = scripted([ok("on the fallback")]);
    const events = await loop(m.chat, { capacityFallback: { from: "qwen3-coder:30b", model: FB, chat: fb.chat } });
    expect(shown(events)).toBe("on the fallback");
  });

  it("a held disclaimer sentence is discarded with the broken call", () => {
    const f = new DisclaimerFilter(() => true);
    expect(f.push("I can't brow")).toBe("");
    f.discard();
    expect(f.end()).toBe("");
  });

  it("a Code session's running text, transcript and stored events have only the retry's text", async () => {
    const root = mkdtempSync(join(tmpdir(), "retract-"));
    try {
      const m = scripted([GLITCH(), ok("Clean answer.")], "Broken ans");
      const hub = new SessionHub(
        { chat: () => m.chat, systemPrompt: async () => () => "system", executor: (s) => { const ex = new ToolExecutor(s.projectRoot); return { execute: (t, a, o) => ex.execute(t, a, o) }; }, checkpoints: new CheckpointStore(), branch: () => "main" },
        { dir: null },
      );
      const live: IdeStreamEvent[] = [];
      const s = hub.create({ projectRoot: root, model: "network/qwen3-coder:30b", client: { clientId: "d", kind: "desktop" } });
      hub.subscribe(s.id, { clientId: "d", kind: "desktop" }, 0, (e) => {
        const x = e as { type: string; event?: IdeStreamEvent };
        if (x.type === "agent" && x.event) live.push(x.event);
      });
      hub.send(s.id, "go", { clientId: "d", kind: "desktop" });
      await hub.idle(s.id);
      const last = hub.snapshot(s.id).session.transcript.at(-1)!;
      expect(last.content).toBe("Clean answer.");
      expect(JSON.stringify(last.events)).not.toContain("Broken");
      expect((last.events as Array<{ type: string }>).some((e) => e.type === "retract")).toBe(false);
      // Live clients (the desktop's live session panel) got the retract to apply themselves.
      expect(shown(live)).toBe("Clean answer.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Code relay: a per-turn model from the web and iPhone", () => {
  const sid = "6f1c2a10-1111-4222-8333-944455556666";
  it("the relay schema takes a network model id and `again`, nothing else", () => {
    const parse = (args: Record<string, unknown>) => codeControlRequestSchema.safeParse({ action: "message", args: { sessionId: sid, text: "x", ...args } }).success;
    expect(parse({ model: `network/${FB}`, again: true })).toBe(true);
    expect(parse({ model: "network/qwen3-coder:30b@gpu" })).toBe(true);
    expect(parse({ model: "network/eriktonon/qwen3-coder:latest" })).toBe(true);
    for (const bad of ["frontier/anthropic/claude-opus-5-5", "mine/qwen3", "auto", "qwen3", "network/", "network/a b", "network/x@moon"]) expect(parse({ model: bad }), bad).toBe(false);
    expect(parse({ again: false })).toBe(false);
  });

  let tmp: string;
  let root: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "turn-model-"));
    process.env.EDGECODER_TRUST_FILE = join(tmp, "trusted.json");
    root = join(tmp, "work", "app");
    mkdirSync(root, { recursive: true });
    setProjectTrusted(root, true);
  });
  afterEach(() => {
    delete process.env.EDGECODER_TRUST_FILE;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("the Mac runs that turn on the model with the full last message; the session keeps its model", async () => {
    const used: string[] = [];
    const asked: string[] = [];
    const hub = new SessionHub(
      {
        chat: (s: SessionData) => async (req) => {
          used.push(modelIdOf(s));
          asked.push(String(req.messages.filter((x) => x.role === "user").at(-1)?.content ?? ""));
          return used.length === 1 ? { content: "Error contacting model: no_capacity", toolCalls: [] } : ok("done");
        },
        systemPrompt: async () => () => "system",
        executor: (s) => { const ex = new ToolExecutor(s.projectRoot); return { execute: (t, a, o) => ex.execute(t, a, o) }; },
        checkpoints: new CheckpointStore(),
        branch: () => "main",
      },
      { dir: null },
    );
    const app = Fastify();
    registerCodeRemoteRoutes(app, hub, { account: async () => "acct", checkpoints: new CheckpointStore(), machineSalt: () => "salt", branch: () => "main" });
    await app.ready();
    const command = async (body: Record<string, unknown>) => (await app.inject({ method: "POST", url: "/v1/ide/code/remote/command", payload: { requestedBy: "acct", ...body } })).json() as { status: string; data?: any };
    const id = (await command({ action: "create", projectId: projectIdOf(root, "salt"), model: "network/qwen3-coder:30b" })).data.sessionId as string;
    const long = `${"x".repeat(5_000)} the end`;
    await command({ action: "message", sessionId: id, text: long });
    await hub.idle(id);
    const snap = (await command({ action: "snapshot", sessionId: id })).data as RemoteSessionSnapshot;
    // The summary says this Mac takes it, and which model it would offer.
    expect(snap.session.turnModel).toBe(true);
    expect(snap.session.fallbackModel).toBe(FB);
    // The phone's copy of the message is cut short; `again` makes the Mac send its own.
    const shownText = snap.tail.find((m) => m.role === "user")!.content;
    expect(shownText.length).toBeLessThan(long.length);
    expect((await command({ action: "message", sessionId: id, text: shownText, model: `network/${FB}`, again: true })).status).toBe("done");
    await hub.idle(id);
    expect(used).toEqual(["network/qwen3-coder:30b", `network/${FB}`]);
    expect(asked.at(-1)).toBe(long);
    expect(modelIdOf(hub.snapshot(id).session)).toBe("network/qwen3-coder:30b");
    // Not a network id: refused by the Mac's schema.
    expect((await app.inject({ method: "POST", url: "/v1/ide/code/remote/command", payload: { requestedBy: "acct", action: "message", sessionId: id, text: "x", model: "frontier/anthropic/claude-opus-5-5" } })).statusCode).toBe(400);
    await app.close();
  });
});

describe("web pages: the shared fallback rules", () => {
  const lib = new Function(`${capacityFallbackBrowserLib("glm-5.3")}; return { isNoCapacity, isHostGlitch, capacityFailureOf, capacityFallbackFor };`)() as {
    isNoCapacity: (m: string) => boolean;
    isHostGlitch: (m: string) => boolean;
    capacityFailureOf: (r: string) => string | null;
    capacityFallbackFor: (id: string, fb?: string) => string;
  };
  it("matches the server's rules", () => {
    expect(lib.isNoCapacity("Error contacting model: Every machine that runs qwen is busy.")).toBe(true);
    expect(lib.isNoCapacity("no_capacity: not enough cSats")).toBe(false);
    expect(lib.capacityFailureOf("Looking.\n\nError contacting model: XML syntax error on line 3: unexpected EOF\n\n(Files: a.ts.)")).toMatch(/^XML syntax/);
    expect(lib.capacityFailureOf("Error contacting model: Not enough cSats")).toBeNull();
    expect(lib.capacityFailureOf("All good.")).toBeNull();
    expect(lib.capacityFallbackFor("network/qwen3-coder:30b@gpu")).toBe("glm-5.3");
    expect(lib.capacityFallbackFor("network/qwen3-coder:30b", "kimi-k3")).toBe("kimi-k3");
    for (const id of ["auto", "mine/qwen", "frontier/anthropic/x", "network/GLM-5.3:latest", "qwen"]) expect(lib.capacityFallbackFor(id), id).toBe("");
  });
});
