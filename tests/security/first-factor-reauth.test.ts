import Fastify from "fastify";
import { beforeEach, describe, expect, it } from "vitest";
import { registerAccountSecurityRoutes } from "../../src/portal/routes/account-security.js";
import { createCodeStepUpGate, type StepUpAuditEntry } from "../../src/portal/code-step-up.js";
import { hashPassword, sha256Hex, verifyPassword } from "../../src/portal/portal-utils.js";
import { base32Decode, hotp, totpStep } from "../../src/portal/totp.js";
import { HOUR, testSecurity } from "../portal/fixtures/account-security-memory.js";

/*
 * A4: a signed-in session alone must not be able to give the account its FIRST second factor
 * (and then pass the Code step-up with it). Adding the first authenticator app or passkey needs the
 * password, or for accounts without one (SSO only) a one-time code emailed to the account. And a
 * factor younger than CODE_STEP_UP_MIN_FACTOR_AGE (24 h) does not satisfy the Code step-up.
 */

type User = { userId: string; email: string; emailVerified: boolean; passwordHash?: string };
const PASSWORD = "correct-horse-battery-staple";
const PASSWORD_HASH = await hashPassword(PASSWORD);
const USERS: Record<string, User> = {
  "s-pw": { userId: "u-pw", email: "pw@mail.example", emailVerified: true, passwordHash: PASSWORD_HASH },
  "s-sso": { userId: "u-sso", email: "sso@mail.example", emailVerified: true }
};
const cookie = (s: string) => ({ cookie: `edgecoder_portal_session=${s}` });

async function setup() {
  const t = testSecurity();
  const passkeys = new Map<string, Array<{ credentialId: string; createdAtMs: number }>>();
  const codes: Array<{ email: string; code: string }> = [];
  const store = {
    listPasskeysByUserId: async (userId: string) => passkeys.get(userId) ?? [],
    deleteSessionsForUser: async () => undefined,
    getUserById: async (userId: string) => Object.values(USERS).find((u) => u.userId === userId) ?? null
  };
  const app = Fastify();
  registerAccountSecurityRoutes(app, {
    security: t.security,
    store,
    getCurrentUser: async (req: { headers: Record<string, unknown> }) => USERS[/edgecoder_portal_session=([\w-]+)/.exec(String(req.headers.cookie ?? ""))?.[1] ?? ""] ?? null,
    buildAccessContext: async () => ({ isSystemAdmin: false }),
    sendDestinationAdded: async () => undefined,
    sendAccountLocked: async () => undefined,
    sendTwoFactorChanged: async () => undefined,
    pausePayouts: async () => undefined,
    resumePayouts: async () => undefined,
    verifyPassword,
    sendSecurityCode: async (i: { email: string; code: string }) => void codes.push(i)
  });
  await app.ready();
  return { app, t, passkeys, codes };
}

