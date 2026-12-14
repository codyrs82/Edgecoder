// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AccountSecurity, REAUTH_CODE_TTL_MS, type SecondFactorCheck } from "../account-security.js";
import { portalCardPageHtml } from "../pages/layout.js";
import { textQrSvg } from "../invoice-qr.js";
import { parseCookies, readCookie, sha256Hex } from "../portal-utils.js";

/*
 * Routes for src/portal/account-security.ts.
 *
 * Signed in (Settings > Profile > Two-factor authentication):
 *   GET  /portal/api/security/2fa                       status (methods, recovery codes left, admin requirement)
 *   POST /portal/api/security/2fa/totp/setup            new secret + otpauth:// URI (needs the second factor if 2FA is already on,
 *                                                       else { password } or { emailCode }: see createFactorEnrolGate)
 *   POST /portal/api/security/reauth-code               emails a one-time code (accounts without a password)
 *   POST /portal/api/security/2fa/totp/enable           { code } -> recovery codes, shown once
 *   POST /portal/api/security/2fa/totp/disable          { code }
 *   POST /portal/api/security/2fa/recovery-codes        { code } -> a new set of recovery codes
 *   POST /portal/api/security/2fa/verify                { code } -> step-up for this session
 *   POST /portal/api/security/2fa/passkey/options       passkey step-up: WebAuthn options
 *   POST /portal/api/security/2fa/passkey/verify        passkey step-up: the assertion
 * Emailed links (no session needed; GET only shows a page, the page POSTs the token):
 *   /auth/account-security/confirm-destination         confirm a payout destination (starts the cooling-off)
 *   /auth/account-security/cancel-destination          cancel it and sign out every session
 *   /auth/account-security/lock                        lock the account (withdrawal receipts)
 * System admins:
 *   GET  /portal/api/admin/security/locked              locked accounts
 *   POST /portal/api/admin/security/:userId/unlock      unlock one
 *
 * Protected actions take the second factor as a step-up made here, or inline as the
 * `x-edgecoder-2fa-code` header (or a `twoFactorCode` body field).
 */

export const TWO_FACTOR_HEADER = "x-edgecoder-2fa-code";

type User = { userId: string; email: string; role?: "user" | "admin"; emailVerified?: boolean; passwordHash?: string };

export interface PasskeyStepUpDeps {
  rpId: string;
  allowedOrigins: string[];
  challengeTtlMs: number;
  generateAuthenticationOptions: (opts: any) => Promise<{ challenge: string }>;
  verifyAuthenticationResponse: (opts: any) => Promise<{ verified: boolean; authenticationInfo: { newCounter?: number } }>;
  uint8ArrayFromBase64Url: (v: string) => Uint8Array<ArrayBuffer>;
  normalizePasskeyResponsePayload: (v: unknown) => unknown;
  deriveCredentialIdFromVerifyBody: (b: { credentialId?: string; response: unknown }) => string | null | undefined;
}

export interface AccountSecurityStoreDeps {
  listPasskeysByUserId(userId: string): Promise<Array<{ credentialId: string; transports?: unknown; createdAtMs?: number }>>;
  deleteSessionsForUser(userId: string): Promise<void>;
  getUserById(userId: string): Promise<User | null>;
  createPasskeyChallenge?(input: { challengeId: string; userId?: string; email?: string; challenge: string; flowType: "registration" | "authentication"; expiresAtMs: number }): Promise<void>;
  consumePasskeyChallenge?(challengeId: string): Promise<{ userId?: string; challenge: string; flowType: string } | null>;
  findPasskeyByCredentialId?(credentialId: string): Promise<{ credentialId: string; userId: string; publicKeyB64Url: string; counter: number; transports?: unknown } | null>;
  updatePasskeyCounter?(credentialId: string, counter: number): Promise<void>;
  appendAdminAudit?(e: { actorUserId: string; actorEmail: string; action: string; targetUserId: string | null; targetEmailHint: string | null; detail: Record<string, unknown> }): Promise<string>;
}

