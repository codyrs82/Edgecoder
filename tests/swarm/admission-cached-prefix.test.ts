import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createPeerKeys, type PeerKeys } from "../../src/mesh/peer.js";
import { hashRequestBody, signRequest } from "../../src/security/request-signing.js";
import { grantCredits } from "../../src/credits/store.js";
import { promptCacheKey } from "../../src/common/prompt-cache-key.js";
import { DEFAULT_PROMPT_CACHE_CONFIG, PromptCacheAffinity } from "../../src/swarm/coordinator/prompt-cache-affinity.js";

/*
 * A Code session on qwen3-coder:30b (Dec 2026): the network's one host of the model (4x RX 5700 XT,
 * one slot) read a cold ~47k-token prompt at ~280 tok/s, but each later turn of the session from its
 * KV cache (~75k tokens in ~2 s). Admission judged every turn as a cold read of the whole prompt
 * (~250 s against the 162 s limit) and refused it "no_capacity" before it ran. The conversation's
 * prefix cached on its last host is now credited: that class prefills only the rest of the prompt.
 * And a hit's prefill sample counts only the tokens it read, so cache hits no longer pass for a fast
 * cold prefill rate.
 */

const MESH = "mesh-secret-cached-prefix";
const VALID_TOKEN = "valid-registration-token";
const REMOTE = "203.0.113.77";
const MODEL = "qwen2.5-coder:1.5b";
let portal: Server;
let app: any;
let eta: any;
let inference: any;
let affinity: PromptCacheAffinity;
const requester = createPeerKeys("agent-cp-requester");
const host = createPeerKeys("agent-cp-host");

beforeAll(async () => {
  portal = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const allowed = req.url === "/internal/nodes/validate" && body.registrationToken === VALID_TOKEN;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(allowed ? { allowed: true, reason: "portal_validated", node: {} } : { allowed: false, reason: "invalid_token" }));
    });
  });
  await new Promise<void>((resolve) => portal.listen(0, "127.0.0.1", resolve));
  process.env.PORTAL_SERVICE_URL = `http://127.0.0.1:${(portal.address() as AddressInfo).port}`;
  process.env.MESH_AUTH_TOKEN = MESH;
  process.env.COORDINATOR_STARTUP_GRACE_MS = "0";
  delete process.env.INFERENCE_COMPLETION_PRIOR_SPEED;
  delete process.env.COORDINATOR_TRUST_PROXY;
  delete process.env.FLY_APP_NAME;
  delete process.env.MESH_PEER_ALLOWLIST;
  delete process.env.DATABASE_URL;
  ({ coordinatorServer: app } = await import("../../src/swarm/coordinator.js"));
  eta = await import("../../src/swarm/coordinator/start-eta.js");
  inference = await import("../../src/swarm/coordinator/routes/inference.js");
  ({ promptCacheAffinity: affinity } = await import("../../src/swarm/coordinator/prompt-cache-affinity.js"));
  await app.ready();
  await register(requester, []);
  await register(host, [MODEL]);
  await grantCredits(requester.peerId, 1_000_000, "test_funding");
}, 60_000);

afterAll(async () => {
  delete process.env.COORDINATOR_STARTUP_GRACE_MS;
  await app?.close();
  await new Promise<void>((resolve) => portal.close(() => resolve()));
});

async function register(keys: PeerKeys, installedModels: string[]) {
  const payload = JSON.stringify({ os: "linux", version: "1", mode: "swarm-only", agentId: keys.peerId, registrationToken: VALID_TOKEN, publicKeyPem: keys.publicKeyPem, sandboxMode: "docker", installedModels });
  const signed = signRequest({ method: "POST", path: "/register", bodyHash: hashRequestBody(payload), privateKeyPem: keys.privateKeyPem, agentId: keys.peerId }) as unknown as Record<string, string>;
  const res = await app.inject({ method: "POST", url: "/register", remoteAddress: REMOTE, headers: { "content-type": "application/json", ...signed }, payload });
  expect(res.statusCode, res.body).toBe(200);
}

function post(url: string, body: unknown, signer: PeerKeys) {
  const payload = JSON.stringify(body);
  const signed = signRequest({ method: "POST", path: url, bodyHash: hashRequestBody(payload), privateKeyPem: signer.privateKeyPem, agentId: signer.peerId }) as unknown as Record<string, string>;
  return app.inject({ method: "POST", url, remoteAddress: REMOTE, headers: { "content-type": "application/json", "x-mesh-token": MESH, ...signed }, payload });
}

