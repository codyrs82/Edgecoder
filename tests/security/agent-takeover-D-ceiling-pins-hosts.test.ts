import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPeerKeys, type PeerKeys } from "../../src/mesh/peer.js";
import { hashRequestBody, signRequest } from "../../src/security/request-signing.js";
import { grantCredits } from "../../src/credits/store.js";

/*
 * Agent takeover, slice D: a buyer's price ceiling on a NAMED model call (routing.maxCSats, the
 * hosted API's x-edgecoder-max-csats) caps the reserve and the settled cost, and nothing checks that
 * the ceiling could pay for the call. A buyer holding 1 cSat names a 30B model, asks for 32,768
 * output tokens under a 0.001 cSat ceiling, and sends as many such calls as it likes: each is
 * admitted, each sets aside a thousandth of a cSat, and each occupies a host slot for minutes of
 * generation the host is paid at most 0.001 cSats for. Model "auto" refuses such a call (no_route_fits,
 * reason "price"); a named model does not.
 */

const MESH = "mesh-secret-ceiling-pin";
const VALID_TOKEN = "valid-registration-token";
const REMOTE = "203.0.113.61";
const BIG = "qwen3-coder:30b";
let portal: Server;
let app: any;
const attacker = createPeerKeys("agent-ceiling-pin-buyer");
const host = createPeerKeys("agent-ceiling-pin-host");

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
  for (const keys of [attacker, host]) {
    const payload = JSON.stringify({
      os: "linux", version: "1", mode: "swarm-only", agentId: keys.peerId, registrationToken: VALID_TOKEN, publicKeyPem: keys.publicKeyPem,
      sandboxMode: "docker", installedModels: keys === host ? [BIG] : [],
    });
    const signed = signRequest({ method: "POST", path: "/register", bodyHash: hashRequestBody(payload), privateKeyPem: keys.privateKeyPem, agentId: keys.peerId }) as unknown as Record<string, string>;
    const res = await app.inject({ method: "POST", url: "/register", remoteAddress: REMOTE, headers: { "content-type": "application/json", ...signed }, payload });
    expect(res.statusCode).toBe(200);
  }
  await grantCredits(attacker.peerId, 1, "test_funding");
}, 60_000);

afterAll(async () => {
  await app?.close();
  await new Promise<void>((resolve) => portal.close(() => resolve()));
});

function post(url: string, body: unknown, signer: PeerKeys) {
  const payload = JSON.stringify(body);
  const signed = signRequest({ method: "POST", path: url, bodyHash: hashRequestBody(payload), privateKeyPem: signer.privateKeyPem, agentId: signer.peerId }) as unknown as Record<string, string>;
  return app.inject({ method: "POST", url, remoteAddress: REMOTE, headers: { "content-type": "application/json", "x-mesh-token": MESH, ...signed }, payload });
}

describe("a price ceiling far below a named call's cost", () => {
  test("is refused at submit instead of holding a host slot for work the host is not paid for", async () => {
    const accepted: number[] = [];
    for (let i = 0; i < 10; i++) {
      const res = await post("/inference/submit", {
        taskId: `inf-${randomUUID()}`, submitterAccountId: attacker.peerId, model: BIG, computeClass: "cpu", timeoutMs: 180_000,
        messages: [{ role: "user", content: "Write the longest answer you can." }], maxTokens: 32_768,
        routing: { maxCSats: 0.001 },
      }, attacker);
      expect(res.statusCode, res.body).not.toBe(400);
      if (res.statusCode === 200) accepted.push(res.json().reservedCSats);
    }
    // Today: all ten are admitted, each holding 0.001 cSats (0.01 cSats for ten 32k-token 30B replies).
    expect(accepted, `admitted ${accepted.length} calls holding ${accepted.reduce((a, b) => a + b, 0)} cSats in all`).toEqual([]);
  });
});