export interface AccountSecurityRouteDeps {
  security: AccountSecurity | null;
  store: AccountSecurityStoreDeps | null | undefined;
  getCurrentUser: (req: any) => Promise<User | null>;
  buildAccessContext: (user: User) => Promise<{ isSystemAdmin: boolean; canManageCoordinatorOps?: boolean }>;
  passkey?: PasskeyStepUpDeps;
  /** A destination confirmed by link: notify the owner (cancel link). */
  sendDestinationAdded: (input: { email: string; destination: string; activatesAtMs: number; cancelToken: string }) => Promise<unknown>;
  sendAccountLocked: (input: { email: string }) => Promise<unknown>;
  sendTwoFactorChanged: (input: { email: string; enabled: boolean }) => Promise<unknown>;
  /** Stop automatic payouts (lock): clear the account's destination at the coordinator. */
  pausePayouts: (userId: string) => Promise<unknown>;
  /** Unlock: register the account's saved destination again. */
  resumePayouts: (userId: string) => Promise<unknown>;
  /** A change whose cooling-off is over: save and register it. */
  activateDueDestination?: (userId: string) => Promise<unknown>;
  /** Re-authentication before the first second factor (createFactorEnrolGate). Unset: adding a first factor is refused. */
  verifyPassword?: (password: string, encoded: string) => Promise<boolean>;
  sendSecurityCode?: (input: { email: string; code: string; ttlMinutes: number }) => Promise<unknown>;
}

/** sha256 of the request's session token (cookie, else Bearer), or null. Step-ups are bound to it. */
export function sessionHashOf(req: { headers: Record<string, unknown> }): string | null {
  const cookies = parseCookies(typeof req.headers.cookie === "string" ? req.headers.cookie : undefined);
  let token = readCookie(cookies, "edgecoder_portal_session");
  if (!token) {
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    if (auth.startsWith("Bearer ")) token = auth.slice(7);
  }
  return token ? sha256Hex(token) : null;
}

function inlineCode(req: FastifyRequest): string | null {
  const h = req.headers[TWO_FACTOR_HEADER];
  if (typeof h === "string" && h.trim()) return h.trim().slice(0, 32);
  const b = req.body as { twoFactorCode?: unknown } | undefined;
  return b && typeof b.twoFactorCode === "string" && b.twoFactorCode.trim() ? b.twoFactorCode.trim().slice(0, 32) : null;
}

export type SecondFactorGate = (req: FastifyRequest, user: { userId: string }) => Promise<SecondFactorCheck>;

/** The check protected routes call: passes without 2FA, with a recent step-up in this session, or with a right inline code. */
export function createSecondFactorGate(security: AccountSecurity | null, store: Pick<AccountSecurityStoreDeps, "listPasskeysByUserId"> | null | undefined): SecondFactorGate {
  return async (req, user) => {
    if (!security || !store) return { ok: true, via: "not_enabled" };
    const passkeys = await store.listPasskeysByUserId(user.userId);
    return security.requireSecondFactor(user.userId, { passkeyCount: passkeys.length, sessionHash: sessionHashOf(req), code: inlineCode(req) });
  };
}

export type FactorEnrolCheck = { ok: true } | { ok: false; status: 401 | 403 | 429 | 503; body: { error: string; detail: string; methods?: string[] } };

/**
 * Before a session adds a second factor (an authenticator app or a passkey). With a factor already
 * on, that factor is needed (the second-factor gate). Adding the FIRST one needs the account's
 * password (`password` in the body), or for an account without a password a one-time code emailed
 * to it (`emailCode`, from POST /portal/api/security/reauth-code): otherwise a taken-over session
 * could enrol its own factor and pass every step-up with it.
 */
