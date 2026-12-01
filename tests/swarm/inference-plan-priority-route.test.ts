import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPeerKeys, type PeerKeys } from "../../src/mesh/peer.js";
import { hashRequestBody, signRequest } from "../../src/security/request-signing.js";
import { parseSigningKey, publicKeyBase64 } from "../../src/security/portal-action.js";
import { signPortalRequest } from "../../src/security/service-request-signing.js";

/*
 * Plans step 3 on a real coordinator (Fastify inject): POST /inference/submit keeps the buyer's
 * plan priority only from a portal-signed request; from an agent (or with an unknown value) the call
 * is standard, and a bad portal signature is refused outright.
 */

const MESH = "mesh-secret-plan-priority";
const VALID_TOKEN = "valid-registration-token";
const REMOTE = "203.0.113.48";
const MODEL = "qwen2.5-coder:7b";
const key = parseSigningKey(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
const other = parseSigningKey(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
const BASE = "http://coordinator.test";
const ACCOUNT = "acct-plan-buyer";
const host = createPeerKeys("agent-plan-host");
const requester = createPeerKeys("agent-plan-requester");
let portal: Server;
let app: any;
let queue: typeof import("../../src/swarm/coordinator/context.js")["queue"];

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
  Object.assign(process.env, {
    PORTAL_SERVICE_URL: `http://127.0.0.1:${(portal.address() as AddressInfo).port}`,
    MESH_AUTH_TOKEN: MESH,
    PORTAL_ACTION_VERIFY_KEYS: publicKeyBase64(key),
    COORDINATOR_PUBLIC_URL: BASE,
    INFERENCE_COMPLETION_PRIOR_SPEED: "off",
  });
  for (const k of ["COORDINATOR_TRUST_PROXY", "FLY_APP_NAME", "MESH_PEER_ALLOWLIST", "DATABASE_URL", "PORTAL_SERVICE_TOKEN"]) delete process.env[k];
  ({ coordinatorServer: app } = await import("../../src/swarm/coordinator.js"));
  ({ queue } = await import("../../src/swarm/coordinator/context.js"));
  const credits = await import("../../src/credits/store.js");
  await app.ready();
  await register(host, [MODEL]);
  await register(requester, []);
  credits.creditEngine.adjust(ACCOUNT, 1_000_000, "test_grant");
  await credits.grantCredits(requester.peerId, 1_000_000, "test_funding");
}, 60_000);

afterAll(async () => {
  await app?.close();
  await new Promise<void>((resolve) => portal.close(() => resolve()));
  for (const k of ["PORTAL_ACTION_VERIFY_KEYS", "COORDINATOR_PUBLIC_URL"]) delete process.env[k];
});

async function register(keys: PeerKeys, installedModels: string[]) {
  const payload = JSON.stringify({ os: "linux", version: "1", mode: "swarm-only", agentId: keys.peerId, registrationToken: VALID_TOKEN, publicKeyPem: keys.publicKeyPem, sandboxMode: "docker", installedModels });
  const signed = signRequest({ method: "POST", path: "/register", bodyHash: hashRequestBody(payload), privateKeyPem: keys.privateKeyPem, agentId: keys.peerId }) as unknown as Record<string, string>;
  const res = await app.inject({ method: "POST", url: "/register", remoteAddress: REMOTE, headers: { "content-type": "application/json", ...signed }, payload });
  expect(res.statusCode, res.body).toBe(200);
}

const call = (over: Record<string, unknown>) => ({ taskId: `inf-${randomUUID()}`, model: MODEL, timeoutMs: 60_000, messages: [{ role: "user", content: "hi" }], ...over });

function asPortal(body: Record<string, unknown>, signWith = key) {
  const payload = JSON.stringify({ submitterAccountId: ACCOUNT, ...body });
  const sig = signPortalRequest({ key: signWith, url: `${BASE}/inference/submit`, method: "POST", body: payload, account: ACCOUNT });
  return app.inject({ method: "POST", url: "/inference/submit", remoteAddress: REMOTE, headers: { "content-type": "application/json", "x-edgecoder-account": ACCOUNT, ...sig }, payload });
}

function asAgent(body: Record<string, unknown>) {
  const payload = JSON.stringify({ submitterAccountId: requester.peerId, ...body });
  const signed = signRequest({ method: "POST", path: "/inference/submit", bodyHash: hashRequestBody(payload), privateKeyPem: requester.privateKeyPem, agentId: requester.peerId }) as unknown as Record<string, string>;
  return app.inject({ method: "POST", url: "/inference/submit", remoteAddress: REMOTE, headers: { "content-type": "application/json", "x-mesh-token": MESH, ...signed }, payload });
}

describe("/inference/submit plan priority", () => {
  test("kept from a portal-signed request", async () => {
    const top = await asPortal(call({ planPriority: "top" }));
    expect(top.statusCode, top.body).toBe(200);
    expect(queue.planRankOf(top.json().subtaskId)).toBe(2);
    const pri = await asPortal(call({ planPriority: "priority" }));
    expect(pri.statusCode, pri.body).toBe(200);
    expect(queue.planRankOf(pri.json().subtaskId)).toBe(1);
  });

  test("standard for anything the portal did not sign, or an unknown value", async () => {
    const self = await asAgent(call({ planPriority: "top" }));
    expect(self.statusCode, self.body).toBe(200);
    expect(queue.planRankOf(self.json().subtaskId)).toBe(0);
    const unknown = await asPortal(call({ planPriority: "ultra" }));
    expect(unknown.statusCode, unknown.body).toBe(200);
    expect(queue.planRankOf(unknown.json().subtaskId)).toBe(0);
    const none = await asPortal(call({}));
    expect(queue.planRankOf(none.json().subtaskId)).toBe(0);
  });

  test("a portal signature by another key never gives priority", async () => {
    // Outside production with no service token configured the coordinator lets it through as before
    // (auth.ts checkPortalRequest, "token" outcome); in production it is refused. Either way: standard.
    const bad = await asPortal(call({ planPriority: "top" }), other);
    if (bad.statusCode === 200) expect(queue.planRankOf(bad.json().subtaskId)).toBe(0);
    else expect(bad.statusCode).toBe(401);
  });
});
