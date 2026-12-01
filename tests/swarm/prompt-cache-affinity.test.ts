import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createPeerKeys, type PeerKeys } from "../../src/mesh/peer.js";
import { hashRequestBody, signRequest } from "../../src/security/request-signing.js";
import { grantCredits } from "../../src/credits/store.js";
import { DEFAULT_PROMPT_CACHE_CONFIG, PromptCacheAffinity, promptCacheConfigFromEnv, type HostCheck } from "../../src/swarm/coordinator/prompt-cache-affinity.js";
import { promptCacheKey } from "../../src/common/prompt-cache-key.js";

/*
 * Prompt cache affinity (docs/prompt-cache-affinity.md): a conversation's next named model call is
 * held for the host that served its previous one while that host could take it now (it holds the
 * model warm, has a free slot, is pulling, runs at most maxActive other calls); otherwise routing is
 * what it was and the host that serves the call becomes the key's new host. Memos expire after ttlMs.
 */

const ready: HostCheck = { holdsModel: true, warm: true, ready: true, activeCalls: 0 };

describe("the decision (no coordinator)", () => {
  const cfg = { ...DEFAULT_PROMPT_CACHE_CONFIG, ttlMs: 60_000, maxActive: 1 };

  test("a first call has no host; after it is served the next one is held for that host", () => {
    const a = new PromptCacheAffinity(cfg);
    expect(a.decide("k1", "m", () => ready, 1_000)).toEqual({ reason: "first_call" });
    a.begin("s1", "k1", "m", { reason: "first_call" }, 1_000);
    a.served("s1", "agent-a", "m", { promptTokens: 2_000, promptMs: 5_000 }, 2_000);
    expect(a.decide("k1", "m", () => ready, 3_000)).toEqual({ agentId: "agent-a", previous: "agent-a", reason: "preferred" });
  });

  test("each reason not to prefer the host, in the order they are judged", () => {
    const a = new PromptCacheAffinity(cfg);
    a.remember("k", "agent-a", "m", 0);
    const why = (c: Partial<HostCheck>, model = "m") => a.decide("k", model, () => ({ ...ready, ...c }), 1_000).reason;
    expect(why({}, "other-model")).toBe("model_changed");
    expect(why({ holdsModel: false })).toBe("not_holder");
    expect(why({ slow: true })).toBe("slow");
    expect(why({ warm: false })).toBe("cold");
    expect(why({ activeCalls: 2 })).toBe("busy");
    expect(why({ activeCalls: 1 })).toBe("preferred"); // within maxActive
    expect(why({ ready: false })).toBe("not_ready");
    a.config = { ...cfg, maxActive: 0 };
    expect(why({ activeCalls: 1 })).toBe("busy");
    a.config = { ...cfg, enabled: false };
    expect(why({})).toBe("disabled");
  });

  test("a memo expires after ttlMs", () => {
    const a = new PromptCacheAffinity(cfg);
    a.remember("k", "agent-a", "m", 0);
    expect(a.decide("k", "m", () => ready, 60_000).reason).toBe("preferred");
    expect(a.decide("k", "m", () => ready, 60_001).reason).toBe("first_call");
    expect(a.memo("k", 60_001)).toBeUndefined();
  });

  test("the host check is asked only with a fresh memo for the model", () => {
    const a = new PromptCacheAffinity(cfg);
    let asked = 0;
    a.decide("k", "m", () => (asked++, ready), 0);
    a.remember("k", "agent-a", "m2", 0);
    a.decide("k", "m", () => (asked++, ready), 0);
    expect(asked).toBe(0);
  });

  test("hits, misses and prefill are counted per served call; the key follows the host that served it", () => {
    const a = new PromptCacheAffinity(cfg);
    a.begin("s1", "k", "m", { reason: "first_call" }, 0);
    a.served("s1", "agent-a", "m", { promptTokens: 2_354, promptMs: 13_300 }, 1);
    a.begin("s2", "k", "m", { previous: "agent-a", reason: "preferred" }, 2);
    expect(a.served("s2", "agent-a", "m", { promptTokens: 2_400, promptMs: 93, cachedTokens: 2_354 }, 3)).toMatchObject({ hit: true, repeat: true, reason: "preferred" });
    a.begin("s3", "k", "m", { previous: "agent-a", reason: "busy" }, 4);
    expect(a.served("s3", "agent-b", "m", { promptTokens: 2_500, promptMs: 14_000 }, 5)).toMatchObject({ hit: false, repeat: true, reason: "busy" });
    expect(a.memo("k", 6)?.agentId).toBe("agent-b");
    // A call without a key, or one already measured, is not counted.
    expect(a.served("nope", "agent-a", "m", {}, 7)).toBeUndefined();
    expect(a.served("s2", "agent-a", "m", {}, 7)).toBeUndefined();
    const s = a.stats() as any;
    expect(s).toMatchObject({ submitted: 3, served: 3, repeat: 2, hits: 1, preferred: 1, preferredHits: 1, hitRate: 0.5, reasons: { first_call: 1, preferred: 1, busy: 1 } });
    expect(s.prefill.hit).toMatchObject({ calls: 1, prefillP50Ms: 93, cachedTokens: 2_354 });
    expect(s.prefill.miss).toMatchObject({ calls: 1, prefillP50Ms: 14_000 });
    expect(s.prefill.first).toMatchObject({ calls: 1, prefillP50Ms: 13_300 });
    expect(s.prefill.hit.prefillMsPer1kTokensP50).toBeLessThan(s.prefill.first.prefillMsPer1kTokensP50 / 100);
  });

  test("memory is bounded: the oldest keys go first", () => {
    const a = new PromptCacheAffinity({ ...cfg, maxKeys: 3 });
    for (let i = 0; i < 5; i++) a.remember(`k${i}`, "agent-a", "m", i);
    expect(a.memo("k0", 5)).toBeUndefined();
    expect(a.memo("k1", 5)).toBeUndefined();
    expect(a.memo("k4", 5)?.agentId).toBe("agent-a");
    expect((a.stats() as any).keys).toBe(3);
  });

  test("config from the environment, clamped", () => {
    expect(promptCacheConfigFromEnv({})).toMatchObject({ enabled: true, ttlMs: 1_200_000, holdMs: 2_500, maxActive: 1 });
    expect(promptCacheConfigFromEnv({ PROMPT_CACHE_AFFINITY: "off", PROMPT_CACHE_AFFINITY_TTL_MS: "999999999", PROMPT_CACHE_AFFINITY_HOLD_MS: "-5", PROMPT_CACHE_AFFINITY_MAX_ACTIVE: "3" })).toMatchObject({ enabled: false, ttlMs: 7_200_000, holdMs: 0, maxActive: 3 });
    expect(promptCacheConfigFromEnv({ PROMPT_CACHE_AFFINITY: "FALSE" }).enabled).toBe(false);
  });
});

