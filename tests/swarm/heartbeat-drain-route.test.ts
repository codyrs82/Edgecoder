import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPeerKeys, type PeerKeys } from "../../src/mesh/peer.js";
import { hashRequestBody, signRequest } from "../../src/security/request-signing.js";

/*
 * POST /heartbeat against the real coordinator app (Fastify inject): pending tunnel invites and close
 * notices are handed out once and then removed from the coordinator's maps (no empty entry is kept per
 * agent), and a signed heartbeat replaces the agent's owner-only models.
 */

const VALID_TOKEN = "valid-registration-token";
const REMOTE = "203.0.113.77";
const MESH = "mesh-secret-test";
let portal: Server;
let app: any;
let state: typeof import("../../src/swarm/coordinator/agent-state.js");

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
  delete process.env.COORDINATOR_TRUST_PROXY;
  delete process.env.FLY_APP_NAME;
  ({ coordinatorServer: app } = await import("../../src/swarm/coordinator.js"));
  state = await import("../../src/swarm/coordinator/agent-state.js");
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app?.close();
  await new Promise<void>((resolve) => portal.close(() => resolve()));
});

function signed(path: string, agentId: string, keys: PeerKeys, body: Record<string, unknown>) {
  const payload = JSON.stringify(body);
  const headers = signRequest({ method: "POST", path, bodyHash: hashRequestBody(payload), privateKeyPem: keys.privateKeyPem, agentId }) as unknown as Record<string, string>;
  return app.inject({
    method: "POST",
    url: path,
    remoteAddress: REMOTE,
    headers: { "content-type": "application/json", "x-mesh-token": MESH, ...headers },
    payload
  });
}

function register(agentId: string, keys: PeerKeys, extra: Record<string, unknown> = {}) {
  return signed("/register", agentId, keys, {
    agentId, os: "macos", version: "1", mode: "swarm-only", localModelProvider: "ollama-local",
    registrationToken: VALID_TOKEN, publicKeyPem: keys.publicKeyPem, ...extra
  });
}

describe("POST /heartbeat drains", () => {
  test("tunnel invites and close notices are delivered once, then removed", async () => {
    const id = "agent-hb-drain";
    const keys = createPeerKeys(id);
    expect((await register(id, keys)).statusCode).toBe(200);
    state.pendingTunnelInvites.set(id, [{ fromAgentId: "peer-a", token: "tok-invite" }]);
    state.pendingTunnelCloseNotices.set(id, [{ peerAgentId: "peer-b", token: "tok-close", reason: "done" }]);

    const first = await signed("/heartbeat", id, keys, { agentId: id });
    expect(first.statusCode).toBe(200);
    expect(first.json().tunnelInvites).toEqual([{ fromAgentId: "peer-a", token: "tok-invite" }]);
    expect(first.json().tunnelCloseNotices).toEqual([{ peerAgentId: "peer-b", token: "tok-close", reason: "done" }]);
    expect(state.pendingTunnelInvites.has(id)).toBe(false);
    expect(state.pendingTunnelCloseNotices.has(id)).toBe(false);

    const second = await signed("/heartbeat", id, keys, { agentId: id });
    expect(second.statusCode).toBe(200);
    expect(second.json().tunnelInvites).toEqual([]);
    expect(second.json().tunnelCloseNotices).toEqual([]);
    expect(state.pendingTunnelInvites.has(id)).toBe(false);
    expect(state.pendingTunnelCloseNotices.has(id)).toBe(false);
  });

  test("a signed heartbeat replaces owner-only models, leaving out ones already on the network", async () => {
    const id = "agent-hb-owner";
    const keys = createPeerKeys(id);
    expect((await register(id, keys, { installedModels: ["hb-net:7b"] })).statusCode).toBe(200);
    const res = await signed("/heartbeat", id, keys, { agentId: id, ownerModels: ["hb-big:70b", "hb-net:7b"] });
    expect(res.statusCode).toBe(200);
    expect(state.agentCapabilities.get(id)?.ownerModels).toEqual(["hb-big:70b"]);
    expect(state.agentCapabilities.get(id)?.lastSeenMs).toBeGreaterThan(0);
  });
});
