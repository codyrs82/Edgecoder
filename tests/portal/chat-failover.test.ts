import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatCapacityDirectory } from "../../src/portal/chat-capacity.js";
import { coordinatorUrlAllowed, coordinatorUrlPolicyFromEnv } from "../../src/portal/coordinator-url-policy.js";
import { servedLine } from "../../src/common/served.js";
import { CHAT_MAX_COORDINATOR_ATTEMPTS, NO_COMPUTE_BODY, registerChatApiRoutes, sseDataLines } from "../../src/portal/routes/chat.js";
import { defaultFallbackModel } from "../../src/common/capacity-fallback.js";

const FB = defaultFallbackModel()!;

// #39: /portal/api/chat runs on a coordinator that has capacity and fails over once, before any token.

type ChatMode = "ok" | "no_models" | "bad_request" | "empty" | "drop_after_first" | "hang" | "slow";
interface Behaviour {
  /** The coordinator's own model server, as /health/runtime reports it. "hang" never answers. */
  ownModels?: number | "hang";
  chat?: ChatMode;
  /** Models connected agents can run, as /inference/models lists them. */
  agentModels?: string[];
  /** What /inference/submit answers; "ok" accepts the job. */
  submit?: "ok" | { status: number; error: string };
  /** What /inference/submit answers for one model (the capacity fallback's tests); default as submit. */
  submitByModel?: Record<string, "ok" | { status: number; error: string }>;
  /** What /inference/submit answers for target "mine" (your own machines); default as submit. */
  submitMine?: "ok" | { status: number; error: string };
  /** "slow" chat: ms before the first token. */
  delayMs?: number;
  /** Status of /inference/stream. */
  streamStatus?: number;
  name?: string;
}

const servers: Array<{ close: () => Promise<unknown> }> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

/** A coordinator that answers like the real one on the routes a chat uses, and notes every call. */
async function coordinator(b: Behaviour = {}) {
  const name = b.name ?? "co";
  const seen: Array<{ path: string; token: unknown; body?: any }> = [];
  const co = Fastify({ forceCloseConnections: true });
  const note = (req: any) => seen.push({ path: req.url, token: req.headers["x-portal-service-token"], body: req.body });
  co.get("/health/runtime", async (req) => {
    note(req);
    if (b.ownModels === "hang") return new Promise(() => undefined);
    const n = b.ownModels ?? 0;
    return { ok: true, ollama: n > 0 ? { reachable: true, modelCount: n } : { reachable: false, modelCount: 0, error: "connect ECONNREFUSED 127.0.0.1:11434" } };
  });
  co.post("/portal/chat", async (req, reply) => {
    note(req);
    const mode = b.chat ?? "ok";
    if (mode === "no_models") return reply.code(502).send({ error: "no_models_available" });
    if (mode === "bad_request") return reply.code(400).send({ error: "invalid_chat" });
    if (mode === "hang") return new Promise(() => undefined);
    if (mode === "slow") await new Promise((r) => setTimeout(r, b.delayMs ?? 300));
    reply.raw.writeHead(200, { "content-type": "text/event-stream" });
    if (mode === "empty") {
      reply.raw.end("data: [DONE]\n\n");
      return reply;
    }
    reply.raw.write(`data: ${JSON.stringify({ content: `${name}-1 ` })}\n\n`);
    if (mode === "drop_after_first") {
      setTimeout(() => reply.raw.destroy(), 20);
      return reply;
    }
    const usage = { model: "qwen3.5:9b", promptTokens: 420, outputTokens: 12, promptMs: 300, genMs: 900 };
    reply.raw.end(`data: ${JSON.stringify({ content: `${name}-2` })}\n\ndata: ${JSON.stringify({ usage })}\n\ndata: [DONE]\n\n`);
    return reply;
  });
  co.get("/inference/models", async (req) => (note(req), { models: (b.agentModels ?? []).map((model) => ({ model, agents: 1, classes: ["gpu"] })) }));
  co.post("/inference/submit", async (req, reply) => {
    note(req);
    const s = ((req.body as { target?: string } | undefined)?.target === "mine" ? b.submitMine : undefined) ?? b.submitByModel?.[(req.body as { model?: string } | undefined)?.model ?? ""] ?? b.submit ?? "ok";
    return s === "ok" ? { subtaskId: "sub-1" } : reply.code(s.status).send({ error: s.error, neededCSats: 9 });
  });
  co.post("/inference/stream", async (req, reply) => {
    note(req);
    if (b.streamStatus) return reply.code(b.streamStatus).send({ error: "agent_lost" });
    const target = (seen.filter((x) => x.path === "/inference/submit").at(-1)?.body as { target?: string } | undefined)?.target;
    const served = target === "mine"
      ? { label: "your machine (mac)", own: true, computeClass: "apple", tier: null, hardware: "Apple Silicon", gpu: "Apple M5 Max", region: null, country: null, promptMs: 1100, genMs: 1200, promptTokens: 13600, outputTokens: 156 }
      : { label: "lin-•••3f2a", own: false, computeClass: "gpu.dc", tier: "gpu.dc40", hardware: "Datacenter GPU (gpu.dc40)", gpu: "NVIDIA A100-SXM4-40GB", region: null, country: null, promptMs: 1100, genMs: 1200, promptTokens: 13600, outputTokens: 156 };
    return { chunks: [`${name}-net`], next: 1, done: true, creditsSpent: 0.5, served };
  });
  await co.listen({ port: 0, host: "127.0.0.1" });
  servers.push(co);
  const url = `http://127.0.0.1:${(co.server.address() as { port: number }).port}`;
  const paths = (p: string) => seen.filter((s) => s.path === p);
  return { url, seen, paths, behaviour: b, close: () => co.close() };
}

