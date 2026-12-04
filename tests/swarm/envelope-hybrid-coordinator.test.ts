import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPeerKeys, type PeerKeys } from "../../src/mesh/peer.js";
import { hashRequestBody, signRequest } from "../../src/security/request-signing.js";
import { grantCredits } from "../../src/credits/store.js";
import { decryptTaskEnvelope, encryptResult, ENVELOPE_ALG_X25519_AES256GCM, ENVELOPE_ALG_X25519_MLKEM768_AES256GCM, generateMlKem768KeyPair, generateX25519KeyPair, mlkemAvailable, type TaskEnvelope, type X25519KeyPair } from "../../src/security/envelope.js";

/*
 * Hybrid post-quantum task envelopes on the real coordinator app (docs/security/post-quantum.md,
 * Phase 2): an agent that registers an ML-KEM-768 key gets X25519 + ML-KEM envelopes, its result is
 * accepted, and after the coordinator loses its key cache (a restart) the echoed kemSeal still opens
 * it. Needs node:crypto ML-KEM (Node 24.7+): skipped on Node 22.
 */

const MESH = "mesh-secret-envelope-pq";
const VALID_TOKEN = "valid-registration-token";
const REMOTE = "203.0.113.50";
const MODEL = "qwen-pq:1.5b";
let portal: Server;
let app: any;
let agentState: typeof import("../../src/swarm/coordinator/agent-state.js");
const requester = createPeerKeys("agent-pq-requester");
const hostA = createPeerKeys("agent-pq-a");
const hostB = createPeerKeys("agent-pq-b");
const xA: X25519KeyPair = generateX25519KeyPair();
const xB: X25519KeyPair = generateX25519KeyPair();

beforeAll(async () => {
  if (!mlkemAvailable()) return;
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
  // Run 5 prior speed off: completion admission is not what these test (start-eta.ts; tests/swarm/completion-run5.test.ts).
  process.env.INFERENCE_COMPLETION_PRIOR_SPEED = "off";
  process.env.ENVELOPE_REQUIRED = "1";
  delete process.env.COORDINATOR_TRUST_PROXY;
  delete process.env.FLY_APP_NAME;
  delete process.env.MESH_PEER_ALLOWLIST;
  delete process.env.DATABASE_URL;
  ({ coordinatorServer: app } = await import("../../src/swarm/coordinator.js"));
  agentState = await import("../../src/swarm/coordinator/agent-state.js");
  await app.ready();
  await register(requester, []);
  await grantCredits(requester.peerId, 1_000_000, "test_funding");
}, 60_000);

afterAll(async () => {
  await app?.close();
  await new Promise<void>((resolve) => portal.close(() => resolve()));
  delete process.env.ENVELOPE_REQUIRED;
});

async function register(keys: PeerKeys, installedModels: string[], x25519PublicKey?: string, mlkem768PublicKey?: string) {
  const payload = JSON.stringify({
    os: "linux", version: "1", mode: "swarm-only", agentId: keys.peerId, registrationToken: VALID_TOKEN, publicKeyPem: keys.publicKeyPem,
    sandboxMode: "docker", installedModels, ...(x25519PublicKey ? { x25519PublicKey } : {}), ...(mlkem768PublicKey ? { mlkem768PublicKey } : {}),
  });
  const signed = signRequest({ method: "POST", path: "/register", bodyHash: hashRequestBody(payload), privateKeyPem: keys.privateKeyPem, agentId: keys.peerId }) as unknown as Record<string, string>;
  const res = await app.inject({ method: "POST", url: "/register", remoteAddress: REMOTE, headers: { "content-type": "application/json", ...signed }, payload });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

function post(url: string, body: unknown, signer: PeerKeys) {
  const payload = JSON.stringify(body);
  const signed = signRequest({ method: "POST", path: url, bodyHash: hashRequestBody(payload), privateKeyPem: signer.privateKeyPem, agentId: signer.peerId }) as unknown as Record<string, string>;
  return app.inject({ method: "POST", url, remoteAddress: REMOTE, headers: { "content-type": "application/json", "x-mesh-token": MESH, ...signed }, payload });
}

const PROMPT = "my private prompt 7f3a";
async function submit(): Promise<{ taskId: string; subtaskId: string }> {
  const taskId = `inf-${randomUUID()}`;
  const res = await post("/inference/submit", { taskId, submitterAccountId: requester.peerId, model: MODEL, messages: [{ role: "user", content: PROMPT }], timeoutMs: 60_000 }, requester);
  expect(res.statusCode, res.body).toBe(200);
  return { taskId, subtaskId: res.json().subtaskId };
}


async function claimAs(keys: PeerKeys, subtaskId: string): Promise<TaskEnvelope> {
  let envelope: TaskEnvelope | undefined;
  for (let i = 0; i < 5 && envelope?.subtaskId !== subtaskId; i++) envelope = (await post("/pull", { agentId: keys.peerId }, keys)).json().envelope;
  expect(envelope?.subtaskId).toBe(subtaskId);
  return envelope!;
}

describe.skipIf(!mlkemAvailable())("hybrid post-quantum envelopes through the coordinator", () => {
  test("advertised, picked for an agent with an ML-KEM key, opened by it, and its result accepted", async () => {
    const kem = generateMlKem768KeyPair()!;
    const reg = await register(hostA, [MODEL], xA.publicKey.toString("base64"), kem.publicKey.toString("base64"));
    expect(reg.envelopeAlgs).toContain(ENVELOPE_ALG_X25519_MLKEM768_AES256GCM);
    const { taskId, subtaskId } = await submit();
    const env = await claimAs(hostA, subtaskId);
    expect(env.alg).toBe(ENVELOPE_ALG_X25519_MLKEM768_AES256GCM);
    expect(env.kemCiphertext).toBeTruthy();
    const keys = { x25519PrivateKey: xA.privateKey, mlkem: kem };
    expect(JSON.stringify(decryptTaskEnvelope(env, keys))).toContain(PROMPT);
    // The X25519 key alone can't open it.
    expect(() => decryptTaskEnvelope(env, xA.privateKey)).toThrow();
    const enc = encryptResult({ ok: true, output: "answer pq", durationMs: 900 }, env, keys);
    // A restart: the key cache is empty; the echoed kemSeal opens the result.
    agentState.envelopeSharedKeys.delete(subtaskId);
    const res = await post("/result", { ...enc, taskId, agentId: hostA.peerId, model: MODEL }, hostA);
    expect(res.statusCode, res.body).toBe(200);
    agentState.agentCapabilities.delete(hostA.peerId);
  });

  test("an agent without an ML-KEM key (Node 22) still gets the X25519 envelope", async () => {
    await register(hostB, [MODEL], xB.publicKey.toString("base64"));
    const { taskId, subtaskId } = await submit();
    const env = await claimAs(hostB, subtaskId);
    expect(env.alg).toBe(ENVELOPE_ALG_X25519_AES256GCM);
    expect(env.kemCiphertext).toBeUndefined();
    const enc = encryptResult({ ok: true, output: "answer classic", durationMs: 900 }, env, xB.privateKey);
    expect((await post("/result", { ...enc, taskId, agentId: hostB.peerId, model: MODEL }, hostB)).statusCode).toBe(200);
    agentState.agentCapabilities.delete(hostB.peerId);
  });
});