const pull = async () => {
  const r = (await post("/pull", { agentId: host.peerId, inferenceSlots: 1, freeInferenceSlots: 1 }, host)).json();
  return { id: (r.subtask?.id ?? r.envelope?.subtaskId ?? null) as string | null, taskId: (r.subtask?.taskId ?? r.envelope?.taskId ?? null) as string | null };
};
const finish = async (taskId: string, subtaskId: string, promptTokens: number) => {
  expect((await post("/inference/chunks", { subtaskId, seq: 0, delta: "ok", done: true, promptTokens, outputTokens: 1, promptMs: 50 }, host)).statusCode).toBe(200);
  expect((await post("/result", { subtaskId, taskId, agentId: host.peerId, ok: true, output: "ok", durationMs: 100, model: MODEL }, host)).statusCode).toBe(200);
};
async function drain() {
  for (let i = 0; i < 32; i++) {
    const r = await pull();
    if (!r.id || !r.taskId) break;
    await finish(r.taskId, r.id, 3);
  }
}

/** A conversation of `turns` user messages, each ~30 numbered one-line functions (~510 tokens). */
const conversation = (turns: number) =>
  Array.from({ length: turns }, (_, t) => ({
    role: "user",
    content: "More of the module:\n" + Array.from({ length: 30 }, (_, i) => `function f${t}_${i}(a, b) { return a * ${1_000 + t * 30 + i} + b; }`).join("\n"),
  }));
const submit = async (messages: unknown[], cacheKey?: string) => {
  const taskId = `inf-${randomUUID()}`;
  const r = await post("/inference/submit", { taskId, submitterAccountId: requester.peerId, model: MODEL, maxTokens: 100, timeoutMs: 180_000, messages, ...(cacheKey ? { cacheKey } : {}) }, requester);
  return { taskId, r };
};
const promptOf = (messages: unknown[]) => eta.promptTokenEstimate(JSON.stringify({ messages, tools: [] }));
/** The host served `messages` for key `k` (its KV cache holds them): the memo a served call leaves. */
const servedBefore = (k: string, messages: unknown[], model = MODEL) => affinity.remember(k, host.peerId, model, Date.now(), promptOf(messages), inference.messagesSignature(messages, undefined));

beforeEach(async () => {
  await drain();
  affinity.reset({ ...DEFAULT_PROMPT_CACHE_CONFIG });
  eta.serviceTimes.clear();
  eta.decodeRates.clear();
  eta.prefillRates.clear();
  // The host's measured rates: 14 tok/s decode, and a cold read of long prompts at 27 tok/s.
  for (let i = 0; i < 3; i++) {
    eta.decodeRates.record(MODEL, "cpu", 14);
    eta.prefillRates.record(MODEL, "cpu", 27, Date.now(), 4_000);
  }
});

describe("the conversation's cached prefix at admission", () => {
  const key = () => promptCacheKey("test", randomUUID())!;

  test("a long turn whose prefix its host has cached is admitted; the same turn cold is refused", async () => {
    const k = key();
    // The first turn (~1k tokens) runs; the host now holds its prefix.
    const first = conversation(1);
    const a = await submit(first, k);
    expect(a.r.statusCode, a.r.body).toBe(200);
    const pa = await pull();
    expect(pa.id).toBe(a.r.json().subtaskId);
    // The conversation grows by turns the host read (each served in turn): ~4.1k tokens cached.
    const grown = conversation(9);
    await finish(pa.taskId!, pa.id!, promptOf(first));
    // The served call left its prompt tokens and its messages on the key's memo.
    expect(affinity.cachedPrefix(k, MODEL, Date.now(), inference.continuesFrom(grown, undefined))?.tokens).toBe(promptOf(first));
    servedBefore(k, conversation(8));
    // Cold (no key): ~4.6k tokens at 27 tok/s is ~170 s: refused before anything runs.
    const cold = await submit(grown);
    expect(cold.r.statusCode, cold.r.body).toBe(503);
    expect(cold.r.json()).toMatchObject({ error: "no_capacity", reason: "busy" });
    // The same turn of the conversation: only its last ~0.5k tokens are read.
    const warm = await submit(grown, k);
    expect(warm.r.statusCode, warm.r.body).toBe(200);
    const pw = await pull();
    expect(pw.id).toBe(warm.r.json().subtaskId);
    await finish(pw.taskId!, pw.id!, promptOf(grown));
  });

  test("a prompt no longer than the cached one (compacted, rewritten) is judged cold", async () => {
    const k = key();
    const grown = conversation(9);
    servedBefore(k, grown);
    const r = await submit(grown, k);
    expect(r.r.statusCode, r.r.body).toBe(503);
  });

  test("a key whose last call sent other messages (parallel workers share a session's key) is judged cold", async () => {
    const k = key();
    const other = conversation(8).map((m) => ({ ...m, content: m.content.replace("More of", "Another") }));
    servedBefore(k, other);
    const r = await submit(conversation(9), k);
    expect(r.r.statusCode, r.r.body).toBe(503);
  });

  test("another model's memo is not credited", async () => {
    const k = key();
    servedBefore(k, conversation(8), "other-model:7b");
    const r = await submit(conversation(9), k);
    expect(r.r.statusCode, r.r.body).toBe(503);
  });
});