/** The portal's chat route over the given coordinators, in priority order. */
function portal(
  urls: string[],
  opts: { allowed?: (u: string) => boolean; timeoutMs?: number; own?: boolean; saveFails?: boolean; ownModels?: string[]; keepalive?: { graceMs: number; intervalMs: number }; lastMessage?: { role: "user" | "assistant"; content: string } } = {},
) {
  const store = {
    getConversationOwner: vi.fn(async () => "u1"),
    addMessage: vi.fn(async (m: { role: string; content: string }) => {
      // Like production on 2026-11-17: the assistant's save throws after the reply streamed.
      if (opts.saveFails && m.role === "assistant") throw new Error('invalid input syntax for type integer: "0.434"');
    }),
    getConversationMessages: vi.fn(async () => [opts.lastMessage ?? { role: "user" as const, content: "hi" }]),
  };
  const app = Fastify();
  const chatCapacity = opts.own
    ? undefined
    : createChatCapacityDirectory({ candidates: async () => urls, allowed: opts.allowed ?? (() => true), serviceToken: "svc", timeoutMs: opts.timeoutMs ?? 500 });
  registerChatApiRoutes(app, {
    store,
    getCurrentUser: async () => ({ userId: "u1" }),
    PORTAL_SERVICE_TOKEN: "svc",
    discoverCoordinatorUrlsForPortal: async () => urls,
    chatCapacity,
    ...(opts.ownModels ? { ownMachineModels: async () => opts.ownModels } : {}),
    chatKeepalive: opts.keepalive ?? { graceMs: 60_000, intervalMs: 60_000 },
  } as never);
  servers.push(app);
  const chat = (extra: Record<string, unknown> = {}) => app.inject({ method: "POST", url: "/portal/api/chat", payload: { conversationId: "c1", message: "hi", ...extra } });
  const saved = () => store.addMessage.mock.calls.map(([m]) => m).filter((m) => m.role === "assistant").map((m) => m.content);
  const savedUser = () => store.addMessage.mock.calls.map(([m]) => m).filter((m) => m.role === "user").map((m) => m.content);
  return { app, chat, saved, savedUser, store };
}

/** The JSON events of an SSE answer. */
const events = (body: string) => body.split("\n").filter((l) => l.startsWith("data: ") && l !== "data: [DONE]").map((l) => JSON.parse(l.slice(6)));
/** The events without the reply footer's usage (checked on its own below). */
const bare = (body: string) => events(body).map(({ usage: _usage, ...e }) => e);
const text = (body: string) => events(body).map((e) => e.content ?? "").join("");
const network = (model = "m") => ({ compute: { target: "network", model } });

