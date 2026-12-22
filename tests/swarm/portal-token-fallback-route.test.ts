import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { parseSigningKey, publicKeyBase64 } from "../../src/security/portal-action.js";
import { signPortalRequest } from "../../src/security/service-request-signing.js";

/*
 * EC-02 (2026-12-22 audit): the legacy portal service token next to portal signatures, on a real
 * coordinator (Fastify inject), with PORTAL_SERVICE_TOKEN_INBOUND left at its default (on).
 * - a valid portal signature is the portal (counted as signed);
 * - a signature that fails is refused even with a valid service token (it used to fall back to it);
 * - the token alone is still accepted while the flag is on, and counted as token-only;
 * - GET /admin/security/portal-auth reports the counts and flags (admin token, internal only).
 * tests/swarm/portal-token-inbound-off-route.test.ts covers the flag off.
 */

const PORTAL = "portal-service-secret-ec02";
const ADMIN = "admin-secret-ec02-0123456789abcdef0123456789";
const BASE = "http://coordinator.test";
const ACCOUNT = "acct-ec02";
const key = parseSigningKey(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
const other = parseSigningKey(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
let app: any;

beforeAll(async () => {
  Object.assign(process.env, {
    PORTAL_SERVICE_TOKEN: PORTAL,
    MESH_AUTH_TOKEN: "mesh-secret-ec02",
    ADMIN_API_TOKEN: ADMIN,
    PORTAL_ACTION_VERIFY_KEYS: publicKeyBase64(key),
    COORDINATOR_PUBLIC_URL: BASE
  });
  for (const k of ["DATABASE_URL", "PORTAL_SERVICE_TOKEN_INBOUND", "COORDINATOR_TRUST_PROXY", "FLY_APP_NAME"]) delete process.env[k];
  app = (await import("../../src/swarm/coordinator.js")).coordinatorServer;
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app?.close();
  for (const k of ["PORTAL_ACTION_VERIFY_KEYS", "PORTAL_SERVICE_TOKEN", "COORDINATOR_PUBLIC_URL", "ADMIN_API_TOKEN"]) delete process.env[k];
});

const payload = JSON.stringify({ accountId: ACCOUNT });
const signed = (signWith = key) => signPortalRequest({ key: signWith, url: `${BASE}/agent-control/bots`, method: "POST", body: payload, account: ACCOUNT });
const bots = (headers: Record<string, string>) =>
  app.inject({ method: "POST", url: "/agent-control/bots", headers: { "content-type": "application/json", "x-edgecoder-account": ACCOUNT, ...headers }, payload });
const report = async () => {
  const res = await app.inject({ method: "GET", url: "/admin/security/portal-auth", headers: { "x-admin-token": ADMIN } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};

describe("portal auth with PORTAL_SERVICE_TOKEN_INBOUND on (default)", () => {
  test("a valid portal signature is the portal, with or without the token", async () => {
    const before = (await report()).signed;
    expect((await bots(signed())).statusCode).toBe(200);
    expect((await bots({ ...signed(), "x-portal-service-token": PORTAL })).statusCode).toBe(200);
    expect((await report()).signed).toBe(before + 2);
  });

  test("an invalid signature next to a valid token is refused (no token fallback)", async () => {
    const before = await report();
    const res = await bots({ ...signed(other), "x-portal-service-token": PORTAL });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: "portal_unauthorized", reason: "portal_signature_invalid" });
    // A replayed (already used) signature: refused too, token or not.
    const once = signed();
    expect((await bots(once)).statusCode).toBe(200);
    const replay = await bots({ ...once, "x-portal-service-token": PORTAL });
    expect(replay.statusCode).toBe(409);
    const after = await report();
    expect(after.signatureRefused).toBe(before.signatureRefused + 2);
    expect(after.signatureRefusedWithToken).toBe(before.signatureRefusedWithToken + 2);
    expect(after.refusedByReason.portal_signature_invalid).toBe((before.refusedByReason.portal_signature_invalid ?? 0) + 1);
    expect(after.refusedByReason.portal_signature_replayed).toBe((before.refusedByReason.portal_signature_replayed ?? 0) + 1);
  });

  test("the token alone is accepted while the flag is on, and counted as token-only", async () => {
    const before = await report();
    expect((await bots({ "x-portal-service-token": PORTAL })).statusCode).toBe(200);
    const after = await report();
    expect(after.tokenOnly).toBe(before.tokenOnly + 1);
    expect(after.tokenOnlyByRoute["/agent-control/bots"]).toBe((before.tokenOnlyByRoute["/agent-control/bots"] ?? 0) + 1);
  });

  test("a wrong token and no signature is refused and not counted", async () => {
    const before = await report();
    expect((await bots({ "x-portal-service-token": "not-the-token" })).statusCode).toBe(401);
    expect((await report()).tokenOnly).toBe(before.tokenOnly);
  });

  test("the report shows the flags and no secrets, and needs the admin token", async () => {
    const r = await report();
    expect(r).toMatchObject({ tokenInbound: true, requirePortalActionSignature: false, signaturesChecked: true, previousTokenAccepted: false });
    expect(JSON.stringify(r)).not.toContain(PORTAL);
    expect((await app.inject({ method: "GET", url: "/admin/security/portal-auth" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/admin/security/portal-auth", headers: { "x-portal-service-token": PORTAL } })).statusCode).toBe(401);
  });
});
