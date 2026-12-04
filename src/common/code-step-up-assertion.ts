// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { createHash, randomBytes, sign, verify, type KeyObject } from "node:crypto";

/*
 * Code step-up assertions (security audit 2026-12-03, A2): the Mac checks the step-up itself.
 *
 * The portal decides whether a signed-in session made a fresh step-up (code-step-up.ts). Until now
 * the Mac trusted that decision blindly, and the portal made it from the session mode in the Mac's
 * own snapshot, which a session could forge. Now, for the commands that need a step-up (a message
 * to a session in Full access, switching a session to Full access), the portal attaches a short
 * assertion signed with its Ed25519 key (PORTAL_ACTION_SIGNING_KEY):
 *
 *   { v: 1, accountId, sessionId, action, digest, nonce, iat, exp }
 *
 * bound to the account, the session, the action and its parameters (the message text, the mode).
 * The Mac learns the portal's public key from its own sync answer (over TLS, with its own session),
 * refuses those commands without a valid assertion, and takes each nonce once.
 *
 * The signed bytes start with CODE_STEP_UP_DOMAIN, so a signature made for a portal action
 * (portal-action.ts signs bare JSON) or a request (service-request-signing.ts) is never valid here,
 * nor the other way round.
 */

export const CODE_STEP_UP_DOMAIN = "edgecoder-code-step-up-v1\n";
export const CODE_STEP_UP_MAX_LIFETIME_MS = 2 * 60_000;
export const CODE_STEP_UP_SKEW_MS = 30_000;

export type CodeStepUpAction = "message" | "settings" | "approve";

export interface CodeStepUpPayload {
  v: 1;
  accountId: string;
  sessionId: string;
  action: CodeStepUpAction;
  digest: string;
  nonce: string;
  iat: number;
  exp: number;
}

/**
 * A sealed message (an end-to-end encrypted session's, docs/chat-e2e.md) as an assertion can name it:
 * SHA-256 of its envelope with the keys sorted, so it doesn't matter how JSON on the way ordered them.
 * The portal never sees the text, so an assertion for a sealed message is bound to this instead.
 */
export function sealedMessageHash(envelope: unknown): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v;
  return createHash("sha256").update(JSON.stringify(canon(envelope) ?? null)).digest("hex");
}

/**
 * The parameters an assertion is bound to: a different message or mode gives a different digest. A
 * message is either its text or, sealed, `e2e: { messageId, cipherHash }` (sealedMessageHash): the
 * two never share a digest, so one can't stand in for the other.
 */
export function codeStepUpDigest(action: CodeStepUpAction, args: Record<string, unknown>): string {
  const s = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? null : JSON.stringify(v));
  const sealed = action === "message" && args.e2e && typeof args.e2e === "object" ? (args.e2e as { messageId?: unknown; cipherHash?: unknown }) : null;
  const params = sealed
    ? { e2e: { messageId: s(sealed.messageId), cipherHash: s(sealed.cipherHash) } }
    : action === "message" ? { text: s(args.text) } : action === "approve" ? { callId: s(args.callId), approved: args.approved === true } : { mode: s(args.mode) };
  return createHash("sha256").update(`${action}\n${JSON.stringify(params)}`).digest("hex");
}

const b64u = (b: Buffer) => b.toString("base64url");

export function signCodeStepUp(
  key: KeyObject,
  input: { accountId: string; sessionId: string; action: CodeStepUpAction; args: Record<string, unknown>; nowMs?: number; ttlMs?: number },
): string {
  const now = input.nowMs ?? Date.now();
  const payload: CodeStepUpPayload = {
    v: 1,
    accountId: input.accountId,
    sessionId: input.sessionId,
    action: input.action,
    digest: codeStepUpDigest(input.action, input.args),
    nonce: b64u(randomBytes(18)),
    iat: now,
    exp: now + Math.min(input.ttlMs ?? CODE_STEP_UP_MAX_LIFETIME_MS, CODE_STEP_UP_MAX_LIFETIME_MS),
  };
  const body = Buffer.from(JSON.stringify(payload));
  return `${b64u(body)}.${b64u(sign(null, Buffer.concat([Buffer.from(CODE_STEP_UP_DOMAIN), body]), key))}`;
}