describe("A4: adding the first second factor needs the password (or an emailed code)", () => {
  let s: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    s = await setup();
  });

  it("TOTP setup with no factor and no password: 403 reauth_required, nothing started", async () => {
    const r = await s.app.inject({ method: "POST", url: "/portal/api/security/2fa/totp/setup", headers: cookie("s-pw"), payload: {} });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toMatchObject({ error: "reauth_required", methods: ["password"] });
    expect((await s.t.security.load("u-pw")).twoFactor.pendingTotp).toBeUndefined();
  });

  it("a wrong password is refused, and five wrong ones pause tries", async () => {
    for (let i = 0; i < 5; i++) {
      const r = await s.app.inject({ method: "POST", url: "/portal/api/security/2fa/totp/setup", headers: cookie("s-pw"), payload: { password: `nope-${i}` } });
      expect(r.statusCode).toBe(401);
      expect(r.json().error).toBe("reauth_failed");
    }
    const r = await s.app.inject({ method: "POST", url: "/portal/api/security/2fa/totp/setup", headers: cookie("s-pw"), payload: { password: PASSWORD } });
    expect(r.statusCode).toBe(429);
  });

  it("the right password starts TOTP setup", async () => {
    const r = await s.app.inject({ method: "POST", url: "/portal/api/security/2fa/totp/setup", headers: cookie("s-pw"), payload: { password: PASSWORD } });
    expect(r.statusCode).toBe(200);
    expect(r.json().secret).toBeTruthy();
  });

  it("an SSO-only account asks for an emailed code; the code works once", async () => {
    const r = await s.app.inject({ method: "POST", url: "/portal/api/security/2fa/totp/setup", headers: cookie("s-sso"), payload: {} });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toMatchObject({ error: "reauth_required", methods: ["email_code"] });
    // A password is no use on an account without one.
    expect((await s.app.inject({ method: "POST", url: "/portal/api/security/2fa/totp/setup", headers: cookie("s-sso"), payload: { password: "anything" } })).statusCode).toBe(401);
    const send = await s.app.inject({ method: "POST", url: "/portal/api/security/reauth-code", headers: cookie("s-sso"), payload: {} });
    expect(send.statusCode).toBe(200);
    expect(s.codes).toHaveLength(1);
    expect(s.codes[0].email).toBe("sso@mail.example");
    expect((await s.app.inject({ method: "POST", url: "/portal/api/security/2fa/totp/setup", headers: cookie("s-sso"), payload: { emailCode: "000000" === s.codes[0].code ? "111111" : "000000" } })).statusCode).toBe(401);
    const ok = await s.app.inject({ method: "POST", url: "/portal/api/security/2fa/totp/setup", headers: cookie("s-sso"), payload: { emailCode: s.codes[0].code } });
    expect(ok.statusCode).toBe(200);
    // Used up.
    await s.t.security.update("u-sso", (st) => (delete st.twoFactor.pendingTotp, { write: true, result: undefined }));
    expect((await s.app.inject({ method: "POST", url: "/portal/api/security/2fa/totp/setup", headers: cookie("s-sso"), payload: { emailCode: s.codes[0].code } })).statusCode).toBe(401);
  });

  it("emailed codes are capped per account (one a minute, ten a day)", async () => {
    expect((await s.app.inject({ method: "POST", url: "/portal/api/security/reauth-code", headers: cookie("s-sso"), payload: {} })).statusCode).toBe(200);
    expect((await s.app.inject({ method: "POST", url: "/portal/api/security/reauth-code", headers: cookie("s-sso"), payload: {} })).statusCode).toBe(429);
    for (let i = 1; i < 10; i++) {
      s.t.clock.now += 61_000;
      expect((await s.app.inject({ method: "POST", url: "/portal/api/security/reauth-code", headers: cookie("s-sso"), payload: {} })).statusCode).toBe(200);
    }
    s.t.clock.now += 61_000;
    expect((await s.app.inject({ method: "POST", url: "/portal/api/security/reauth-code", headers: cookie("s-sso"), payload: {} })).statusCode).toBe(429);
    expect(s.codes).toHaveLength(10);
  });

  it("with a factor already on, adding another needs that factor (unchanged), not the password", async () => {
    s.passkeys.set("u-pw", [{ credentialId: "c1", createdAtMs: 0 }]);
    const r = await s.app.inject({ method: "POST", url: "/portal/api/security/2fa/totp/setup", headers: cookie("s-pw"), payload: { password: PASSWORD } });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe("two_factor_required");
  });
});