describe("default chat picks a coordinator with a model", () => {
  it("skips the coordinator-only primary and answers from the one that runs a model", async () => {
    const us = await coordinator({ name: "us", ownModels: 0, chat: "no_models" });
    const eu = await coordinator({ name: "eu", ownModels: 1 });
    const p = portal([us.url, eu.url]);
    const res = await p.chat({ model: "qwen3.5:4b" });
    expect(res.statusCode).toBe(200);
    expect(text(res.body)).toBe("eu-1 eu-2");
    expect(res.body.endsWith("data: [DONE]\n\n")).toBe(true);
    expect(us.paths("/portal/chat")).toHaveLength(0);
    expect(eu.paths("/portal/chat")).toEqual([{ path: "/portal/chat", token: "svc", body: { messages: [{ role: "user", content: "hi" }], client: "web", model: "qwen3.5:4b" } }]);
    expect(p.saved()).toEqual(["eu-1 eu-2"]);
  });

  it("uses the primary when it has a model, and asks about capacity once for several chats", async () => {
    const us = await coordinator({ name: "us", ownModels: 2 });
    const eu = await coordinator({ name: "eu", ownModels: 1 });
    const p = portal([us.url, eu.url]);
    for (let i = 0; i < 3; i++) expect(text((await p.chat()).body)).toBe("us-1 us-2");
    expect(eu.paths("/portal/chat")).toHaveLength(0);
    expect(us.paths("/health/runtime")).toHaveLength(1);
    // The capacity question carries no credential: /health/runtime is public.
    expect(us.paths("/health/runtime")[0].token).toBeUndefined();
  });

  it("works without an injected directory (the discovered list is the candidate list)", async () => {
    const us = await coordinator({ name: "us", ownModels: 0 });
    const eu = await coordinator({ name: "eu", ownModels: 1 });
    expect(text((await portal([us.url, eu.url], { own: true }).chat()).body)).toBe("eu-1 eu-2");
  });
});

describe("default chat fails over before any token", () => {
  it("retries on the next coordinator when the chosen one has no model after all", async () => {
    const us = await coordinator({ name: "us", ownModels: 1, chat: "no_models" });
    const eu = await coordinator({ name: "eu", ownModels: 1 });
    const p = portal([us.url, eu.url]);
    const res = await p.chat();
    expect(res.statusCode).toBe(200);
    expect(text(res.body)).toBe("eu-1 eu-2");
    expect(us.paths("/portal/chat")).toHaveLength(1);
    // The next chat goes straight to the one that worked.
    expect(text((await p.chat()).body)).toBe("eu-1 eu-2");
    expect(us.paths("/portal/chat")).toHaveLength(1);
  });

  it("retries when the chosen coordinator went away after the capacity check", async () => {
    const us = await coordinator({ name: "us", ownModels: 1 });
    const eu = await coordinator({ name: "eu", ownModels: 1 });
    const p = portal([us.url, eu.url]);
    expect(text((await p.chat()).body)).toBe("us-1 us-2");
    await us.close(); // connection refused from now on; the cached answer still says "yes"
    const res = await p.chat();
    expect(res.statusCode).toBe(200);
    expect(text(res.body)).toBe("eu-1 eu-2");
  });

  it("retries when the stream ends without an event", async () => {
    const us = await coordinator({ name: "us", ownModels: 1, chat: "empty" });
    const eu = await coordinator({ name: "eu", ownModels: 1 });
    expect(text((await portal([us.url, eu.url]).chat()).body)).toBe("eu-1 eu-2");
  });

  it("does not retry once tokens were streamed", async () => {
    const us = await coordinator({ name: "us", ownModels: 1, chat: "drop_after_first" });
    const eu = await coordinator({ name: "eu", ownModels: 1 });
    const p = portal([us.url, eu.url]);
    const res = await p.chat();
    expect(res.statusCode).toBe(200);
    expect(bare(res.body)).toEqual([{ content: "us-1 " }, { error: "stream_interrupted" }, { done: true }]);
    expect(eu.paths("/portal/chat")).toHaveLength(0);
    expect(p.saved()).toEqual(["us-1 "]);
  });

  it("does not retry a request the coordinator calls invalid", async () => {
    const us = await coordinator({ name: "us", ownModels: 1, chat: "bad_request" });
    const eu = await coordinator({ name: "eu", ownModels: 1 });
    const res = await portal([us.url, eu.url]).chat();
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "all_coordinators_failed", triedCount: 1 });
    expect(eu.paths("/portal/chat")).toHaveLength(0);
  });

  it("tries two coordinators at most", async () => {
    const all = await Promise.all(["a", "b", "c"].map((name) => coordinator({ name, ownModels: 1, chat: "no_models" })));
    const res = await portal(all.map((c) => c.url)).chat();
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "all_coordinators_failed", triedCount: CHAT_MAX_COORDINATOR_ATTEMPTS });
    expect(all.map((c) => c.paths("/portal/chat").length)).toEqual([1, 1, 0]);
  });
});

