import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { totp } from "../../src/portal/totp.js";

/*
 * Password sign-in (the real portal server, in-memory store):
 * - a per-account failure counter with backoff, on top of the per-IP route limit: guessing one
 *   account's password from many addresses is slowed whatever address each try comes from;
 * - PORTAL_SIGNIN_REQUIRE_2FA=1: an account with an authenticator app must give its code (or a recovery
 *   code) to sign in with a password. Off by default: the web, desktop and iOS sign-in screens do not ask for the code yet.
 */

vi.mock("undici", async (importOriginal) => {
  const mod = await importOriginal<typeof import("undici")>();
  return { ...mod, request: async () => { throw new Error("network disabled in tests"); } };
});

type User = { userId: string; email: string; emailVerified: boolean; passwordHash?: string; role: "user"; uiTheme: string; createdAtMs: number };
const users = new Map<string, User>();
const sessions = new Map<string, { sessionId: string; userId: string; expiresAtMs: number }>();
const rows = new Map<string, { state: unknown; version: number }>();

const overrides: Record<string, (...args: never[]) => unknown> = {
  getUserByEmail: (email: string) => [...users.values()].find((u) => u.email === email) ?? null,
  getUserById: (userId: string) => users.get(userId) ?? null,
  createSession: (s: { sessionId: string; userId: string; tokenHash: string; expiresAtMs: number }) => void sessions.set(s.tokenHash, s),
  getSessionByTokenHash: (hash: string) => sessions.get(hash) ?? null,
  getKeyedRow: (key: string) => (rows.has(key) ? structuredClone(rows.get(key)!) : null),
  compareAndSetKeyedRow: (key: string, expected: number | null, state: unknown) => {
    const cur = rows.get(key);
    if ((cur?.version ?? null) !== expected) return null;
    const version = (cur?.version ?? 0) + 1;
    rows.set(key, { state: structuredClone(state), version });
    return version;
  }
};
const store = new Proxy({}, {
  get(_t, prop) {
    if (typeof prop !== "string" || prop === "then" || prop === "pool") return undefined;
    return async (...args: never[]) => {
      if (overrides[prop]) return overrides[prop](...args);
      if (/^(list|search|recent)/.test(prop)) return [];
      if (/^(count|sum)/.test(prop)) return 0;
      return null;
    };
  }
});

let app: FastifyInstance;
let security: import("../../src/portal/account-security.js").AccountSecurity;
let ip = 0;
const freshIp = () => `10.91.${(ip >> 8) & 255}.${ip++ & 255}`;
const login = (email: string, password: string, extra: Record<string, unknown> = {}) =>
  app.inject({ method: "POST", url: "/auth/login", remoteAddress: freshIp(), headers: { "content-type": "application/json" }, payload: { email, password, ...extra } });

async function addUser(userId: string, email: string, password: string) {
  const { hashPassword } = await import("../../src/portal/portal-utils.js");
  users.set(userId, { userId, email, emailVerified: true, passwordHash: await hashPassword(password), role: "user", uiTheme: "warm", createdAtMs: Date.now() });
}