export type CodeStepUpRefusal = "missing" | "no_key" | "malformed" | "bad_signature" | "expired" | "not_yet_valid" | "wrong_account" | "wrong_session" | "wrong_action" | "wrong_parameters" | "replayed";

/** Nonces taken on this Mac (in memory: an assertion lives 2 minutes, a restart forgets nothing that matters). */
export class NonceOnce {
  private seen = new Map<string, number>();
  take(nonce: string, expMs: number, nowMs: number): boolean {
    for (const [n, at] of this.seen) if (at < nowMs) this.seen.delete(n);
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, expMs + CODE_STEP_UP_SKEW_MS);
    return true;
  }
  /** Taken already (and not yet expired)? */
  has(nonce: string, nowMs: number): boolean {
    const at = this.seen.get(nonce);
    return at !== undefined && at >= nowMs;
  }
}

export function verifyCodeStepUp(
  token: string | undefined,
  expected: { accountId: string; sessionId: string; action: CodeStepUpAction; args: Record<string, unknown> },
  /** consume false: check only (the nonce isn't taken; the caller takes it once every check of a batch passed). */
  ctx: { keys: readonly KeyObject[]; nonces: NonceOnce; nowMs?: number; consume?: boolean },
): { ok: true; payload: CodeStepUpPayload } | { ok: false; reason: CodeStepUpRefusal } {
  if (!token) return { ok: false, reason: "missing" };
  if (!ctx.keys.length) return { ok: false, reason: "no_key" };
  const now = ctx.nowMs ?? Date.now();
  const parts = token.trim().split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: "malformed" };
  const body = Buffer.from(parts[0], "base64url");
  const sig = Buffer.from(parts[1], "base64url");
  if (sig.length !== 64) return { ok: false, reason: "malformed" };
  const signed = Buffer.concat([Buffer.from(CODE_STEP_UP_DOMAIN), body]);
  if (!ctx.keys.some((k) => {
    try {
      return verify(null, signed, k, sig);
    } catch {
      return false;
    }
  })) return { ok: false, reason: "bad_signature" };
  let p: CodeStepUpPayload;
  try {
    p = JSON.parse(body.toString("utf8"));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (p?.v !== 1 || typeof p.accountId !== "string" || typeof p.sessionId !== "string" || typeof p.action !== "string" || typeof p.digest !== "string" || typeof p.nonce !== "string" || p.nonce.length < 16 || p.nonce.length > 128 || !Number.isFinite(p.iat) || !Number.isFinite(p.exp)) {
    return { ok: false, reason: "malformed" };
  }
  if (p.exp < p.iat || p.exp - p.iat > CODE_STEP_UP_MAX_LIFETIME_MS) return { ok: false, reason: "malformed" };
  if (p.iat > now + CODE_STEP_UP_SKEW_MS) return { ok: false, reason: "not_yet_valid" };
  if (now > p.exp) return { ok: false, reason: "expired" };
  if (p.accountId !== expected.accountId) return { ok: false, reason: "wrong_account" };
  if (p.sessionId !== expected.sessionId) return { ok: false, reason: "wrong_session" };
  if (p.action !== expected.action) return { ok: false, reason: "wrong_action" };
  if (p.digest !== codeStepUpDigest(expected.action, expected.args)) return { ok: false, reason: "wrong_parameters" };
  // Last, so a refused assertion doesn't spend its nonce.
  if (ctx.consume === false ? ctx.nonces.has(p.nonce, now) : !ctx.nonces.take(p.nonce, p.exp, now)) return { ok: false, reason: "replayed" };
  return { ok: true, payload: p };
}