describe("no compute", () => {
  it("answers at once, in words, when no coordinator has a model", async () => {
    const us = await coordinator({ name: "us", ownModels: 0 });
    const eu = await coordinator({ name: "eu", ownModels: 0 });
    const p = portal([us.url, eu.url]);
    const started = Date.now();
    const res = await p.chat();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual(NO_COMPUTE_BODY);
    expect(res.json().error).toMatch(/^No compute is available right now/);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect([...us.paths("/portal/chat"), ...eu.paths("/portal/chat")]).toHaveLength(0);
    // The user's message is kept; no assistant message is invented.
    expect(p.saved()).toEqual([]);
  });

  it("does not hang on coordinators that do not answer the capacity check", async () => {
    const us = await coordinator({ name: "us", ownModels: "hang" });
    const down = await coordinator({ name: "down" });
    await down.close();
    const started = Date.now();
    const res = await portal([us.url, down.url], { timeoutMs: 200 }).chat();
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("no_compute_available");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(us.paths("/portal/chat")).toHaveLength(0);
  });

  it("keeps 'no coordinator configured' apart from 'no compute'", async () => {
    const res = await portal([]).chat();
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "no_coordinators_available" });
  });
});

describe("coordinator URL policy", () => {
  it("never contacts a coordinator the policy refuses, with or without the service token", async () => {
    const rogue = await coordinator({ name: "rogue", ownModels: 5, agentModels: ["m"] });
    const eu = await coordinator({ name: "eu", ownModels: 1, agentModels: ["m"] });
    const p = portal([rogue.url, eu.url], { allowed: (u) => u !== rogue.url });
    expect(text((await p.chat()).body)).toBe("eu-1 eu-2");
    expect(text((await p.chat(network())).body)).toBe("eu-net");
    expect(rogue.seen).toEqual([]);
  });

  it("under the production policy a discovered loopback or plain-http URL gets no request", async () => {
    const local = await coordinator({ name: "local", ownModels: 1, agentModels: ["m"] });
    const policy = coordinatorUrlPolicyFromEnv({ NODE_ENV: "production" }, ["https://seed.example.com"]);
    const p = portal([local.url, "http://seed.example.com", "https://169.254.169.254"], { allowed: (u) => coordinatorUrlAllowed(u, policy) });
    const res = await p.chat();
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "no_coordinators_available" });
    expect((await p.chat(network())).statusCode).toBe(502);
    expect(local.seen).toEqual([]);
  });
});

