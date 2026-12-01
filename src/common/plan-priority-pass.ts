// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Signed priority pass (docs/plans-design.md, "Built: step 3"). Calls the desktop app or an agent
 * sends straight to a coordinator (through this machine's agent, signed with the agent's key) are
 * not the portal's, so their `planPriority` is never believed. Instead the portal issues a
 * signed-in account a short-lived pass
 *
 *   { v: 1, typ: "plan-priority-pass", aud: "coordinator-queue", accountId, priority, nonce, iat, exp }
 *
 * signed with its existing Ed25519 key (PORTAL_ACTION_SIGNING_KEY), and the call carries it
 * (`planPass` in the POST /inference/submit body). A coordinator checks it with the portal keys it
 * already holds (PORTAL_ACTION_VERIFY_KEYS or the signed registry's), its expiry, and that its
 * account is the one the call is billed to; otherwise the call is standard. The pass is reusable
 * for its lifetime (a chat turn makes many calls) but only for its own account, so a copy can only
 * ever move that account's own calls up.
 *
 * Wire form: base64url(payload JSON) "." base64url(signature over DOMAIN + "\n" + payload JSON).
 * The domain prefix keeps a pass signature from ever verifying as a portal action assertion
 * (which signs the bare JSON, src/security/portal-action.ts) or a portal request signature
 * (src/security/service-request-signing.ts), and the reverse.
 */

import { randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { planRankOf, type PlanQueuePriority } from "./plan-priority.js";

export const PLAN_PASS_DOMAIN = "edgecoder-plan-priority-pass-v1";
export const PLAN_PASS_TYPE = "plan-priority-pass";
/** Who a pass is for: any coordinator's queue (a machine's agent may move between coordinators). */
export const PLAN_PASS_AUDIENCE = "coordinator-queue";
/** How long a pass lasts. Clients refresh it a few minutes before it ends. */
export const PLAN_PASS_TTL_MS = 15 * 60_000;
/** The longest lifetime a coordinator accepts (a pass with a later exp is refused). */
export const PLAN_PASS_MAX_LIFETIME_MS = 20 * 60_000;
/** Clock skew tolerated on iat (a portal clock slightly ahead). */
export const PLAN_PASS_SKEW_MS = 30_000;
/** Upper bound on the wire form (a pass is ~300 bytes). */
export const PLAN_PASS_MAX_CHARS = 2048;

export interface PlanPassPayload {
  v: 1;
  typ: typeof PLAN_PASS_TYPE;
  aud: typeof PLAN_PASS_AUDIENCE;
  accountId: string;
  priority: Exclude<PlanQueuePriority, "standard">;
  nonce: string;
  iat: number;
  exp: number;
}

const b64u = (b: Buffer) => b.toString("base64url");
const signedBytes = (json: Buffer) => Buffer.concat([Buffer.from(`${PLAN_PASS_DOMAIN}\n`, "utf8"), json]);

/** Issue a pass (the portal). Standard is never issued: there is nothing to move up. */
export function signPlanPriorityPass(
  key: KeyObject,
  input: { accountId: string; priority: Exclude<PlanQueuePriority, "standard">; nowMs?: number; ttlMs?: number; nonce?: string }
): { pass: string; expiresAtMs: number } {
  const now = input.nowMs ?? Date.now();
  const ttl = Math.min(input.ttlMs ?? PLAN_PASS_TTL_MS, PLAN_PASS_MAX_LIFETIME_MS);
  const payload: PlanPassPayload = {
    v: 1,
    typ: PLAN_PASS_TYPE,
    aud: PLAN_PASS_AUDIENCE,
    accountId: input.accountId,
    priority: input.priority,
    nonce: input.nonce ?? b64u(randomBytes(12)),
    iat: now,
    exp: now + ttl,
  };
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  return { pass: `${b64u(json)}.${b64u(sign(null, signedBytes(json), key))}`, expiresAtMs: payload.exp };
}

export type PlanPassRefusal = "malformed" | "no_keys" | "bad_signature" | "expired" | "not_yet_valid" | "lifetime_too_long" | "wrong_account" | "wrong_audience";

export type PlanPassDecision = { ok: true; priority: PlanPassPayload["priority"]; rank: number; accountId: string; expiresAtMs: number } | { ok: false; reason: PlanPassRefusal };

function decode(pass: unknown): { json: Buffer; sig: Buffer; payload: Record<string, unknown> } | null {
  if (typeof pass !== "string" || pass.length === 0 || pass.length > PLAN_PASS_MAX_CHARS) return null;
  const parts = pass.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const json = Buffer.from(parts[0], "base64url");
    const payload = JSON.parse(json.toString("utf8")) as unknown;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    return { json, sig: Buffer.from(parts[1], "base64url"), payload: payload as Record<string, unknown> };
  } catch {
    return null;
  }
}

/**
 * Check a pass for a call billed to `accountId` (the coordinator). The signature is checked
 * before anything the payload says is trusted.
 */
export function verifyPlanPriorityPass(pass: unknown, input: { keys: readonly KeyObject[]; accountId: string; nowMs?: number }): PlanPassDecision {
  const d = decode(pass);
  if (!d) return { ok: false, reason: "malformed" };
  if (input.keys.length === 0) return { ok: false, reason: "no_keys" };
  const msg = signedBytes(d.json);
  const good = input.keys.some((k) => {
    try {
      return verify(null, msg, k, d.sig);
    } catch {
      return false;
    }
  });
  if (!good) return { ok: false, reason: "bad_signature" };
  const p = d.payload;
  if (p.v !== 1 || p.typ !== PLAN_PASS_TYPE || typeof p.accountId !== "string" || typeof p.iat !== "number" || typeof p.exp !== "number" || typeof p.nonce !== "string") return { ok: false, reason: "malformed" };
  if (p.aud !== PLAN_PASS_AUDIENCE) return { ok: false, reason: "wrong_audience" };
  const rank = planRankOf(p.priority);
  if (rank === 0) return { ok: false, reason: "malformed" };
  const now = input.nowMs ?? Date.now();
  if (p.exp - p.iat > PLAN_PASS_MAX_LIFETIME_MS) return { ok: false, reason: "lifetime_too_long" };
  if (p.iat > now + PLAN_PASS_SKEW_MS) return { ok: false, reason: "not_yet_valid" };
  if (now >= p.exp) return { ok: false, reason: "expired" };
  if (!input.accountId || p.accountId !== input.accountId) return { ok: false, reason: "wrong_account" };
  return { ok: true, priority: p.priority as PlanPassPayload["priority"], rank, accountId: p.accountId, expiresAtMs: p.exp };
}

/** The rank a pass gives a call billed to `accountId`: 0 for no pass or any refusal. */
export function planPassRank(pass: unknown, keys: readonly KeyObject[], accountId: string, nowMs?: number): number {
  if (pass === undefined || pass === null || pass === "") return 0;
  const d = verifyPlanPriorityPass(pass, { keys, accountId, ...(nowMs !== undefined ? { nowMs } : {}) });
  return d.ok ? d.rank : 0;
}

/**
 * When a pass ends, read without checking the signature: for a client deciding when to refresh
 * or whether to still send what it holds (the coordinator checks it properly). Null when unreadable.
 */
export function planPassExpiresAtMs(pass: unknown): number | null {
  const d = decode(pass);
  const exp = d?.payload.exp;
  return typeof exp === "number" && Number.isFinite(exp) ? exp : null;
}
