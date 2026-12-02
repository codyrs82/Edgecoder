import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPeerKeys, type PeerKeys } from "../../src/mesh/peer.js";
import { hashRequestBody, signRequest } from "../../src/security/request-signing.js";

/*
 * Community models on the real coordinator app (Fastify inject): /inference/models marks each
 * model curated or not; a named community model is refused (403 community_model_not_allowed) for an
 * account that hasn't allowed community models (read from the portal), allowed once it has, and
 * never refused on the account's own machines; Auto never picks one.
 */

const MESH = "mesh-secret-community";
const PORTAL = "portal-secret-community";
const VALID_TOKEN = "valid-registration-token";
const REMOTE = "203.0.113.48";
const COMMUNITY = "eriktonon/qwen3-coder-uncensored:latest";
const CURATED = "qwen2.5-coder:7b";
let portal: Server;
let app: any;
let community: typeof import("../../src/swarm/coordinator/community-models.js");
const hostA = createPeerKeys("agent-community-a"); // serves the community model only
const hostB = createPeerKeys("agent-community-b"); // serves both
const optIns = new Map<string, boolean>();
const lookups: string[] = [];

beforeAll(async () => {
  portal = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      const m = /^\/internal\/community-models\/([^/?]+)$/.exec(req.url ?? "");
      if (m) {
        const accountId = decodeURIComponent(m[1]);
        lookups.push(accountId);
        return res.end(JSON.stringify({ accountId, allowCommunityModels: optIns.get(accountId) === true }));
      }
      if (req.url === "/internal/security-research/entitlements") return res.end(JSON.stringify({ entitlements: [] }));
      const body = raw ? JSON.parse(raw) : {};
      const allowed = req.url === "/internal/nodes/validate" && body.registrationToken === VALID_TOKEN;
      res.end(JSON.stringify(allowed ? { allowed: true, reason: "portal_validated", node: {} } : { allowed: false, reason: "invalid_token" }));
    });
  });
  await new Promise<void>((resolve) => portal.listen(0, "127.0.0.1", resolve));
  Object.assign(process.env, {
    PORTAL_SERVICE_URL: `http://127.0.0.1:${(portal.address() as AddressInfo).port}`,
    MESH_AUTH_TOKEN: MESH,
    PORTAL_SERVICE_TOKEN: PORTAL,
    // vitest.config.ts turns it off for the other coordinator tests.
    COMMUNITY_MODELS_ENFORCE: "true",
  });
  delete process.env.COORDINATOR_TRUST_PROXY;
  delete process.env.FLY_APP_NAME;
  delete process.env.MESH_PEER_ALLOWLIST;
  delete process.env.DATABASE_URL;
  delete process.env.RESTRICTED_MODELS_JSON;
  ({ coordinatorServer: app } = await import("../../src/swarm/coordinator.js"));
  community = await import("../../src/swarm/coordinator/community-models.js");
  await app.ready();
  await register(hostA, [COMMUNITY]);
  await register(hostB, [COMMUNITY, CURATED]);
  const { grantCredits } = await import("../../src/credits/store.js");
  for (const a of ["acct-off", "acct-on", "acct-auto"]) await grantCredits(a, 1_000_000, "test_funding");
}, 60_000);

afterAll(async () => {
  await app?.close();
  await new Promise<void>((resolve) => portal.close(() => resolve()));
  delete process.env.PORTAL_SERVICE_TOKEN;
});

async function register(keys: PeerKeys, installedModels: string[]) {
  const payload = JSON.stringify({
    os: "linux", version: "1", mode: "swarm-only", agentId: keys.peerId, registrationToken: VALID_TOKEN, publicKeyPem: keys.publicKeyPem,
    sandboxMode: "docker", installedModels,
  });
  const signed = signRequest({ method: "POST", path: "/register", bodyHash: hashRequestBody(payload), privateKeyPem: keys.privateKeyPem, agentId: keys.peerId }) as unknown as Record<string, string>;
  const res = await app.inject({ method: "POST", url: "/register", remoteAddress: REMOTE, headers: { "content-type": "application/json", ...signed }, payload });
  expect(res.statusCode, res.body).toBe(200);
}