describe("network chat picks and fails over", () => {
  it("runs on the coordinator whose agents have the model", async () => {
    const us = await coordinator({ name: "us", agentModels: [] });
    const eu = await coordinator({ name: "eu", agentModels: ["m"] });
    const res = await portal([us.url, eu.url]).chat(network());
    expect(res.statusCode).toBe(200);
    expect(bare(res.body)).toEqual([{ content: "eu-net" }, { done: true, compute: "Network · m", cSatsSpent: 0.5 }]);
    expect(us.paths("/inference/submit")).toHaveLength(0);
    expect(eu.paths("/inference/submit")[0]).toMatchObject({ token: "svc", body: { model: "m", submitterAccountId: "acct-u1" } });
    // Submit and stream of one chat go to the same coordinator.
    expect(eu.paths("/inference/stream")).toHaveLength(1);
    expect(us.paths("/inference/stream")).toHaveLength(0);
  });

  it("retries on the next coordinator when the first turns the job down", async () => {
    const us = await coordinator({ name: "us", agentModels: ["m"], submit: { status: 409, error: "no_agent_has_model" } });
    const eu = await coordinator({ name: "eu", agentModels: ["m"] });
    const res = await portal([us.url, eu.url]).chat(network());
    expect(res.statusCode).toBe(200);
    expect(text(res.body)).toBe("eu-net");
    expect(us.paths("/inference/submit")).toHaveLength(1);
  });

  it("sends the chat to the next coordinator at once when the first is restarting (no wait, one refused submit)", async () => {
    const us = await coordinator({ name: "us", agentModels: ["m"], submit: { status: 503, error: "coordinator_draining" } });
    const eu = await coordinator({ name: "eu", agentModels: ["m"] });
    const t0 = Date.now();
    const res = await portal([us.url, eu.url]).chat(network());
    expect(res.statusCode).toBe(200);
    expect(text(res.body)).toBe("eu-net");
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(us.paths("/inference/submit")).toHaveLength(1);
    expect(eu.paths("/inference/submit")).toHaveLength(1);
  });

  it("retries when the first coordinator cannot be reached for the submit", async () => {
    const us = await coordinator({ name: "us", agentModels: ["m"] });
    const eu = await coordinator({ name: "eu", agentModels: ["m"] });
    const p = portal([us.url, eu.url]);
    expect(text((await p.chat(network())).body)).toBe("us-net");
    await us.close();
    expect(text((await p.chat(network())).body)).toBe("eu-net");
  });

  it("does not resubmit a job a coordinator accepted (it could bill twice)", async () => {
    const us = await coordinator({ name: "us", agentModels: ["m"], streamStatus: 500 });
    const eu = await coordinator({ name: "eu", agentModels: ["m"] });
    const res = await portal([us.url, eu.url]).chat(network());
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "Network stream failed: agent_lost", compute: "Network · m" });
    expect(eu.paths("/inference/submit")).toHaveLength(0);
  });

  it("does not look elsewhere when the account is short of cSats", async () => {
    const us = await coordinator({ name: "us", agentModels: ["m"], submit: { status: 402, error: "insufficient_credits" } });
    const eu = await coordinator({ name: "eu", agentModels: ["m"] });
    const res = await portal([us.url, eu.url]).chat(network());
    expect(res.statusCode).toBe(402);
    expect(res.json().error).toMatch(/Not enough cSats/);
    expect(eu.paths("/inference/submit")).toHaveLength(0);
  });

  it("returns the first coordinator's refusal when no coordinator has a machine for the model", async () => {
    const us = await coordinator({ name: "us", agentModels: [], submit: { status: 409, error: "no_agent_has_model" } });
    const eu = await coordinator({ name: "eu", agentModels: ["other"], submit: { status: 409, error: "no_own_agent_has_model" } });
    const res = await portal([us.url, eu.url]).chat(network());
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "No machine on the network has m right now.", compute: "Network · m" });
    // Each asked once for m, then once more for the default cloud model (the capacity fallback), which neither has either.
    expect([us.paths("/inference/submit").length, eu.paths("/inference/submit").length]).toEqual([2, 2]);
    expect(us.paths("/inference/submit").map((x) => x.body.model)).toEqual(["m", FB]);
  });

  it("says no compute is available when no coordinator answers", async () => {
    const us = await coordinator({ name: "us" });
    const eu = await coordinator({ name: "eu" });
    await Promise.all([us.close(), eu.close()]);
    const started = Date.now();
    const res = await portal([us.url, eu.url]).chat(network());
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ ...NO_COMPUTE_BODY, compute: "Network · m" });
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("sseDataLines", () => {
  async function collect(chunks: Array<string | Buffer>) {
    const out: string[] = [];
    for await (const l of sseDataLines((async function* () { yield* chunks; })())) out.push(l);
    return out;
  }

  it("yields each data payload whatever the chunk boundaries", async () => {
    expect(await collect(['data: {"a":1}\n\ndata: {"b":2}\n\n', "data: [DONE]\n\n"])).toEqual(['{"a":1}', '{"b":2}', "[DONE]"]);
    expect(await collect(['da', 'ta: {"a"', ':1}\n', '\ndata: {"b":2}'])).toEqual(['{"a":1}', '{"b":2}']);
    expect(await collect([Buffer.from('data: {"c":"é"}\r\n\r\n')])).toEqual(['{"c":"é"}']);
    const bytes = Buffer.from('data: {"c":"日本"}\n\n');
    expect(await collect([bytes.subarray(0, 13), bytes.subarray(13)])).toEqual(['{"c":"日本"}']);
    expect(await collect([])).toEqual([]);
  });
});