// ── The real coordinator app (Fastify inject), as tests/swarm/locality-routing.test.ts ──────────

const MESH = "mesh-secret-prompt-cache";
const ADMIN = "admin-secret-prompt-cache";
const VALID_TOKEN = "valid-registration-token";
const REMOTE = "203.0.113.61";
const MODEL = "qwen-cache:1.5b";
let portal: Server;
let app: any;
let dispatch: any;
let affinity: PromptCacheAffinity;
const requester = createPeerKeys("agent-pcache-requester");
const syd = createPeerKeys("agent-pcache-syd");
const iad = createPeerKeys("agent-pcache-iad");
const nomodel = createPeerKeys("agent-pcache-nomodel");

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
  process.env.ADMIN_API_TOKEN = ADMIN;
  process.env.INFERENCE_COMPLETION_PRIOR_SPEED = "off";
  process.env.COORDINATOR_STARTUP_GRACE_MS = "0";
  delete process.env.COORDINATOR_TRUST_PROXY;
  delete process.env.FLY_APP_NAME;
  delete process.env.MESH_PEER_ALLOWLIST;
  delete process.env.DATABASE_URL;
  ({ coordinatorServer: app } = await import("../../src/swarm/coordinator.js"));
  dispatch = await import("../../src/swarm/coordinator/dispatch.js");
  ({ promptCacheAffinity: affinity } = await import("../../src/swarm/coordinator/prompt-cache-affinity.js"));
  await app.ready();
  await register(requester, []);
  await register(syd, [MODEL], "syd");
  await register(iad, [MODEL], "iad");
  await register(nomodel, ["other-model:1b"], "syd");
  await grantCredits(requester.peerId, 1_000_000, "test_funding");
}, 60_000);