export function createFactorEnrolGate(d: {
  security: AccountSecurity | null;
  store: Pick<AccountSecurityStoreDeps, "listPasskeysByUserId" | "getUserById"> | null | undefined;
  verifyPassword?: (password: string, encoded: string) => Promise<boolean>;
}): (req: FastifyRequest, user: { userId: string }) => Promise<FactorEnrolCheck> {
  const gate = createSecondFactorGate(d.security, d.store);
  return async (req, user) => {
    const check = await gate(req, user);
    if (!check.ok) return check;
    if (check.via !== "not_enabled") return { ok: true };
    if (!d.security || !d.store) return { ok: false, status: 503, body: { error: "portal_database_not_configured", detail: "Not available on this server." } };
    const full = await d.store.getUserById(user.userId);
    const hasPassword = Boolean(full?.passwordHash);
    const methods = hasPassword ? ["password"] : ["email_code"];
    const b = (req.body ?? {}) as { password?: unknown; emailCode?: unknown };
    const password = typeof b.password === "string" && b.password.length > 0 && b.password.length <= 1024 ? b.password : null;
    const emailCode = typeof b.emailCode === "string" && /^\s*\d{6}\s*$/.test(b.emailCode) ? b.emailCode.trim() : null;
    const failed = (detail: string): FactorEnrolCheck => ({ ok: false, status: 401, body: { error: "reauth_failed", detail, methods } });
    if (password !== null) {
      if (!hasPassword || !d.verifyPassword) return failed("This account has no password. Use the code we email you.");
      if (!(await d.security.reauthPasswordAllowed(user.userId))) return { ok: false, status: 429, body: { error: "reauth_rate_limited", detail: "Too many wrong passwords. Wait 15 minutes and try again.", methods } };
      const ok = await d.verifyPassword(password, full!.passwordHash!);
      await d.security.recordReauthPassword(user.userId, ok);
      return ok ? { ok: true } : failed("Wrong password.");
    }
    if (emailCode !== null) return (await d.security.checkReauthCode(user.userId, emailCode)) ? { ok: true } : failed("Wrong or expired code.");
    return {
      ok: false,
      status: 403,
      body: {
        error: "reauth_required",
        detail: hasPassword ? "Enter your password to add your first passkey or authenticator app." : "Enter the code we email you to add your first passkey or authenticator app.",
        methods
      }
    };
  };
}

/**
 * Admin mutations: the routes under these prefixes (POST/PUT/PATCH/DELETE). Review decisions and
 * escalation answers (routes/reviews.ts, routes/escalations.ts) are system-admin actions that
 * change what a buyer receives, so they are in too (E4).
 */
const ADMIN_ACTION_PREFIXES = ["/portal/api/admin/", "/coordinator/ops/", "/admin/network/registry/", "/portal/api/reviews/", "/portal/api/escalations/"];
/**
 * Admin routes that check a passkey assertion made for that one action themselves (registry
 * approvals, src/portal/coordinator-registry.ts), and the route that issues its challenge: a
 * session step-up would add nothing, and asking for one would mean confirming twice.
 */
const OWN_PASSKEY_ADMIN_ROUTES: ReadonlySet<string> = new Set(["/admin/network/registry/passkey-options", "/admin/network/registry/approve"]);
export const isAdminActionRoute = (method: string, url: string | undefined) =>
  Boolean(url) &&
  ["POST", "PUT", "PATCH", "DELETE"].includes(method.toUpperCase()) &&
  ADMIN_ACTION_PREFIXES.some((p) => url!.startsWith(p)) &&
  !OWN_PASSKEY_ADMIN_ROUTES.has(url!);

/**
 * Admin actions need the second factor when the admin has 2FA, and system admins must have it:
 * after the grace period, a system admin without 2FA gets 403 two_factor_enrollment_required.
 * Non-admins pass through untouched (the route itself refuses them).
 */