describe("Auto (the page's default) asks the network's best fit", () => {
  const auto = { compute: { target: "auto" } };

  it("sends model auto to the coordinator with room and streams its answer", async () => {
    const us = await coordinator({ name: "us", agentModels: ["m"], ownModels: 1 });
    const res = await portal([us.url]).chat(auto);
    expect(res.statusCode).toBe(200);
    expect(bare(res.body)).toEqual([{ content: "us-net" }, { done: true, compute: "Network · best fit", cSatsSpent: 0.5 }]);
    expect(us.paths("/inference/submit")[0]).toMatchObject({ body: { model: "auto", submitterAccountId: "acct-u1" } });
    expect(us.paths("/portal/chat")).toHaveLength(0);
  });

  it("says out of cSats (no slow free fallback) when the network turns it down for cSats", async () => {
    const us = await coordinator({ name: "us", agentModels: ["m"], ownModels: 1, submit: { status: 402, error: "insufficient_credits" } });
    const p = portal([us.url]);
    const res = await p.chat(auto);
    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({ code: "out_of_csats", compute: "Network · best fit" });
    expect(res.json().error).toMatch(/Not enough cSats/);
    expect(us.paths("/portal/chat")).toHaveLength(0);
    expect(p.saved()).toEqual([]);
  });

  it("runs on your own online machines first, free, before the network", async () => {
    const us = await coordinator({ name: "us", agentModels: ["mine-m"], submit: { status: 402, error: "insufficient_credits" }, submitMine: "ok" });
    const res = await portal([us.url], { ownModels: ["mine-m"] }).chat(auto);
    expect(res.statusCode).toBe(200);
    expect(bare(res.body)).toEqual([{ content: "us-net" }, { done: true, compute: "My machines · mine-m", cSatsSpent: 0.5 }]);
    expect(us.paths("/inference/submit")).toHaveLength(1);
    expect(us.paths("/inference/submit")[0]).toMatchObject({ body: { model: "mine-m", target: "mine" } });
  });

  it("goes on to the network when your own machines turn it down", async () => {
    const us = await coordinator({ name: "us", agentModels: ["mine-m"], submitMine: { status: 409, error: "no_own_agent_has_model" } });
    const res = await portal([us.url], { ownModels: ["mine-m"] }).chat(auto);
    expect(res.statusCode).toBe(200);
    expect(events(res.body).at(-1)).toMatchObject({ done: true, compute: "Network · best fit" });
    expect(us.paths("/inference/submit")[0]).toMatchObject({ body: { model: "mine-m", target: "mine" } });
    expect(us.paths("/inference/submit").at(-1)).toMatchObject({ body: { model: "auto" } });
  });

  it("falls back to the coordinator's own chat (free) when no route fits", async () => {
    const us = await coordinator({ name: "us", agentModels: ["m"], ownModels: 1, submit: { status: 409, error: "no_route_fits" } });
    const p = portal([us.url]);
    const res = await p.chat(auto);
    expect(res.statusCode).toBe(200);
    expect(text(res.body)).toBe("us-1 us-2");
    expect(us.paths("/portal/chat")).toHaveLength(1);
    expect(p.saved()).toEqual(["us-1 us-2"]);
  });
});

