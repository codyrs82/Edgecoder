import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { parseSigningKey, publicKeyBase64 } from "../../src/security/portal-action.js";
import { signPortalRequest } from "../../src/security/service-request-signing.js";

/*
 * EC-02: PORTAL_SERVICE_TOKEN_INBOUND=false (production since the cutover): only a portal signature
 * is the portal; the service token alone, or next to a bad signature, is refused.
 */

const PORTAL = "portal-service-secret-ec02-off";
const ADMIN = "admin-secret-ec02-off-0123456789abcdef012345";
const BASE = "http://coordinator.test";
const ACCOUNT = "acct-ec02-off";
const key = parseSigningKey(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
const other = parseSigningKey(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
let app: any;

beforeAll(async () => {
  Object.assign(process.env, {
    PORTAL_SERVICE_TOKEN: PORTAL,
    MESH_AUTH_TOKEN: "mesh-secret-ec02-off",
    ADMIN_API_TOKEN: ADMIN,
    PORTAL_ACTION_VERIFY_KEYS: publicKeyBase64(key),
    COORDINATOR_PUBLIC_URL: BASE,
    PORTAL_SERVICE_TOKEN_INBOUND: "false"
  });
  for (const k of ["DATABASE_URL", "COORDINATOR_TRUST_PROXY", "FLY_APP_NAME"]) delete process.env[k];
  app = (await import("../../src/swarm/coordinator.js")).coordinatorServer;
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app?.close();
  for (const k of ["PORTAL_ACTION_VERIFY_KEYS", "PORTAL_SERVICE_TOKEN", "COORDINATOR_PUBLIC_URL", "ADMIN_API_TOKEN", "PORTAL_SERVICE_TOKEN_INBOUND"]) delete process.env[k];
});

const payload = JSON.stringify({ accountId: ACCOUNT });
const signed = (signWith = key) => signPortalRequest({ key: signWith, url: `${BASE}/agent-control/bots`, method: "POST", body: payload, account: ACCOUNT });
const bots = (headers: Record<string, string>) =>
  app.inject({ method: "POST", url: "/agent-control/bots", headers: { "content-type": "application/json", "x-edgecoder-account": ACCOUNT, ...headers }, payload });

describe("portal auth with PORTAL_SERVICE_TOKEN_INBOUND=false", () => {
  test("a signed call succeeds", async () => {
    expect((await bots(signed())).statusCode).toBe(200);
  });

  test("the token alone is refused", async () => {
    expect((await bots({ "x-portal-service-token": PORTAL })).statusCode).toBe(401);
  });

  test("a bad signature with the token is refused", async () => {
    const res = await bots({ ...signed(other), "x-portal-service-token": PORTAL });
    // Refused at the transport gate: neither the signature nor the token gets it past onRequest.
    expect(res.statusCode).toBe(401);
  });

  test("the report says the token is off and counts no token-only traffic", async () => {
    const res = await app.inject({ method: "GET", url: "/admin/security/portal-auth", headers: { "x-admin-token": ADMIN } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ tokenInbound: false, tokenOnly: 0, signatureRefusedWithToken: 0 });
    expect(res.json().signed).toBeGreaterThanOrEqual(1);
  });
});