describe("A4: a factor younger than 24 h does not satisfy the Code step-up", () => {
  const req = (token: string) => ({ headers: { authorization: `Bearer ${token}` } }) as never;

  it("TOTP enabled just now: the step-up is refused (factor_too_new) until 24 h later", async () => {
    const t = testSecurity({ stepUpTtlMs: 48 * HOUR });
    const audit: StepUpAuditEntry[] = [];
    const gate = createCodeStepUpGate({ security: t.security, store: { listPasskeysByUserId: async () => [] }, audit: async (e) => void audit.push(e), ttlMs: 48 * HOUR, minFactorAgeMs: 24 * HOUR });
    const start = await t.security.startTotp("u1", "u1@mail.example");
    if (!start.ok) throw new Error(start.error);
    const secret = base32Decode(start.secret);
    expect((await t.security.enableTotp("u1", hotp(secret, totpStep(t.clock.now)))).ok).toBe(true);
    t.clock.now += 60_000;
    expect((await t.security.verifyCode("u1", hotp(secret, totpStep(t.clock.now)), sha256Hex("tok"))).ok).toBe(true);
    const r = await gate.check(req("tok"), { userId: "u1" }, { scope: "full_access", action: "settings" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.body.message).toMatch(/added less than 24 hours ago/);
    expect(audit.at(-1)).toMatchObject({ outcome: "blocked", reason: "factor_too_new" });
    // The same step-up still covers other protected actions (withdrawals etc.).
    expect((await t.security.requireSecondFactor("u1", { passkeyCount: 0, sessionHash: sha256Hex("tok") })).ok).toBe(true);
    t.clock.now += 24 * HOUR;
    expect((await t.security.verifyCode("u1", hotp(secret, totpStep(t.clock.now)), sha256Hex("tok"))).ok).toBe(true);
    expect((await gate.check(req("tok"), { userId: "u1" }, { scope: "full_access", action: "settings" })).ok).toBe(true);
  });

  it("a passkey step-up counts by the age of the passkey used", async () => {
    const t = testSecurity();
    const gate = createCodeStepUpGate({ security: t.security, store: { listPasskeysByUserId: async () => [{ credentialId: "old" }, { credentialId: "new" }] }, minFactorAgeMs: 24 * HOUR });
    await t.security.grantStepUp("u1", sha256Hex("a"), "passkey", t.clock.now - 60_000);
    expect((await gate.check(req("a"), { userId: "u1" }, { scope: "full_access", action: "settings" })).ok).toBe(false);
    await t.security.grantStepUp("u1", sha256Hex("b"), "passkey", t.clock.now - 30 * 24 * HOUR);
    expect((await gate.check(req("b"), { userId: "u1" }, { scope: "full_access", action: "settings" })).ok).toBe(true);
  });
});

describe("A4: the first passkey (registration options) needs the password too", () => {
  it("refuses without it, allows with it", async () => {
    const { generateRegistrationOptions } = await import("@simplewebauthn/server");
    const { registerPasskeyRoutes } = await import("../../src/portal/routes/passkey.js");
    const { createFactorEnrolGate } = await import("../../src/portal/routes/account-security.js");
    const t = testSecurity();
    const store = { listPasskeysByUserId: async () => [], createPasskeyChallenge: async () => undefined, getUserById: async () => USERS["s-pw"] };
    const app = Fastify();
    registerPasskeyRoutes(app, {
      PASSKEY_ALLOWED_ORIGINS: ["https://edgecoder.io"], PASSKEY_CHALLENGE_TTL_MS: 60_000, PASSKEY_RP_ID: "edgecoder.io", PASSKEY_RP_NAME: "EdgeCoder",
      generateRegistrationOptions,
      getCurrentUser: async () => USERS["s-pw"],
      store,
      factorEnrolGate: createFactorEnrolGate({ security: t.security, store, verifyPassword })
    } as never);
    const no = await app.inject({ method: "POST", url: "/auth/passkey/register/options", payload: {} });
    expect(no.statusCode).toBe(403);
    expect(no.json()).toMatchObject({ error: "reauth_required", methods: ["password"] });
    const yes = await app.inject({ method: "POST", url: "/auth/passkey/register/options", payload: { password: PASSWORD } });
    expect(yes.statusCode).toBe(200);
    await app.close();
  });
});