export function registerAdminTwoFactorHook(app: FastifyInstance, d: Pick<AccountSecurityRouteDeps, "security" | "store" | "getCurrentUser" | "buildAccessContext">): void {
  const gate = createSecondFactorGate(d.security, d.store);
  app.addHook("preHandler", async (req, reply) => {
    if (!d.security || !d.store || !isAdminActionRoute(req.method, req.routeOptions?.url)) return;
    const user = await d.getCurrentUser(req);
    if (!user) return;
    const access = await d.buildAccessContext(user);
    if (!access.isSystemAdmin && !access.canManageCoordinatorOps) return;
    const check = await gate(req, user);
    if (!check.ok) return reply.code(check.status).send(check.body);
    if (check.via !== "not_enabled" || !access.isSystemAdmin) return;
    const req2 = await d.security.adminRequirement(user.userId, false);
    if (req2.enforced) {
      return reply.code(403).send({
        error: "two_factor_enrollment_required",
        detail: "Admins must turn on two-factor authentication (Settings > Profile) before making admin changes.",
        graceEndedAtMs: req2.graceEndsAtMs
      });
    }
  });
}

const codeBody = z.object({ code: z.string().trim().min(6).max(32) });
const tokenBody = z.object({ token: z.string().min(20).max(400) });

export function linkPage(input: { title: string; heading: string; sub: string; button: string; action: string; danger?: boolean }): string {
  return portalCardPageHtml({
    title: `EdgeCoder Portal | ${input.title}`,
    message: "",
    content: `<h2>${input.heading}</h2>
          <div class="sub">${input.sub}</div>
          <button class="${input.danger ? "danger" : "primary"}" id="linkAction" type="button">${input.button}</button>`,
    script: `
        const token = new URLSearchParams(location.search).get("token") || "";
        if (token) history.replaceState(null, "", location.pathname);
        const btn = document.getElementById("linkAction");
        if (!token) { btn.disabled = true; show("This link is incomplete. Open it from the email again.", "danger"); }
        btn.addEventListener("click", async () => {
          btn.disabled = true;
          let payload = {};
          let res;
          try {
            res = await fetch(${JSON.stringify(input.action)}, { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
            try { payload = (await res.json()) || {}; } catch {}
          } catch { show("Could not reach EdgeCoder. Try again.", "danger"); btn.disabled = false; return; }
          if (res.status === 429) { show("Too many attempts. Wait a minute and try again.", "warn"); btn.disabled = false; return; }
          show(payload.message || payload.detail || (res.ok ? "Done." : "This link has expired or was already used."), res.ok ? "ok" : "danger");
        });
    `
  });
}

export type PasskeyAssertionResult = { ok: true; credentialId: string } | { ok: false; status: 400 | 401 | 404 | 409 | 503; error: string };

/**
 * A fresh WebAuthn assertion by one of the user's own passkeys (user verification required):
 * `options` issues a single-use challenge, `verify` checks the answer. The 2FA step-up uses it,
 * and actions that need the passkey itself for that one action (registry approvals) call it directly.
 */
