import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { parseSigningKey, publicKeyBase64 } from "../../src/security/portal-action.js";
import { signPortalRequest } from "../../src/security/service-request-signing.js";

/*
 * POST /ledger/v1/portal-charge on a real coordinator (in-memory ledger): only the portal's signed
 * request for the account it names; idempotent on the key; refuses bad amounts and unknown accounts;
 * a short balance is charged down to 0; the row shows in the account's activity.
 */

const PORTAL = "portal-service-secret-charge";
const MESH = "mesh-secret-charge";
const key = parseSigningKey(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
const other = parseSigningKey(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
const URL = "http://coordinator.test/ledger/v1/portal-charge";
let app: any;
let credits: typeof import("../../src/credits/store.js");

beforeAll(async () => {
  Object.assign(process.env, { PORTAL_SERVICE_TOKEN: PORTAL, MESH_AUTH_TOKEN: MESH, ADMIN_API_TOKEN: "admin-secret-charge", PORTAL_ACTION_VERIFY_KEYS: publicKeyBase64(key), COORDINATOR_PUBLIC_URL: "http://coordinator.test" });
  delete process.env.DATABASE_URL;
  app = (await import("../../src/swarm/coordinator.js")).coordinatorServer;
  credits = await import("../../src/credits/store.js");
  await app.ready();
  credits.creditEngine.adjust("acct-alice", 10, "test_grant");
  credits.creditEngine.adjust("acct-bob", 1.5, "test_grant");
}, 60_000);

afterAll(async () => {
  await app?.close();
  for (const k of ["PORTAL_ACTION_VERIFY_KEYS", "PORTAL_SERVICE_TOKEN", "COORDINATOR_PUBLIC_URL"]) delete process.env[k];
});

const body = (over: Record<string, unknown> = {}) => ({ accountId: "acct-alice", amountCSats: 4, reason: "cloud_workspace", ref: "ws_abc", idempotencyKey: `cloud_workspace:ws_abc:0-${Math.random().toString(36).slice(2)}`, ...over });

function charge(b: Record<string, unknown>, opts: { account?: string; signWith?: typeof key | null; token?: boolean } = {}) {
  const payload = JSON.stringify(b);
  const account = opts.account ?? String(b.accountId);
  const sig = opts.signWith === null ? {} : signPortalRequest({ key: opts.signWith ?? key, url: URL, method: "POST", body: payload, account });
  return app.inject({
    method: "POST",
    url: "/ledger/v1/portal-charge",
    headers: { "content-type": "application/json", "x-edgecoder-account": account, ...(opts.token ? { "x-portal-service-token": PORTAL } : {}), ...sig },
    payload,
  });
}

describe("POST /ledger/v1/portal-charge", () => {
  test("the service token alone, no credential, or another key's signature: refused, nothing charged", async () => {
    const before = credits.creditEngine.balance("acct-alice");
    expect((await charge(body(), { signWith: null, token: true })).statusCode).toBe(401);
    expect((await charge(body(), { signWith: null })).statusCode).toBe(401);
    expect((await charge(body(), { signWith: other, token: true })).statusCode).toBe(401);
    expect(credits.creditEngine.balance("acct-alice")).toBe(before);
  });

  test("the signed account must be the one charged", async () => {
    const res = await charge(body({ accountId: "acct-bob" }), { account: "acct-alice" });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("account_mismatch");
  });

  test("charges once per key: a retry answers duplicate with what the first took", async () => {
    const b = body({ amountCSats: 4, idempotencyKey: "cloud_workspace:ws_abc:0-300000" });
    const first = await charge(b);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ status: "charged", chargedCSats: 4, requestedCSats: 4, shortCSats: 0, balanceCSats: 6 });
    // The same request again (a lost answer, a restart, a second portal machine): a fresh signature, same key.
    const again = await charge(b);
    expect(again.json()).toMatchObject({ status: "duplicate", chargedCSats: 4, balanceCSats: 6 });
    expect(credits.creditEngine.balance("acct-alice")).toBe(6);
    const rows = credits.creditEngine.history("acct-alice").filter((t) => t.reason === "cloud_workspace");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "spend", credits: 4, relatedTaskId: "ws_abc" });
  });

  test("a signed request can't be replayed (single-use nonce)", async () => {
    const b = body({ amountCSats: 1 });
    const payload = JSON.stringify(b);
    const headers = { "content-type": "application/json", "x-edgecoder-account": "acct-alice", ...signPortalRequest({ key, url: URL, method: "POST", body: payload, account: "acct-alice" }) };
    expect((await app.inject({ method: "POST", url: "/ledger/v1/portal-charge", headers, payload })).statusCode).toBe(200);
    const balance = credits.creditEngine.balance("acct-alice");
    const replay = await app.inject({ method: "POST", url: "/ledger/v1/portal-charge", headers, payload });
    expect(replay.statusCode).toBe(409);
    expect(replay.json().error).toBe("portal_unauthorized");
    expect(credits.creditEngine.balance("acct-alice")).toBe(balance);
  });

  test("refuses zero, negative, oversized and malformed charges", async () => {
    for (const bad of [{ amountCSats: 0 }, { amountCSats: -1 }, { amountCSats: "3" }, { reason: "anything" }, { idempotencyKey: "short" }, { ref: "ws abc" }, { accountId: "" }]) {
      const res = await charge(body(bad), { account: "acct-alice" });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    const big = await charge(body({ amountCSats: 1_000.5 }));
    expect(big.statusCode).toBe(400);
    expect(big.json()).toEqual({ error: "amount_too_large", maxCSats: 1000 });
  });

  test("an account with no ledger rows is unknown", async () => {
    const res = await charge(body({ accountId: "acct-nobody" }));
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe("unknown_account");
  });

  test("a short balance is charged down to 0, never below; then nothing", async () => {
    const partial = await charge(body({ accountId: "acct-bob", amountCSats: 4, idempotencyKey: "cloud_workspace:ws_bob:0-300000" }));
    expect(partial.json()).toMatchObject({ status: "partial", chargedCSats: 1.5, requestedCSats: 4, shortCSats: 2.5, balanceCSats: 0 });
    expect(credits.creditEngine.balance("acct-bob")).toBe(0);
    const empty = await charge(body({ accountId: "acct-bob", amountCSats: 2, idempotencyKey: "cloud_workspace:ws_bob:300000-600000" }));
    expect(empty.json()).toMatchObject({ status: "empty", chargedCSats: 0, shortCSats: 2, balanceCSats: 0 });
    // The partial one repeated reports what it took, and the wallet is still empty.
    const dup = await charge(body({ accountId: "acct-bob", amountCSats: 4, idempotencyKey: "cloud_workspace:ws_bob:0-300000" }));
    expect(dup.json()).toMatchObject({ status: "duplicate", chargedCSats: 1.5, balanceCSats: 0 });
    expect(credits.creditEngine.balance("acct-bob")).toBe(0);
  });

  test("the charge shows in the account's activity", async () => {
    const res = await app.inject({ method: "POST", url: "/account/summary", headers: { "content-type": "application/json", "x-portal-service-token": PORTAL }, payload: JSON.stringify({ accountId: "acct-alice" }) });
    expect(res.statusCode).toBe(200);
    expect(res.json().recent.some((r: { reason: string; type: string; taskId?: string }) => r.reason === "cloud_workspace" && r.type === "spend" && r.taskId === "ws_abc")).toBe(true);
  });
});