describe("a slow first token keeps the browser's request alive (iOS Safari 'Load failed')", () => {
  const auto = { compute: { target: "auto" } };

  it("sends the SSE head and heartbeats while the coordinator's own model is still thinking", async () => {
    const us = await coordinator({ name: "us", agentModels: ["m"], ownModels: 1, chat: "slow", delayMs: 300, submit: { status: 409, error: "no_route_fits" } });
    const res = await portal([us.url], { keepalive: { graceMs: 20, intervalMs: 50 } }).chat(auto);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/text\/event-stream/);
    expect(res.body.indexOf(": keepalive")).toBeGreaterThanOrEqual(0);
    expect(res.body.match(/: keepalive/g)!.length).toBeGreaterThan(1);
    expect(res.body.indexOf(": keepalive")).toBeLessThan(res.body.indexOf('"content"'));
    expect(events(res.body)[0]).toEqual({ status: "Answering with EdgeCoder's own model (free, slower)..." });
    expect(text(res.body)).toBe("us-1 us-2");
  });

  it("a failure after the head went out is an error event, not a broken stream", async () => {
    // Both coordinators fail after the head went out: the browser gets the failure as an event.
    const us = await coordinator({ name: "us", ownModels: 1, chat: "no_models" });
    const eu = await coordinator({ name: "eu", ownModels: 1, chat: "no_models" });
    const res = await portal([us.url, eu.url], { keepalive: { graceMs: 0, intervalMs: 1_000 } }).chat();
    expect(res.statusCode).toBe(200);
    expect(bare(res.body)).toEqual([{ error: "all_coordinators_failed", triedCount: 2, httpStatus: 502 }]);
    expect(res.body.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it("a refusal inside the grace keeps its HTTP status", async () => {
    const us = await coordinator({ name: "us", agentModels: ["m"], submit: { status: 402, error: "insufficient_credits" } });
    const res = await portal([us.url], { keepalive: { graceMs: 5_000, intervalMs: 5_000 } }).chat(auto);
    expect(res.statusCode).toBe(402);
    expect(res.headers["content-type"]).toMatch(/json/);
  });
});

describe("Retry (resend)", () => {
  it("does not save the same message twice", async () => {
    const us = await coordinator({ name: "us", ownModels: 1 });
    const p = portal([us.url], { lastMessage: { role: "user", content: "hi" } });
    await p.chat({ resend: true });
    expect(p.savedUser()).toEqual([]);
    await p.chat();
    expect(p.savedUser()).toEqual(["hi"]);
  });
});

// 2026-11-17: a full answer, then the page said "The connection to EdgeCoder dropped". The save
// after the stream threw (a fractional cSats cost into an integer column), Fastify's error handler
// wrote headers on the open stream and the process went down. Every path now ends with a done
// event and [DONE], whatever happens after the text.
describe("every chat path ends with its terminator", () => {
  const ends = (body: string) => {
    expect(body.trimEnd().endsWith("data: [DONE]")).toBe(true);
    expect(events(body).some((e) => e.done === true)).toBe(true);
  };

  it("the coordinator's own chat", async () => {
    const co = await coordinator({ name: "eu", ownModels: 1 });
    const res = await portal([co.url]).chat();
    expect(res.statusCode).toBe(200);
    expect(text(res.body)).toBe("eu-1 eu-2");
    ends(res.body);
  });

  it("a network compute", async () => {
    const co = await coordinator({ name: "net", agentModels: ["m"] });
    const res = await portal([co.url]).chat(network());
    expect(text(res.body)).toBe("net-net");
    ends(res.body);
  });

  it("Auto on your own machine", async () => {
    const co = await coordinator({ name: "own", agentModels: ["qwen3-coder:30b"] });
    const res = await portal([co.url], { ownModels: ["qwen3-coder:30b"] }).chat({ compute: { target: "auto" } });
    expect(text(res.body)).toBe("own-net");
    expect(co.paths("/inference/submit")[0].body.target).toBe("mine");
    ends(res.body);
  });

  it("Auto falling back to the coordinator's own chat", async () => {
    const co = await coordinator({ name: "eu", ownModels: 1, submit: { status: 409, error: "no_route_fits" } });
    const res = await portal([co.url]).chat({ compute: { target: "auto" } });
    expect(text(res.body)).toContain("eu-1");
    ends(res.body);
  });

  it("a failed save after the reply: the text and the terminator still arrive", async () => {
    for (const extra of [{}, network(), { compute: { target: "auto" } }]) {
      const co = await coordinator({ name: "x", ownModels: 1, agentModels: ["m"] });
      const res = await portal([co.url], { saveFails: true }).chat(extra);
      expect(res.statusCode).toBe(200);
      expect(text(res.body).length).toBeGreaterThan(0);
      expect(events(res.body).some((e) => e.error)).toBe(false);
      ends(res.body);
    }
  });

  it("a failed save once the heartbeat head went out: same", async () => {
    const co = await coordinator({ name: "slow", ownModels: 1, chat: "slow", delayMs: 120 });
    const res = await portal([co.url], { saveFails: true, keepalive: { graceMs: 20, intervalMs: 30 } }).chat();
    expect(res.statusCode).toBe(200);
    expect(text(res.body)).toBe("slow-1 slow-2");
    ends(res.body);
  });
});

// The reply footer (src/common/served.ts servedLine): every path's done event carries what the
// reply ran on, its tokens and timings, and its cost, as the desktop app shows them.
describe("every chat path forwards the reply's usage", () => {
  const done = (body: string) => events(body).find((e) => e.done === true);

  it("a network compute: the serving machine's class, hardware, tokens, timings and cSats", async () => {
    const co = await coordinator({ name: "net", agentModels: ["m"] });
    const d = done((await portal([co.url]).chat(network())).body);
    expect(d.usage).toMatchObject({ cSats: 0.5, calls: [{ cSats: 0.5, model: "m", served: { computeClass: "gpu.dc", gpu: "NVIDIA A100-SXM4-40GB", promptTokens: 13600, outputTokens: 156, promptMs: 1100, genMs: 1200 } }] });
    expect(servedLine(d.usage.calls)).toBe("m · Datacenter GPU A100-SXM4-40GB · read 13.6k tok in 1.1 s · wrote 156 tok in 1.2 s · 0.5 cSats");
  });

  it("Auto on your own machine", async () => {
    const co = await coordinator({ name: "own", agentModels: ["qwen3-coder:30b"] });
    const d = done((await portal([co.url], { ownModels: ["qwen3-coder:30b"] }).chat({ compute: { target: "auto" } })).body);
    expect(d.usage.calls[0]).toMatchObject({ model: "qwen3-coder:30b", served: { own: true } });
    expect(servedLine(d.usage.calls)).toContain("your machine");
  });

  it("the coordinator's own chat, and Auto falling back to it: EdgeCoder's model, free", async () => {
    for (const extra of [{}, { compute: { target: "auto" } }]) {
      const co = await coordinator({ name: "eu", ownModels: 1, submit: { status: 409, error: "no_route_fits" } });
      const d = done((await portal([co.url]).chat(extra)).body);
      expect(d.usage).toMatchObject({ cSats: 0, where: "EdgeCoder's model", calls: [{ model: "qwen3.5:9b", served: { computeClass: "edgecoder", promptTokens: 420, outputTokens: 12 } }] });
      expect(servedLine(d.usage.calls)).toBe("qwen3.5:9b · EdgeCoder's model · read 420 tok in 0.3 s · wrote 12 tok in 0.9 s · free");
    }
  });

  it("saves the same usage with the reply, so the footer survives a reload", async () => {
    const co = await coordinator({ name: "net", agentModels: ["m"] });
    const p = portal([co.url]);
    const d = done((await p.chat(network())).body);
    const saved = p.store.addMessage.mock.calls.map(([m]) => m as { role: string; usageMeta?: unknown }).find((m) => m.role === "assistant");
    expect(saved?.usageMeta).toEqual(d.usage);
  });
});

describe("the coordinator's own chat reports Ollama's counts and timings", () => {
  it("turns Ollama's final line into the usage event (nanoseconds to ms)", async () => {
    const { ollamaDoneUsage } = await import("../../src/swarm/coordinator/routes/portal.js");
    expect(ollamaDoneUsage("qwen3.5:9b", { prompt_eval_count: 420, eval_count: 12, prompt_eval_duration: 300_000_000, eval_duration: 900_000_000 })).toEqual({ model: "qwen3.5:9b", promptTokens: 420, outputTokens: 12, promptMs: 300, genMs: 900 });
    expect(ollamaDoneUsage("m", {})).toEqual({ model: "m", promptTokens: undefined, outputTokens: undefined, promptMs: undefined, genMs: undefined });
  });
});

describe("network chat: a busy model runs the reply on the default cloud model", () => {
  const busy = { status: 503, error: "no_capacity" };
  it("no capacity on the chosen model: the reply comes from the fallback, the status says so, the footer names it", async () => {
    const us = await coordinator({ name: "us", agentModels: ["qwen3-coder:30b", FB], submitByModel: { "qwen3-coder:30b": busy } });
    const p = portal([us.url]);
    const res = await p.chat(network("qwen3-coder:30b"));
    expect(res.statusCode).toBe(200);
    expect(events(res.body)[0]).toEqual({ status: `qwen3-coder:30b was busy; used ${FB}.` });
    expect(text(res.body)).toBe("us-net");
    expect(events(res.body).find((e) => e.done)?.compute).toBe(`Network · ${FB}`);
    expect(us.paths("/inference/submit").map((x) => x.body.model)).toEqual(["qwen3-coder:30b", FB]);
  });

  it("the fallback busy too: the original refusal, as before (the page offers Try with)", async () => {
    const us = await coordinator({ name: "us", agentModels: ["qwen3-coder:30b", FB], submit: busy });
    const res = await portal([us.url]).chat(network("qwen3-coder:30b"));
    // Exactly what the same chat answers with no fallback model to try (the chosen model is the fallback's peer here).
    const alone = await coordinator({ name: "alone", agentModels: [FB], submit: busy });
    const before = await portal([alone.url]).chat(network(FB));
    expect(res.statusCode).toBe(before.statusCode);
    expect(res.json()).toEqual({ ...before.json(), error: before.json().error, compute: "Network · qwen3-coder:30b" });
    expect(res.json().error).toMatch(/no_capacity/);
    expect(us.paths("/inference/submit").map((x) => x.body.model)).toEqual(["qwen3-coder:30b", FB]);
  });

  it("a refusal that isn't about capacity (cSats) never falls back", async () => {
    const us = await coordinator({ name: "us", agentModels: ["qwen3-coder:30b", FB], submitByModel: { "qwen3-coder:30b": { status: 402, error: "insufficient_credits" } } });
    const res = await portal([us.url]).chat(network("qwen3-coder:30b"));
    expect(res.statusCode).toBe(402);
    expect(us.paths("/inference/submit").map((x) => x.body.model)).toEqual(["qwen3-coder:30b"]);
  });

  it("never for your own machines, or when the chosen model is the fallback", async () => {
    const us = await coordinator({ name: "us", agentModels: [FB], submit: busy });
    await portal([us.url]).chat(network(FB));
    await portal([us.url]).chat({ compute: { target: "mine", model: "qwen3-coder:30b" } });
    expect(us.paths("/inference/submit").map((x) => x.body.model)).toEqual([FB, "qwen3-coder:30b"]);
  });
});