/** A model call from the portal (service token) for `accountId`. */
const submit = (accountId: string, model: string, extra: Record<string, unknown> = {}) =>
  app.inject({
    method: "POST",
    url: "/inference/submit",
    headers: { "content-type": "application/json", "x-portal-service-token": PORTAL },
    payload: JSON.stringify({ taskId: `inf-${randomUUID()}`, submitterAccountId: accountId, model, messages: [{ role: "user", content: "say hi" }], timeoutMs: 60_000, ...extra }),
  });

/** Past the community gate: whatever happens next (accepted, or no capacity in this tiny test network), not that refusal. */
function passedGate(res: { statusCode: number; json: () => any }) {
  expect(res.json().error).not.toBe("community_model_not_allowed");
  expect(res.statusCode).not.toBe(403);
}

function post(url: string, body: unknown, signer: PeerKeys) {
  const payload = JSON.stringify(body);
  const signed = signRequest({ method: "POST", path: url, bodyHash: hashRequestBody(payload), privateKeyPem: signer.privateKeyPem, agentId: signer.peerId }) as unknown as Record<string, string>;
  return app.inject({ method: "POST", url, remoteAddress: REMOTE, headers: { "content-type": "application/json", "x-mesh-token": MESH, ...signed }, payload });
}

describe("community models on the coordinator", () => {
  test("/inference/models marks each model curated or not", async () => {
    const res = await app.inject({ method: "GET", url: "/inference/models", headers: { "x-portal-service-token": PORTAL } });
    expect(res.statusCode, res.body).toBe(200);
    const rows = res.json().models as Array<{ model: string; curated?: boolean }>;
    expect(rows.find((r) => r.model === COMMUNITY)?.curated).toBe(false);
    expect(rows.find((r) => r.model === CURATED)?.curated).toBe(true);
  });

  test("403 community_model_not_allowed for an account that hasn't allowed community models", async () => {
    const res = await submit("acct-off", COMMUNITY);
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json()).toMatchObject({ error: "community_model_not_allowed", model: COMMUNITY });
    expect(res.json().message).toMatch(/Allow community models/);
    expect(lookups).toContain("acct-off");
    // A curated model is unaffected (no lookup needed).
    const before = lookups.length;
    passedGate(await submit("acct-off", CURATED));
    expect(lookups.length).toBe(before);
  });

  test("allowed once the account turns the setting on", async () => {
    optIns.set("acct-on", true);
    passedGate(await submit("acct-on", COMMUNITY));
  });

  test("turning it on works on the next send (a 'no' is kept only seconds)", async () => {
    community.communityOptIns.clear();
    expect((await submit("acct-auto", COMMUNITY)).statusCode).toBe(403);
    optIns.set("acct-auto", true);
    // The cached "no" is older than its few seconds by the next real send; simulate that.
    community.communityOptIns.set("acct-auto", false, Date.now() - 10_000);
    passedGate(await submit("acct-auto", COMMUNITY));
    optIns.set("acct-auto", false);
    community.communityOptIns.clear();
  });

  test("code work naming a community model follows the same rule", async () => {
    const res = await post("/submit", { taskId: `t-${randomUUID()}`, prompt: "x", language: "python", snapshotRef: "a".repeat(40), submitterAccountId: hostA.peerId, requestedModel: COMMUNITY }, hostA);
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().error).toBe("community_model_not_allowed");
  });

  test("the gate: your own machines are exempt; a portal that can't answer means no", async () => {
    expect(await community.communityModelGate("acct-off", COMMUNITY, { target: "mine" })).toEqual({ ok: true });
    expect((await community.communityModelGate("acct-off", COMMUNITY, { target: "network" })).ok).toBe(false);
    expect(await community.communityModelGate("acct-off", "glm-5.3")).toEqual({ ok: true });
  });

  test("Auto never picks a community model, even for an account that allows them", async () => {
    const views = [
      { agentId: "a", models: [COMMUNITY], activeModel: COMMUNITY },
      { agentId: "b", models: [COMMUNITY, CURATED], activeModel: COMMUNITY },
    ] as any[];
    const kept = community.withoutCommunityModels(views);
    expect(kept.map((a) => a.agentId)).toEqual(["b"]);
    expect(kept[0].models).toEqual([CURATED]);
    expect(kept[0].activeModel).toBeNull();
    // On the live app: whatever Auto routes to, it is not the community model.
    const res = await submit("acct-on", "auto");
    const routedModel = res.json().routing?.model as string | undefined;
    if (res.statusCode === 200) expect(routedModel).toBe(CURATED);
    else expect(JSON.stringify(res.json())).not.toContain(COMMUNITY);
  });
});