export function passkeyAssertion(pk: PasskeyStepUpDeps | undefined, store: Pick<AccountSecurityStoreDeps, "listPasskeysByUserId" | "createPasskeyChallenge" | "consumePasskeyChallenge" | "findPasskeyByCredentialId" | "updatePasskeyCounter"> | null | undefined) {
  return {
    async options(user: { userId: string; email?: string }): Promise<{ ok: true; challengeId: string; options: unknown } | { ok: false; status: 409 | 503; error: string }> {
      if (!pk || !store?.createPasskeyChallenge) return { ok: false, status: 503, error: "passkeys_not_configured" };
      const passkeys = await store.listPasskeysByUserId(user.userId);
      if (!passkeys.length) return { ok: false, status: 409, error: "passkey_not_registered" };
      const options = await pk.generateAuthenticationOptions({
        rpID: pk.rpId,
        timeout: 60000,
        userVerification: "required",
        allowCredentials: passkeys.map((p) => ({ id: p.credentialId, transports: p.transports as any }))
      });
      const challengeId = randomUUID();
      await store.createPasskeyChallenge({ challengeId, userId: user.userId, email: user.email, challenge: options.challenge, flowType: "authentication", expiresAtMs: Date.now() + pk.challengeTtlMs });
      return { ok: true, challengeId, options };
    },
    async verify(user: { userId: string }, body: unknown): Promise<PasskeyAssertionResult> {
      if (!pk || !store?.consumePasskeyChallenge || !store.findPasskeyByCredentialId) return { ok: false, status: 503, error: "passkeys_not_configured" };
      const parsed = z.object({ challengeId: z.string().min(10).max(64), credentialId: z.string().min(10).max(1024).optional(), response: z.unknown() }).safeParse(body ?? {});
      if (!parsed.success) return { ok: false, status: 400, error: "invalid_request" };
      const challenge = await store.consumePasskeyChallenge(parsed.data.challengeId);
      if (!challenge || challenge.flowType !== "authentication" || challenge.userId !== user.userId) return { ok: false, status: 400, error: "passkey_challenge_invalid" };
      const credentialId = pk.deriveCredentialIdFromVerifyBody(parsed.data as { credentialId?: string; response: unknown });
      const credential = credentialId ? await store.findPasskeyByCredentialId(credentialId) : null;
      if (!credential || credential.userId !== user.userId) return { ok: false, status: 404, error: "passkey_credential_not_found" };
      const verification = await pk
        .verifyAuthenticationResponse({
          response: pk.normalizePasskeyResponsePayload(parsed.data.response) as any,
          expectedChallenge: challenge.challenge,
          expectedOrigin: pk.allowedOrigins,
          expectedRPID: pk.rpId,
          requireUserVerification: true,
          credential: { id: credential.credentialId, publicKey: pk.uint8ArrayFromBase64Url(credential.publicKeyB64Url), counter: Number(credential.counter), transports: credential.transports as any }
        })
        .catch(() => null);
      if (!verification?.verified) return { ok: false, status: 401, error: "passkey_verification_failed" };
      await store.updatePasskeyCounter?.(credential.credentialId, Number(verification.authenticationInfo.newCounter ?? credential.counter));
      return { ok: true, credentialId: credential.credentialId };
    }
  };
}