afterAll(async () => {
  delete process.env.COORDINATOR_STARTUP_GRACE_MS;
  delete process.env.ADMIN_API_TOKEN;
  await app?.close();
  await new Promise<void>((resolve) => portal.close(() => resolve()));
});

beforeEach(() => affinity.reset({ ...DEFAULT_PROMPT_CACHE_CONFIG }));

async function register(keys: PeerKeys, installedModels: string[], region?: string) {
  const payload = JSON.stringify({
    os: "linux", version: "1", mode: "swarm-only", agentId: keys.peerId, registrationToken: VALID_TOKEN, publicKeyPem: keys.publicKeyPem,
    sandboxMode: "docker", installedModels, ...(region ? { region } : {}),
  });
  const signed = signRequest({ method: "POST", path: "/register", bodyHash: hashRequestBody(payload), privateKeyPem: keys.privateKeyPem, agentId: keys.peerId }) as unknown as Record<string, string>;
  const res = await app.inject({ method: "POST", url: "/register", remoteAddress: REMOTE, headers: { "content-type": "application/json", ...signed }, payload });
  expect(res.statusCode, res.body).toBe(200);
}

function post(url: string, body: unknown, signer: PeerKeys) {
  const payload = JSON.stringify(body);
  const signed = signRequest({ method: "POST", path: url, bodyHash: hashRequestBody(payload), privateKeyPem: signer.privateKeyPem, agentId: signer.peerId }) as unknown as Record<string, string>;
  return app.inject({ method: "POST", url, remoteAddress: REMOTE, headers: { "content-type": "application/json", "x-mesh-token": MESH, ...signed }, payload });
}

const pull = async (k: PeerKeys, free = 2) => {
  const r = (await post("/pull", { agentId: k.peerId, inferenceSlots: 2, freeInferenceSlots: free }, k)).json();
  return (r.subtask?.id ?? r.envelope?.subtaskId ?? null) as string | null;
};
const submit = async (body: Record<string, unknown>) => {
  const taskId = `inf-${randomUUID()}`;
  const r = await post("/inference/submit", { taskId, submitterAccountId: requester.peerId, model: MODEL, timeoutMs: 60_000, messages: [{ role: "user", content: "hi" }], ...body }, requester);
  return { taskId, r };
};
const finish = async (k: PeerKeys, taskId: string, subtaskId: string, t: { promptTokens?: number; promptMs?: number; promptCacheTokens?: number } = {}) => {
  expect((await post("/inference/chunks", { subtaskId, seq: 0, delta: "ok", done: true, promptTokens: 3, outputTokens: 1, ...t }, k)).statusCode).toBe(200);
  expect((await post("/result", { subtaskId, taskId, agentId: k.peerId, ok: true, output: "ok", durationMs: 100, model: MODEL }, k)).statusCode).toBe(200);
};
/** One call of the conversation, placed and served: returns who was preferred and who served it. */
async function turn(key: string | undefined, region: string, serve?: PeerKeys) {
  const { taskId, r } = await submit({ clientRegion: region, ...(key ? { cacheKey: key } : {}) });
  expect(r.statusCode, r.body).toBe(200);
  const sub = r.json().subtaskId as string;
  const preferred = dispatch.preferredAgentFor(sub) as string | undefined;
  const host = serve ?? (preferred === iad.peerId ? iad : syd);
  expect(await pull(host)).toBe(sub);
  await finish(host, taskId, sub, { promptTokens: 2_000, promptMs: 900 });
  return { preferred, served: host.peerId };
}