beforeAll(async () => {
  for (const name of ["PORTAL_DATABASE_URL", "DATABASE_URL", "PORTAL_ORIGIN_LOCK_TOKEN", "PORTAL_EDGE", "PORTAL_PUBLIC_URL", "PORTAL_TRUSTED_ORIGINS", "RESEND_API_KEY"]) vi.stubEnv(name, undefined);
  vi.stubEnv("LOG_LEVEL", "silent");
  vi.stubEnv("PORTAL_SIGNIN_REQUIRE_2FA", "1");
  vi.stubEnv("OAUTH_STATE_SECRET", "test-secret-for-2fa-key-derivation-0123456789");
  vi.stubGlobal("fetch", async () => { throw new Error("network disabled in tests"); });
  const { PortalStore } = await import("../../src/portal/store.js");
  vi.spyOn(PortalStore, "fromEnv").mockReturnValue(store as never);
  ({ portalServer: app } = await import("../../src/portal/server.js"));
  await app.ready();
  const { AccountSecurity, twoFactorCodecFromEnv } = await import("../../src/portal/account-security.js");
  // The same rows and key the server's own engine uses.
  security = new AccountSecurity({ store: store as never, codec: twoFactorCodecFromEnv({ OAUTH_STATE_SECRET: "test-secret-for-2fa-key-derivation-0123456789" }), cooldownMs: 0, firstCooldownMs: 0, confirmTtlMs: 60_000, stepUpTtlMs: 60_000, adminGraceMs: 0 });
}, 60_000);

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("POST /auth/login: per-account backoff", () => {
  it("after 5 wrong passwords for one account (each from a new address) the next try is refused, even with the right password", async () => {
    await addUser("u-lock", "lock@example.test", "right-horse-battery-1");
    for (let i = 0; i < 5; i++) {
      const r = await login("lock@example.test", `wrong-${i}`);
      expect(r.statusCode).toBe(401);
      expect(r.json().error).toBe("invalid_credentials");
    }
    const blocked = await login("lock@example.test", "right-horse-battery-1");
    expect(blocked.statusCode).toBe(429);
    // The shape of the per-IP limiter's answer, which every client already shows.
    expect(blocked.json()).toMatchObject({ statusCode: 429, error: "rate_limited" });
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    expect(blocked.headers["set-cookie"]).toBeUndefined();
  });

  it("does not count against another account, and a success clears the count", async () => {
    await addUser("u-ok", "ok@example.test", "right-horse-battery-2");
    for (let i = 0; i < 4; i++) expect((await login("ok@example.test", "nope")).statusCode).toBe(401);
    expect((await login("ok@example.test", "right-horse-battery-2")).statusCode).toBe(200);
    for (let i = 0; i < 4; i++) expect((await login("ok@example.test", "nope")).statusCode).toBe(401);
    expect((await login("ok@example.test", "right-horse-battery-2")).statusCode).toBe(200);
  });

  it("an unknown address answers exactly as before, however often it is tried", async () => {
    for (let i = 0; i < 8; i++) {
      const r = await login("nobody@example.test", "x");
      expect(r.statusCode).toBe(401);
      expect(r.json()).toEqual({ error: "invalid_credentials" });
    }
  });
});

describe("POST /auth/login: second factor at sign-in (PORTAL_SIGNIN_REQUIRE_2FA=1)", () => {
  it("an account with an authenticator app needs its code; the password alone gets no session", async () => {
    await addUser("u-2fa", "twofa@example.test", "right-horse-battery-3");
    const start = await security.startTotp("u-2fa", "twofa@example.test");
    if (!start.ok) throw new Error(start.error);
    const { base32Decode } = await import("../../src/portal/totp.js");
    const secret = base32Decode(start.secret);
    const enabled = await security.enableTotp("u-2fa", totp(secret, Date.now() - 30_000));
    if (!enabled.ok) throw new Error(enabled.error);

    const noCode = await login("twofa@example.test", "right-horse-battery-3");
    expect(noCode.statusCode).toBe(401);
    expect(noCode.json()).toMatchObject({ error: "two_factor_required", methods: expect.arrayContaining(["totp"]) });
    expect(noCode.headers["set-cookie"]).toBeUndefined();
    expect(noCode.json().sessionToken).toBeUndefined();

    const wrong = await login("twofa@example.test", "right-horse-battery-3", { twoFactorCode: "000000" });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error).toBe("two_factor_code_invalid");
    expect(wrong.headers["set-cookie"]).toBeUndefined();

    // A wrong password never says whether the account has a second factor.
    const wrongPassword = await login("twofa@example.test", "nope", { twoFactorCode: totp(secret, Date.now()) });
    expect(wrongPassword.json()).toEqual({ error: "invalid_credentials" });

    const ok = await login("twofa@example.test", "right-horse-battery-3", { twoFactorCode: totp(secret, Date.now()) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().sessionToken).toBeTruthy();

    // A recovery code works once.
    const rc = enabled.recoveryCodes[0];
    expect((await login("twofa@example.test", "right-horse-battery-3", { twoFactorCode: rc })).statusCode).toBe(200);
    expect((await login("twofa@example.test", "right-horse-battery-3", { twoFactorCode: rc })).statusCode).toBe(401);
  });

  it("an account without an authenticator app signs in with its password as before", async () => {
    await addUser("u-plain", "plain@example.test", "right-horse-battery-4");
    const r = await login("plain@example.test", "right-horse-battery-4");
    expect(r.statusCode).toBe(200);
    expect(r.json().sessionToken).toBeTruthy();
  });
});