export function registerAccountSecurityRoutes(app: FastifyInstance, d: AccountSecurityRouteDeps): void {
  const enrolGate = createFactorEnrolGate({ security: d.security, store: d.store, verifyPassword: d.verifyPassword });

  async function signedIn(req: FastifyRequest, reply: FastifyReply) {
    if (!d.store || !d.security) {
      reply.code(503).send({ error: "portal_database_not_configured" });
      return null;
    }
    const user = await d.getCurrentUser(req);
    if (!user) {
      reply.code(401).send({ error: "not_authenticated" });
      return null;
    }
    return { user, store: d.store, security: d.security };
  }

  app.get("/portal/api/security/2fa", async (req, reply) => {
    const a = await signedIn(req, reply);
    if (!a) return reply;
    const [state, passkeys, access] = await Promise.all([a.security.load(a.user.userId), a.store.listPasskeysByUserId(a.user.userId), d.buildAccessContext(a.user)]);
    const status = a.security.status(state, passkeys.length, sessionHashOf(req));
    const admin = access.isSystemAdmin ? await a.security.adminRequirement(a.user.userId, status.enabled) : null;
    const pending = state.payout ? { destination: state.payout.destination, confirmed: Boolean(state.payout.confirmedAtMs), activatesAtMs: state.payout.activatesAtMs ?? null } : null;
    return reply.send({ ...status, admin, locked: state.lock ? { lockedAtMs: state.lock.lockedAtMs } : null, pendingDestination: pending });
  });

  app.post("/portal/api/security/2fa/totp/setup", async (req, reply) => {
    const a = await signedIn(req, reply);
    if (!a) return reply;
    if (a.user.emailVerified === false) return reply.code(403).send({ error: "email_not_verified" });
    // With a passkey already on, adding an authenticator needs it; the first factor needs the password (or an emailed code).
    const check = await enrolGate(req, a.user);
    if (!check.ok) return reply.code(check.status).send(check.body);
    const r = await a.security.startTotp(a.user.userId, a.user.email);
    if (!r.ok) return reply.code(r.error === "two_factor_key_not_configured" ? 503 : 409).send({ error: r.error });
    let qrSvg: string | null = null;
    try {
      qrSvg = textQrSvg(r.otpauthUri);
    } catch {
      qrSvg = null;
    }
    return reply.header("cache-control", "no-store").send({ ...r, qrSvg });
  });

  app.post("/portal/api/security/2fa/totp/enable", async (req, reply) => {
    const a = await signedIn(req, reply);
    if (!a) return reply;
    const parsed = codeBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", detail: "Send { code }." });
    const r = await a.security.enableTotp(a.user.userId, parsed.data.code);
    if (!r.ok) return reply.code(r.error === "totp_code_invalid" ? 401 : 409).send({ error: r.error });
    await d.sendTwoFactorChanged({ email: a.user.email, enabled: true }).catch((e) => req.log.warn({ error: String(e) }, "two_factor_email_failed"));
    req.log.info({ userId: a.user.userId }, "two_factor_enabled");
    return reply.header("cache-control", "no-store").send({ ok: true, recoveryCodes: r.recoveryCodes });
  });

  // A one-time code for re-authenticating (accounts that sign in without a password). Capped per account.
  app.post("/portal/api/security/reauth-code", async (req, reply) => {
    const a = await signedIn(req, reply);
    if (!a) return reply;
    if (!d.sendSecurityCode) return reply.code(503).send({ error: "email_not_configured" });
    const allowed = await a.security.emailCodeAllowed(a.user.userId, "reauth");
    if (!allowed.ok) return reply.code(429).header("retry-after", String(Math.ceil(allowed.retryAfterMs / 1000))).send({ error: "code_recently_sent", detail: "A code was sent recently. Check your email, or wait and try again." });
    const code = await a.security.issueReauthCode(a.user.userId);
    await d.sendSecurityCode({ email: a.user.email, code, ttlMinutes: Math.round(REAUTH_CODE_TTL_MS / 60_000) });
    return reply.send({ ok: true, ttlMinutes: Math.round(REAUTH_CODE_TTL_MS / 60_000) });
  });

  const codeError = (reply: FastifyReply, error: string) =>
    reply.code(error === "two_factor_rate_limited" ? 429 : error === "two_factor_not_enabled" ? 409 : 401).send({ error });

  app.post("/portal/api/security/2fa/totp/disable", async (req, reply) => {
    const a = await signedIn(req, reply);
    if (!a) return reply;
    const parsed = codeBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", detail: "Send { code }." });
    const r = await a.security.disableTotp(a.user.userId, parsed.data.code, sessionHashOf(req));
    if (!r.ok) return codeError(reply, r.error);
    await d.sendTwoFactorChanged({ email: a.user.email, enabled: false }).catch((e) => req.log.warn({ error: String(e) }, "two_factor_email_failed"));
    req.log.info({ userId: a.user.userId }, "two_factor_disabled");
    return reply.send({ ok: true });
  });

  app.post("/portal/api/security/2fa/recovery-codes", async (req, reply) => {
    const a = await signedIn(req, reply);
    if (!a) return reply;
    const parsed = codeBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", detail: "Send { code }." });
    const r = await a.security.regenerateRecoveryCodes(a.user.userId, parsed.data.code, sessionHashOf(req));
    if (!r.ok) return codeError(reply, r.error);
    return reply.header("cache-control", "no-store").send({ ok: true, recoveryCodes: r.recoveryCodes });
  });

  app.post("/portal/api/security/2fa/verify", async (req, reply) => {
    const a = await signedIn(req, reply);
    if (!a) return reply;
    const parsed = codeBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", detail: "Send { code }." });
    const sessionHash = sessionHashOf(req);
    const r = await a.security.verifyCode(a.user.userId, parsed.data.code, sessionHash);
    if (!r.ok) return codeError(reply, r.error);
    req.log.info({ userId: a.user.userId, factor: r.via, session: sessionHash?.slice(0, 16) ?? null }, "two_factor_step_up");
    const status = a.security.status(await a.security.load(a.user.userId), 0, sessionHash ?? undefined);
    return reply.send({ ok: true, via: r.via, stepUpActiveUntilMs: status.stepUpActiveUntilMs });
  });

  app.post("/portal/api/security/2fa/passkey/options", async (req, reply) => {
    const a = await signedIn(req, reply);
    if (!a) return reply;
    const r = await passkeyAssertion(d.passkey, a.store).options(a.user);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    return reply.send({ challengeId: r.challengeId, options: r.options });
  });

  app.post("/portal/api/security/2fa/passkey/verify", async (req, reply) => {
    const a = await signedIn(req, reply);
    if (!a) return reply;
    const r = await passkeyAssertion(d.passkey, a.store).verify(a.user, req.body);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    const sessionHash = sessionHashOf(req);
    // When this passkey was added: the Code step-up refuses young factors (code-step-up.ts).
    const since = (await a.store.listPasskeysByUserId(a.user.userId)).find((p) => p.credentialId === r.credentialId)?.createdAtMs;
    if (sessionHash) await a.security.grantStepUp(a.user.userId, sessionHash, "passkey", typeof since === "number" ? since : undefined);
    req.log.info({ userId: a.user.userId, factor: "passkey", session: sessionHash?.slice(0, 16) ?? null }, "two_factor_step_up");
    return reply.send({ ok: true, via: "passkey" });
  });

  // ── Emailed links ──

  app.get("/auth/account-security/confirm-destination", async (_req, reply) =>
    reply.header("cache-control", "no-store").type("text/html").send(
      linkPage({ title: "Confirm payout address", heading: "Confirm your new payout address", sub: "Payouts start going to it after the cooling-off period. We'll email you a link to cancel in case this wasn't you.", button: "Confirm payout address", action: "/auth/account-security/confirm-destination" })
    )
  );

  app.post("/auth/account-security/confirm-destination", async (req, reply) => {
    if (!d.store || !d.security) return reply.code(503).send({ error: "portal_database_not_configured" });
    const parsed = tokenBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "link_invalid" });
    const r = await d.security.confirmDestinationByToken(parsed.data.token);
    if (!r) return reply.code(400).send({ error: "link_invalid", detail: "This link has expired or was already used. Save the address again to get a new one." });
    const user = await d.store.getUserById(r.userId);
    if (user) await d.sendDestinationAdded({ email: user.email, destination: r.pending.destination, activatesAtMs: r.pending.activatesAtMs!, cancelToken: r.cancelToken }).catch((e) => req.log.warn({ error: String(e) }, "payout_destination_notice_failed"));
    req.log.info({ userId: r.userId, activatesAtMs: r.pending.activatesAtMs }, "payout_destination_confirmed");
    return reply.send({ ok: true, activatesAtMs: r.pending.activatesAtMs, message: `Confirmed. Payouts go to this address from ${new Date(r.pending.activatesAtMs!).toUTCString()}.` });
  });

  app.get("/auth/account-security/cancel-destination", async (_req, reply) =>
    reply.header("cache-control", "no-store").type("text/html").send(
      linkPage({ title: "Cancel payout address", heading: "Cancel the new payout address", sub: "This cancels the change and signs out every session on your account. Then reset your password and turn on two-factor authentication.", button: "Cancel the change and sign out everywhere", action: "/auth/account-security/cancel-destination", danger: true })
    )
  );

  app.post("/auth/account-security/cancel-destination", async (req, reply) => {
    if (!d.store || !d.security) return reply.code(503).send({ error: "portal_database_not_configured" });
    const parsed = tokenBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "link_invalid" });
    const r = await d.security.cancelDestinationByToken(parsed.data.token);
    if (!r) return reply.code(400).send({ error: "link_invalid", detail: "Nothing to cancel: the change was already cancelled, or replaced by a newer one." });
    await d.store.deleteSessionsForUser(r.userId);
    req.log.warn({ userId: r.userId }, "payout_destination_cancelled_by_link");
    return reply.send({ ok: true, message: "Cancelled. The new address will not be paid, and every session was signed out. Reset your password now (Forgot password on the sign-in page)." });
  });

  app.get("/auth/account-security/lock", async (_req, reply) =>
    reply.header("cache-control", "no-store").type("text/html").send(
      linkPage({ title: "Lock account", heading: "Lock your EdgeCoder account", sub: "Payouts are paused and every session is signed out. An EdgeCoder admin unlocks it after checking with you.", button: "Lock my account", action: "/auth/account-security/lock", danger: true })
    )
  );

  app.post("/auth/account-security/lock", async (req, reply) => {
    if (!d.store || !d.security) return reply.code(503).send({ error: "portal_database_not_configured" });
    const parsed = tokenBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "link_invalid" });
    const userId = await d.security.lockByToken(parsed.data.token);
    if (!userId) return reply.code(400).send({ error: "link_invalid", detail: "This link has expired. Sign in and change your password, or contact support." });
    await d.store.deleteSessionsForUser(userId);
    await Promise.resolve(d.pausePayouts(userId)).catch((e) => req.log.error({ error: String(e), userId }, "account_lock_pause_payouts_failed"));
    const user = await d.store.getUserById(userId);
    if (user) await d.sendAccountLocked({ email: user.email }).catch(() => undefined);
    req.log.warn({ userId }, "account_locked_by_link");
    return reply.send({ ok: true, message: "Your account is locked: payouts are paused and every session was signed out. Reset your password, then contact support to unlock it." });
  });

  // ── Admin: locked accounts ──

  async function systemAdmin(req: FastifyRequest, reply: FastifyReply) {
    const a = await signedIn(req, reply);
    if (!a) return null;
    if (!(await d.buildAccessContext(a.user)).isSystemAdmin) {
      reply.code(403).send({ error: "admin_only" });
      return null;
    }
    return a;
  }

  app.get("/portal/api/admin/security/locked", async (req, reply) => {
    const a = await systemAdmin(req, reply);
    if (!a) return reply;
    const locked = await a.security.listLocked();
    const users = await Promise.all(locked.map((l) => a.store.getUserById(l.userId).catch(() => null)));
    return reply.send({ accounts: locked.map((l, i) => ({ ...l, email: users[i]?.email ?? null })) });
  });

  app.post("/portal/api/admin/security/:userId/unlock", async (req, reply) => {
    const a = await systemAdmin(req, reply);
    if (!a) return reply;
    const { userId } = z.object({ userId: z.string().min(1).max(128) }).parse(req.params);
    if (!(await a.security.unlock(userId, a.user.email))) return reply.code(409).send({ error: "account_not_locked" });
    await Promise.resolve(d.resumePayouts(userId)).catch((e) => req.log.error({ error: String(e), userId }, "account_unlock_resume_payouts_failed"));
    await a.store.appendAdminAudit?.({ actorUserId: a.user.userId, actorEmail: a.user.email, action: "account.unlock", targetUserId: userId, targetEmailHint: null, detail: {} }).catch(() => undefined);
    req.log.warn({ userId, by: a.user.userId }, "account_unlocked");
    return reply.send({ ok: true, userId });
  });
}