describe("named calls on a coordinator", () => {
  const key = () => promptCacheKey("test", randomUUID())!;

  test("the next call goes back to the host that served the last one, over the nearer free host", async () => {
    for (const k of [syd, iad]) expect(await pull(k)).toBeNull();
    const k = key();
    // First call: locality (the buyer is in syd).
    expect(await turn(k, "syd")).toEqual({ preferred: syd.peerId, served: syd.peerId });
    // The buyer now looks nearest to iad, but syd holds the conversation's prefix.
    expect(await turn(k, "iad")).toEqual({ preferred: syd.peerId, served: syd.peerId });
    const s = affinity.stats() as any;
    expect(s).toMatchObject({ served: 2, repeat: 1, hits: 1, preferred: 1, reasons: { first_call: 1, preferred: 1 } });
  });

  test("a call without a key is placed as before (locality) and not measured", async () => {
    expect(await turn(undefined, "iad")).toEqual({ preferred: iad.peerId, served: iad.peerId });
    expect((affinity.stats() as any).submitted).toBe(0);
  });

  test("a host that reports no free slot is not waited on: normal routing, and the key moves to the new host", async () => {
    const k = key();
    await turn(k, "syd");
    expect(await pull(syd, 0)).toBeNull(); // syd is full
    expect(await turn(k, "iad")).toEqual({ preferred: iad.peerId, served: iad.peerId });
    expect(affinity.memo(k)?.agentId).toBe(iad.peerId);
    expect((affinity.stats() as any).reasons).toMatchObject({ not_ready: 1 });
    expect(await pull(syd)).toBeNull(); // syd free again
    // The conversation now follows iad, even for a buyer near syd.
    expect((await turn(k, "syd")).preferred).toBe(iad.peerId);
  });

  test("a host running more than maxActive other calls is busy: not preferred", async () => {
    const k = key();
    await turn(k, "syd");
    affinity.config = { ...affinity.config, maxActive: 0 };
    // syd takes another conversation's call and keeps running it.
    const other = await submit({ clientRegion: "syd" });
    const busySub = other.r.json().subtaskId;
    expect(await pull(syd)).toBe(busySub);
    const { taskId, r } = await submit({ clientRegion: "iad", cacheKey: k });
    const sub = r.json().subtaskId;
    expect(dispatch.preferredAgentFor(sub)).toBe(iad.peerId);
    expect(await pull(iad)).toBe(sub);
    await finish(iad, taskId, sub);
    await finish(syd, other.taskId, busySub);
    expect((affinity.stats() as any).reasons).toMatchObject({ busy: 1 });
  });

  test("an expired memo is a first call again", async () => {
    const k = key();
    affinity.remember(k, syd.peerId, MODEL, Date.now() - affinity.config.ttlMs - 1);
    expect(await turn(k, "iad")).toEqual({ preferred: iad.peerId, served: iad.peerId });
    expect((affinity.stats() as any).reasons).toMatchObject({ first_call: 1 });
  });

  test("a remembered host that does not hold the model is never preferred", async () => {
    const k = key();
    affinity.remember(k, nomodel.peerId, MODEL, Date.now());
    expect(await turn(k, "iad")).toEqual({ preferred: iad.peerId, served: iad.peerId });
    expect((affinity.stats() as any).reasons).toMatchObject({ not_holder: 1 });
  });

  test("off: measured, never preferred", async () => {
    affinity.config = { ...affinity.config, enabled: false };
    const k = key();
    await turn(k, "syd");
    expect(await turn(k, "iad")).toEqual({ preferred: iad.peerId, served: iad.peerId });
    expect(affinity.stats()).toMatchObject({ enabled: false, served: 2, repeat: 1, hits: 0, reasons: { disabled: 2 } });
  });

  test("the engine's reused prefix tokens are measured (never priced); the admin view says so", async () => {
    const k = key();
    await turn(k, "syd");
    const { taskId, r } = await submit({ clientRegion: "syd", cacheKey: k });
    const sub = r.json().subtaskId;
    expect(await pull(syd)).toBe(sub);
    await finish(syd, taskId, sub, { promptTokens: 2_100, promptMs: 60, promptCacheTokens: 2_000 });
    expect((await app.inject({ method: "GET", url: "/admin/prompt-cache", headers: { "x-admin-token": "wrong" } })).statusCode).toBe(401);
    const res = await app.inject({ method: "GET", url: "/admin/prompt-cache", headers: { "x-admin-token": ADMIN } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ enabled: true, served: 2, hits: 1, hitRate: 1 });
    expect(res.json().prefill.hit).toMatchObject({ calls: 1, prefillP50Ms: 60, cachedTokens: 2_000 });
  });

  test("a malformed key is refused before anything is reserved", async () => {
    const { r } = await submit({ cacheKey: "not a key/with spaces" });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("invalid_request");
  });
});
