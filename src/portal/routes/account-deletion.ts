// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { AccountDeletion, DELETION_CODE_TTL_MS, type ReauthMethod } from "../account-deletion.js";
import { AGENT_EMAIL_DOMAIN } from "../store.js";
import { parseCookies, readCookie, sha256Hex } from "../portal-utils.js";
import { linkPage, type PasskeyAssertionResult } from "./account-security.js";

/*
 * Routes for src/portal/account-deletion.ts.
 *
 * Signed in:
 *   GET  /portal/api/account/deletion                 the schedule (or null) and which re-auth methods work
 *   POST /portal/api/account/deletion/passkey-options  WebAuthn options for a passkey re-auth
 *   POST /portal/api/account/deletion/email-code       emails a one-time code
 *   POST /portal/api/account/deletion                 { method, password | code | passkey, confirm: true } -> scheduled
 *   POST /portal/api/account/deletion/cancel          cancel during the grace period
 * Emailed link (no session needed; GET only shows a page, the page POSTs the token):
 *   /auth/account-deletion/cancel
 */

type User = { userId: string; email: string; role?: "user" | "admin"; emailVerified?: boolean; passwordHash?: string };

export interface AccountDeletionRouteDeps {
  deletion: AccountDeletion | null;
  getCurrentUser: (req: { headers: Record<string, unknown> }) => Promise<User | null>;
  isAdmin: (user: User) => Promise<boolean>;
  verifyPassword: (password: string, encoded: string) => Promise<boolean>;
  countPasskeys: (userId: string) => Promise<number>;
  passkey: {
    options(user: { userId: string; email?: string }): Promise<{ ok: true; challengeId: string; options: unknown } | { ok: false; status: 409 | 503; error: string }>;
    verify(user: { userId: string }, body: unknown): Promise<PasskeyAssertionResult>;
  } | null;
  /** Signs out every other session and mobile token; revokes the API keys. */
  cutAccess: (userId: string, keepSessionTokenHash: string | null) => Promise<void>;
  emailConfigured: boolean;
  sendCode: (input: { email: string; code: string; ttlMinutes: number }) => Promise<unknown>;
  sendScheduled: (input: { email: string; executeAfterMs: number; cancelToken: string }) => Promise<unknown>;
}

const reauthBody = z.discriminatedUnion("method", [
  z.object({ method: z.literal("password"), password: z.string().min(1).max(1024), confirm: z.literal(true) }),
  z.object({ method: z.literal("email_code"), code: z.string().trim().min(6).max(12), confirm: z.literal(true) }),
  z.object({ method: z.literal("passkey"), passkey: z.unknown(), confirm: z.literal(true) })
]);

/** The session token this request was made with (cookie or the apps' Bearer), hashed. */
function sessionTokenHash(req: FastifyRequest): string | null {
  const cookies = parseCookies(typeof req.headers.cookie === "string" ? req.headers.cookie : undefined);
  const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
  const token = readCookie(cookies, "edgecoder_portal_session") ?? (auth.startsWith("Bearer ") ? auth.slice(7) : undefined);
  return token ? sha256Hex(token) : null;
}

const hasRealEmail = (u: User) => !u.email.toLowerCase().endsWith(`@${AGENT_EMAIL_DOMAIN}`);

