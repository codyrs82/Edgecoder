// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Plan and bought cSats in the ledger (docs/plans-design.md).
 *
 * Every credit_transactions row has a `bucket`: `plan` (a plan period's allowance: spent first,
 * expires) or `bought` (top-ups, earnings, refunds: never expires). Rows written before plans are
 * all `bought`. An account's total balance is unchanged (SUM(earn) - SUM(spend) over every row), so
 * every existing balance check, host earning and payout keeps working as before; the plan part is
 * SUM over the account's `plan` rows, and bought = total - plan.
 *
 * The rows this module writes (all under the account's credit advisory lock):
 * - grant: `plan_grant:<key>` (the part paid for) and `plan_bonus:<key>` (the 5% bonus, or a whole
 *   admin grant), earn, bucket plan, with `expires_at_ms`.
 * - draw (on every spend of the account's own cSats, in the spend's transaction): the plan part of
 *   the spend moves to bought first, as a pair that leaves the total unchanged:
 *   `plan_draw:<spendTxId>` (spend, plan) and `plan_draw_in:<spendTxId>` (earn, bought), reason
 *   `plan_draw:<link>` (link: the spend's task, else its tx id). The spend row itself is unchanged.
 * - return (when a refund gives back part of a spend that drew plan cSats): the refunded part that
 *   came from the plan goes back to it, `plan_return:<refundTxId>` (earn, plan) and
 *   `plan_return_out:<refundTxId>` (spend, bought), reason `plan_return:<link>`. Without it a
 *   reserve-and-refund would turn expiring plan cSats into bought ones.
 * - expiry: plan cSats above what the account's unexpired grants hold go to
 *   PLAN_BREAKAGE_ACCOUNT (`plan_expiry:<account>:<now>` spend plan, `plan_breakage:<account>:<now>`
 *   earn bought). Spends use plan cSats first and the oldest grant expires first, so what is left of
 *   expired grants is exactly max(0, plan - unexpired grants). Recomputed from committed rows under
 *   the account lock, so seeds sharing the database never expire the same cSats twice.
 *
 * All SQL here is built with inlined literals (escapeLiteral / checked numbers) so the same text runs
 * inside the multi-statement reserve batch (PostgresStore.reserveTaskBillingDebitSql) and on its own.
 */

import { escapeLiteral } from "pg";

/** EdgeCoder's revenue account for expired plan cSats (never paid to hosts). */
export const PLAN_BREAKAGE_ACCOUNT = "network:plan_breakage";

export type CreditBucket = "plan" | "bought";

/** How often each coordinator runs the expiry sweep (PostgresStore.sweepExpiredPlanCredits). */
export const PLAN_EXPIRY_SWEEP_INTERVAL_MS = 10 * 60_000;

/** Reason prefixes of the rows above. */
export const PLAN_GRANT_PREFIX = "plan_grant:";
export const PLAN_BONUS_PREFIX = "plan_bonus:";
export const PLAN_DRAW_PREFIX = "plan_draw:";
export const PLAN_RETURN_PREFIX = "plan_return:";
export const PLAN_EXPIRY_REASON = "plan_expiry";

/** Bookkeeping rows that move cSats between one account's own buckets (total unchanged): hidden from activity lists. */
export function isPlanInternalReason(reason: string | null | undefined): boolean {
  const r = String(reason ?? "");
  return r.startsWith(PLAN_DRAW_PREFIX) || r.startsWith(PLAN_RETURN_PREFIX);
}

const L = escapeLiteral;
const int = (n: number): string => {
  if (!Number.isFinite(n)) throw new Error("invalid_number");
  return String(Math.round(n));
};

const COLS = "(tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms, bucket, expires_at_ms)";
const SIGNED = "CASE WHEN tx_type = 'spend' THEN -credits ELSE credits END";

/**
 * CTEs (no leading WITH, no trailing comma) that expire the account's lapsed plan cSats and then
 * draw `creditsSql` (a numeric SQL expression) from what is left, both only when `whenSql` is true.
 * `name` prefixes the CTE names so the fragment can sit inside a larger statement. Within one
 * statement the inserts cannot see each other, so the draw is computed from the same read:
 * plan after expiry = LEAST(plan, unexpired grants).
 */
export function planSpendCtes(input: { name: string; accountId: string; spendTxId: string; link: string; creditsSql: string; nowMs: number; whenSql: string }): string {
  const n = input.name;
  const a = L(input.accountId);
  const now = int(input.nowMs);
  return `${n}_pl AS (
  SELECT COALESCE(SUM(${SIGNED}), 0) AS plan,
         COALESCE(SUM(credits) FILTER (WHERE tx_type = 'earn' AND expires_at_ms > ${now}), 0) AS live
    FROM credit_transactions WHERE account_id = ${a} AND bucket = 'plan'
),
${n}_x AS (SELECT GREATEST(plan - live, 0) AS expired, GREATEST(LEAST(plan, live), 0) AS left_after FROM ${n}_pl WHERE ${input.whenSql}),
${n}_exp AS (
  INSERT INTO credit_transactions ${COLS}
  SELECT ${L(`plan_expiry:${input.accountId}:${now}`)}, ${a}, 'spend', expired, ${L(PLAN_EXPIRY_REASON)}, NULL::text, ${now}::bigint, 'plan', NULL::bigint FROM ${n}_x WHERE expired > 0
  UNION ALL
  SELECT ${L(`plan_breakage:${input.accountId}:${now}`)}, ${L(PLAN_BREAKAGE_ACCOUNT)}, 'earn', expired, ${L(`${PLAN_EXPIRY_REASON}:${input.accountId}`)}, NULL::text, ${now}::bigint, 'bought', NULL::bigint FROM ${n}_x WHERE expired > 0
  ON CONFLICT (tx_id) DO NOTHING RETURNING tx_id
),
${n}_d AS (SELECT LEAST(left_after, round(${input.creditsSql}, 6)) AS amt FROM ${n}_x WHERE left_after > 0),
${n}_draw AS (
  INSERT INTO credit_transactions ${COLS}
  SELECT ${L(`plan_draw:${input.spendTxId}`)}, ${a}, 'spend', amt, ${L(PLAN_DRAW_PREFIX + input.link)}, NULL::text, ${now}::bigint, 'plan', NULL::bigint FROM ${n}_d WHERE amt > 0
  UNION ALL
  SELECT ${L(`plan_draw_in:${input.spendTxId}`)}, ${a}, 'earn', amt, ${L(PLAN_DRAW_PREFIX + input.link)}, NULL::text, ${now}::bigint, 'bought', NULL::bigint FROM ${n}_d WHERE amt > 0
  ON CONFLICT (tx_id) DO NOTHING RETURNING tx_id
)`;
}

/** planSpendCtes as one statement, for a spend row already written in this transaction. */
export function planSpendSql(input: { accountId: string; spendTxId: string; link: string; credits: number; nowMs: number }): string {
  if (!(input.credits > 0)) throw new Error("invalid_credit_amount");
  const ctes = planSpendCtes({ name: "p", accountId: input.accountId, spendTxId: input.spendTxId, link: input.link, creditsSql: `${L(String(input.credits))}::numeric`, nowMs: input.nowMs, whenSql: "TRUE" });
  return `WITH ${ctes}
SELECT (SELECT COALESCE(SUM(expired), 0) FROM p_x)::text AS expired, (SELECT COALESCE(SUM(amt), 0) FROM p_d)::text AS drawn`;
}

/** Only the expiry part (the sweep for accounts that spend nothing). */
export function planExpirySql(accountId: string, nowMs: number): string {
  const ctes = planSpendCtes({ name: "p", accountId, spendTxId: "", link: "", creditsSql: "0::numeric", nowMs, whenSql: "TRUE" });
  return `WITH ${ctes}
SELECT (SELECT COALESCE(SUM(expired), 0) FROM p_x)::text AS expired`;
}

/**
 * Give back to the plan the part of a refund that came from it. The spends of `link` took `spent`,
 * of which `drawn` came from the plan (and `returned` already went back); spends use plan cSats
 * first, so the refunded (unused) part is the bought part first:
 * back to plan = clamp(refund - (spent - drawn), 0, drawn - returned).
 * Run in the refund row's transaction, under the account's credit lock, only when the refund row
 * was actually written (a repeat writes nothing).
 */
export function planReturnSql(input: { accountId: string; refundTxId: string; link: string; refundCredits: number; nowMs: number }): string {
  const a = L(input.accountId);
  const now = int(input.nowMs);
  const link = L(input.link);
  return `WITH o AS (
  SELECT COALESCE(SUM(credits) FILTER (WHERE tx_type = 'spend' AND reason = ${L(PLAN_DRAW_PREFIX + input.link)}), 0) AS drawn,
         COALESCE(SUM(credits) FILTER (WHERE tx_type = 'earn' AND reason = ${L(PLAN_RETURN_PREFIX + input.link)}), 0) AS returned
    FROM credit_transactions WHERE account_id = ${a} AND bucket = 'plan' AND reason IN (${L(PLAN_DRAW_PREFIX + input.link)}, ${L(PLAN_RETURN_PREFIX + input.link)})
),
s AS (
  SELECT COALESCE(SUM(credits), 0) AS spent FROM credit_transactions
   WHERE account_id = ${a} AND tx_type = 'spend' AND bucket = 'bought' AND (related_task_id = ${link} OR tx_id = ${link})
),
r AS (
  SELECT round(LEAST(GREATEST(${L(String(input.refundCredits))}::numeric - (s.spent - o.drawn), 0), o.drawn - o.returned), 6) AS amt FROM o, s
),
ins AS (
  INSERT INTO credit_transactions ${COLS}
  SELECT ${L(`plan_return:${input.refundTxId}`)}, ${a}, 'earn', amt, ${L(PLAN_RETURN_PREFIX + input.link)}, NULL::text, ${now}::bigint, 'plan', NULL::bigint FROM r WHERE amt > 0
  UNION ALL
  SELECT ${L(`plan_return_out:${input.refundTxId}`)}, ${a}, 'spend', amt, ${L(PLAN_RETURN_PREFIX + input.link)}, NULL::text, ${now}::bigint, 'bought', NULL::bigint FROM r WHERE amt > 0
  ON CONFLICT (tx_id) DO NOTHING RETURNING tx_id
)
SELECT (SELECT COALESCE(SUM(amt), 0) FROM r WHERE amt > 0)::text AS returned`;
}

/** An account's buckets as the balance APIs show them. */
export interface CreditBuckets {
  /** plan + bought. */
  total: number;
  plan: number;
  bought: number;
  /** The next date plan cSats lapse and how many would (if none are spent before), else null. */
  nextExpiry: { atMs: number; credits: number } | null;
}

/**
 * Plan cSats lapse oldest grant first: at a grant's expiry, what is left above the grants that are
 * still unexpired after it goes. `grants` are the account's unexpired plan grants (expires_at_ms
 * in the future), `plan` its plan balance now.
 */
export function nextPlanExpiry(plan: number, grants: Array<{ expiresAtMs: number; credits: number }>): { atMs: number; credits: number } | null {
  const sorted = [...grants].filter((g) => g.credits > 0).sort((a, b) => a.expiresAtMs - b.expiresAtMs);
  let left = plan;
  for (let i = 0; i < sorted.length; i++) {
    const at = sorted[i].expiresAtMs;
    const liveAfter = sorted.filter((g) => g.expiresAtMs > at).reduce((s, g) => s + g.credits, 0);
    const lapse = Math.round(Math.max(0, left - liveAfter) * 1e6) / 1e6;
    if (lapse > 0) return { atMs: at, credits: lapse };
    left = Math.min(left, liveAfter);
  }
  return null;
}
