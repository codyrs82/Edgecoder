// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Queue priority from the buyer's plan (docs/plans-design.md, "Built: step 3"). Shared by the
 * portal, which sends it with each model call it forwards (`planPriority` in the body of
 * POST /inference/submit, covered by the portal's request signature), and the coordinator, which
 * orders waiting calls by it (src/swarm/queue.ts). A coordinator believes it only from the portal.
 */

export type PlanQueuePriority = "standard" | "priority" | "top";

/** Highest rank (top). Standard is 0. */
export const MAX_PLAN_RANK = 2;

const RANKS: Record<PlanQueuePriority, number> = { standard: 0, priority: 1, top: 2 };

/** Rank of a priority sent on the wire: 0 for anything that is not a known tier. */
export function planRankOf(v: unknown): number {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(RANKS, v) ? RANKS[v as PlanQueuePriority] : 0;
}

/**
 * How long a waiting call takes to climb one rank (PLAN_PRIORITY_AGING_MS). A standard call that
 * has waited 2 × this competes with a fresh top call on equal terms, so lower tiers never starve.
 * 0 turns plan priority off on this coordinator (every call ranks the same).
 */
export const DEFAULT_PLAN_AGING_MS = 5_000;

export function planAgingMsFromEnv(env: Record<string, string | undefined> = process.env): number {
  const raw = env.PLAN_PRIORITY_AGING_MS;
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(n) ? Math.min(120_000, Math.max(0, Math.floor(n))) : DEFAULT_PLAN_AGING_MS;
}

/** A waiting call's rank now: its plan's rank plus one per `agingMs` waited, at most MAX_PLAN_RANK. */
export function effectivePlanRank(rank: number, waitedMs: number, agingMs: number): number {
  if (agingMs <= 0) return MAX_PLAN_RANK;
  return Math.min(MAX_PLAN_RANK, Math.max(0, rank) + Math.floor(Math.max(0, waitedMs) / agingMs));
}

/**
 * The rank a coordinator gives a call: the sent priority only when the request is the portal's
 * (a verified portal signature, or its service token during the migration); else 0, so a client
 * cannot promote its own calls by naming a tier.
 */
export function trustedPlanRank(sent: unknown, fromPortal: boolean): number {
  return fromPortal ? planRankOf(sent) : 0;
}