export function registerAccountDeletionRoutes(app: FastifyInstance, d: AccountDeletionRouteDeps): void {
  async function signedIn(req: FastifyRequest, reply: FastifyReply) {
    if (!d.deletion) {
      reply.code(503).send({ error: "portal_database_not_configured" });
      return null;
    }
    const user = await d.getCurrentUser(req);
    if (!user) {
      reply.code(401).send({ error: "not_authenticated" });
      return null;
    }
    return { user, deletion: d.deletion };
  }

  app.get("/portal/api/account/deletion", async (req, reply) => {
    const a = await signedIn(req, reply);
    if (!a) return reply;
    const [scheduled, passkeys, admin] = await Promise.all([a.deletion.status(a.user.userId), d.passkey ? d.countPasskeys(a.user.userId) : Promise.resolve(0), d.isAdmin(a.user)]);
    return reply.header("cache-control", "no-store").send({
      scheduled,
      allowed: !admin,
      methods: { password: !!a.user.passwordHash, passkey: passkeys > 0, emailCode: d.emailConfigured && hasRealEmail(a.user) }
    });
  });

  app.post("/portal/api/account/deletion/passkey-options", async (req, reply) => {
    const a = await signedIn(req, reply);
    if (!a) return reply;
    if (!d.passkey) return reply.code(503).send({ error: "passkeys_not_configured" });
    const r = await d.passkey.options({ userId: a.user.userId, email: a.user.email });
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    return reply.send({ challengeId: r.challengeId, options: r.options });
  });

  app.post("/portal/api/account/deletion/email-code", async (req, reply) => {
    const a = await signedIn(req, reply);
    if (!a) return reply;
    if (!d.emailConfigured || !hasRealEmail(a.user)) return reply.code(409).send({ error: "email_code_unavailable" });
    const r = await a.deletion.issueCode(a.user.userId);
    if (!r.ok) return reply.code(429).send({ error: r.error, message: "A code was just sent. Wait a minute before asking again." });
    try {
      await d.sendCode({ email: a.user.email, code: r.code, ttlMinutes: Math.round(DELETION_CODE_TTL_MS / 60_000) });
    } catch (err) {
      req.log.error({ error: String(err) }, "account_deletion_code_email_failed");
      return reply.code(502).send({ error: "email_failed", message: "Could not send the code. Try another way or try again." });
    }
    return reply.send({ ok: true, ttlMinutes: Math.round(DELETION_CODE_TTL_MS / 60_000) });
  });

  app.post("/portal/api/account/deletion", async (req, reply) => {
    const a = await signedIn(req, reply);
    if (!a) return reply;
    const parsed = reauthBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", message: "Confirm with your password, a passkey or the emailed code." });
    if (await d.isAdmin(a.user)) return reply.code(409).send({ error: "admin_account", message: "Admin accounts can't be deleted here. Remove the admin role first." });
    const body = parsed.data;
    const { userId } = a.user;
    let ok = false;
    if (body.method === "password") {
      if (!a.user.passwordHash) return reply.code(409).send({ error: "no_password", message: "This account has no password. Use a passkey or an emailed code." });
      if (!(await a.deletion.passwordAllowed(userId))) return reply.code(429).send({ error: "too_many_attempts", message: "Too many tries. Wait 15 minutes or use another way." });
      ok = await d.verifyPassword(body.password, a.user.passwordHash);
      if (!ok) await a.deletion.recordPasswordFailure(userId);
    } else if (body.method === "email_code") {
      ok = await a.deletion.checkCode(userId, body.code);
    } else {
      if (!d.passkey) return reply.code(503).send({ error: "passkeys_not_configured" });
      const r = await d.passkey.verify({ userId }, body.passkey);
      ok = r.ok;
    }
    if (!ok) return reply.code(401).send({ error: "reauth_failed", message: body.method === "password" ? "Wrong password." : body.method === "email_code" ? "Wrong or expired code." : "The passkey wasn't accepted." });

    const r = await a.deletion.schedule(userId, body.method as ReauthMethod);
    await d.cutAccess(userId, sessionTokenHash(req));
    if (r.cancelToken && hasRealEmail(a.user)) {
      await Promise.resolve(d.sendScheduled({ email: a.user.email, executeAfterMs: r.executeAfterMs, cancelToken: r.cancelToken })).catch((e) => req.log.warn({ error: String(e) }, "account_deletion_scheduled_email_failed"));
    }
    req.log.warn({ userId, via: body.method, executeAfterMs: r.executeAfterMs, already: r.already }, "account_deletion_scheduled");
    return reply.send({ ok: true, scheduled: await a.deletion.status(userId) });
  });

  app.post("/portal/api/account/deletion/cancel", async (req, reply) => {
    const a = await signedIn(req, reply);
    if (!a) return reply;
    const r = await a.deletion.cancel(a.user.userId);
    if (r === "in_progress") return reply.code(409).send({ error: "in_progress", message: "The deletion has already started and can't be cancelled." });
    if (r === "cancelled") req.log.warn({ userId: a.user.userId }, "account_deletion_cancelled");
    return reply.send({ ok: true, cancelled: r === "cancelled" });
  });

  // ── The emailed cancel link ──

  app.get("/auth/account-deletion/cancel", async (_req, reply) =>
    reply.header("cache-control", "no-store").type("text/html").send(
      linkPage({ title: "Cancel deletion", heading: "Keep your EdgeCoder account", sub: "This cancels the scheduled deletion. Nothing has been deleted yet.", button: "Cancel deletion", action: "/auth/account-deletion/cancel" })
    )
  );

  app.post("/auth/account-deletion/cancel", async (req, reply) => {
    if (!d.deletion) return reply.code(503).send({ error: "portal_database_not_configured" });
    const parsed = z.object({ token: z.string().min(20).max(400) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "link_invalid" });
    const r = await d.deletion.cancelByToken(parsed.data.token);
    if (!r.ok) {
      return reply.code(r.error === "in_progress" ? 409 : 400).send({ error: r.error, detail: r.error === "in_progress" ? "The deletion has already started and can't be cancelled." : "Nothing to cancel: the deletion was already cancelled, or the link is not valid." });
    }
    req.log.warn({ userId: r.userId }, "account_deletion_cancelled_by_link");
    return reply.send({ ok: true, message: "Cancelled. Your account stays. Sign in again on your other devices." });
  });
}
