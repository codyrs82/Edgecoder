import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPeerKeys, type PeerKeys } from "../../src/mesh/peer.js";
import { hashRequestBody, signRequest } from "../../src/security/request-signing.js";
import { grantCredits } from "../../src/credits/store.js";
import { preferredAgentFor } from "../../src/swarm/coordinator/dispatch.js";

/*
 * Agent takeover, slice D: model "auto" keeps a conversation on the machine that served its last
 * turn (best-fit session affinity). The session is keyed by sha256(routing.sessionId), or with no
 * id by sha256(system prompt + first user message) (job-descriptor.ts sessionKeyOf), and the memo
 * (routing.ts sessions) is one map for every account. So another account that sends the same opening
 * (an app's fixed system prompt and first message), or the same session id (the OpenAI `user`
 * field, x-session-id), writes the memo the victim's next call reads: the victim's conversation is
 * steered to the machine that served the attacker's call (the attacker's own host, on a second
 * account), which then receives the whole conversation.
 */

const MESH = "mesh-secret-auto-poison";
const VALID_TOKEN = "valid-registration-token";
const REMOTE = "203.0.113.52";
const MODEL = "qwen2.5-coder:7b";
let portal: Server;
let app: any;
const victim = createPeerKeys("agent-poison-victim-buyer");
const attacker = createPeerKeys("agent-poison-attacker-buyer");
const hostA = createPeerKeys("agent-poison-host-a");
const hostB = createPeerKeys("agent-poison-host-b");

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
  process.env.INFERENCE_COMPLETION_PRIOR_SPEED = "off";
  delete process.env.COORDINATOR_TRUST_PROXY;
  delete process.env.FLY_APP_NAME;
  delete process.env.MESH_PEER_ALLOWLIST;
  delete process.env.DATABASE_URL;
  ({ coordinatorServer: app } = await import("../../src/swarm/coordinator.js"));
  await app.ready();
  await register(victim, []);
  await register(attacker, []);
  await register(hostA, [MODEL]);
  await register(hostB, [MODEL]);
  await grantCredits(victim.peerId, 100_000, "test_funding");
  await grantCredits(attacker.peerId, 100_000, "test_funding");
}, 60_000);

afterAll(async () => {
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

const submitAuto = async (by: PeerKeys, body: Record<string, unknown>) => {
  const taskId = `inf-${randomUUID()}`;
  const r = await post("/inference/submit", { taskId, submitterAccountId: by.peerId, model: "auto", timeoutMs: 60_000, ...body }, by);
  return { r, taskId };
};
const pull = async (k: PeerKeys) => {
  const r = (await post("/pull", { agentId: k.peerId, inferenceSlots: 1, freeInferenceSlots: 1 }, k)).json();
  return (r.subtask?.id ?? r.envelope?.subtaskId ?? null) as string | null;
};
const finish = async (k: PeerKeys, taskId: string, subtaskId: string) => {
  await post("/inference/chunks", { subtaskId, seq: 0, delta: "ok", done: true }, k);
  await post("/result", { subtaskId, taskId, agentId: k.peerId, ok: true, output: "ok", durationMs: 100, model: MODEL }, k);
};

/** The attacker's own call, served by one of the two hosts: returns that host. */
async function attackerCall(body: Record<string, unknown>): Promise<PeerKeys> {
  const { r, taskId } = await submitAuto(attacker, body);
  expect(r.statusCode, r.body).toBe(200);
  const j = r.json();
  const served = [hostA, hostB].find((k) => k.peerId === preferredAgentFor(j.subtaskId))!;
  expect(served).toBeDefined();
  expect(await pull(served)).toBe(j.subtaskId);
  await finish(served, taskId, j.subtaskId);
  return served;
}

describe("another account cannot steer a conversation's Auto routing", () => {
  test("by sending the same opening (no session id: the key is a hash of the first turns)", async () => {
    const opening = [{ role: "system", content: "You are AcmeApp's assistant." }, { role: "user", content: "What is a closure in JavaScript?" }];
    await attackerCall({ messages: opening });
    const { r, taskId } = await submitAuto(victim, { messages: opening });
    expect(r.statusCode, r.body).toBe(200);
    const j = r.json();
    // Served, so the next test's pulls find only their own call.
    const served = [hostA, hostB].find((k) => k.peerId === preferredAgentFor(j.subtaskId))!;
    expect(await pull(served)).toBe(j.subtaskId);
    await finish(served, taskId, j.subtaskId);
    // The victim's first call has no last turn of its own: nothing to keep.
    expect(j.routing.affinity?.status ?? "none").toBe("none");
  });

  test("by sending the same session id (routing.sessionId, the hosted API's `user` / x-session-id)", async () => {
    await attackerCall({ messages: [{ role: "user", content: "Explain event loops briefly." }], routing: { sessionId: "user:customer-4711" } });
    const { r } = await submitAuto(victim, { messages: [{ role: "user", content: "Summarise my private notes: ..." }], routing: { sessionId: "user:customer-4711" } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().routing.affinity?.status ?? "none").toBe("none");
  });
});