describe("the estimate and the samples", () => {
  test("decodeEstimateMs prefills only the uncached rest, and says how much it took as cached", () => {
    const full = eta.decodeEstimateMs(MODEL, "cpu", 4_800, 100);
    const warm = eta.decodeEstimateMs(MODEL, "cpu", 4_800, 100, Date.now(), true, 3_800);
    expect(full.prefillMs).toBeGreaterThan(170_000);
    expect(warm.prefillMs).toBeLessThan(40_000);
    expect(warm.cachedTokens).toBe(3_800);
    // The reply still attends over the whole prompt.
    expect(warm.effectiveDecodeTps).toBe(full.effectiveDecodeTps);
  });

  test("the affinity memo keeps the last call's prompt tokens; a submitted call keeps its host's prefix", () => {
    const a = new PromptCacheAffinity({ ...DEFAULT_PROMPT_CACHE_CONFIG });
    const sig1 = { count: 3, hash: "h1" };
    const yes = (p: { hash: string }) => p.hash === "h1";
    a.begin("s1", "k", "m", { reason: "first_call" }, 1_000, { own: sig1, continues: () => false });
    a.served("s1", "agent-a", "m", { promptTokens: 30_000, promptMs: 110_000 }, 2_000);
    expect(a.cachedPrefix("k", "m", 3_000, yes)).toEqual({ agentId: "agent-a", tokens: 30_000 });
    expect(a.cachedPrefix("k", "m", 3_000, () => false)).toBeUndefined(); // not a continuation
    expect(a.cachedPrefix("k", "m", 3_000)).toBeUndefined();
    expect(a.cachedPrefix("k", "other", 3_000, yes)).toBeUndefined();
    a.begin("s2", "k", "m", { reason: "preferred", previous: "agent-a" }, 3_000, { own: { count: 5, hash: "h2" }, continues: yes });
    expect(a.prefixFor("s2", "agent-a")).toBe(30_000);
    expect(a.prefixFor("s2", "agent-b")).toBe(0);
    a.served("s2", "agent-a", "m", { promptTokens: 38_000 }, 4_000);
    expect(a.prefixFor("s2", "agent-a")).toBe(30_000); // still readable by the samples after served
    expect(a.cachedPrefix("k", "m", 5_000, (p) => p.hash === "h2")?.tokens).toBe(38_000);
    a.config = { ...a.config, enabled: false };
    expect(a.cachedPrefix("k", "m", 5_000, () => true)).toBeUndefined();
  });

  test("a cache hit's prefill sample counts only the tokens it read", async () => {
    eta.prefillRates.clear();
    const k = promptCacheKey("test", randomUUID())!;
    const msgs = conversation(9);
    servedBefore(k, conversation(8));
    const r = await submit(msgs, k);
    expect(r.r.statusCode, r.r.body).toBe(200);
    const p = await pull();
    expect(p.id).toBe(r.r.json().subtaskId);
    await new Promise((res) => setTimeout(res, 600)); // first piece >= 500 ms after the claim
    await finish(p.taskId!, p.id!, promptOf(msgs));
    // ~0.5k read tokens over ~0.6 s, not ~4.6k: no ~8k tok/s sample at the size of a long prompt.
    const rate = eta.completionPrefillTps(MODEL, "cpu", promptOf(msgs), 14);
    expect(rate.samples).toBe(0);
  });
});
