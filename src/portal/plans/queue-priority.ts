// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Plans step 3 (docs/plans-design.md): the buyer's queue priority goes with every model call the
 * portal forwards to a coordinator (`planPriority` in the POST /inference/submit body). The body is
 * covered by the portal's request signature (src/portal/coordinator-request.ts), so a coordinator
 * can tell the portal set it; from anyone else it is ignored (src/common/plan-priority.ts).
 *
 * Only while PLANS_ENABLED=on (setupPlans registers the lookup); standard is not sent, so with
 * plans off, or for Free and Pro, the request is exactly what it was.
 */

import type { PlanQueuePriority } from "../../common/plan-priority.js";

/** The account's priority now (null: unknown, sent as nothing). */
export type PlanPriorityLookup = (accountId: string) => Promise<PlanQueuePriority | null>;

let lookup: PlanPriorityLookup | null = null;

/** Set by setupPlans when plans are on; null turns it off (tests). */
export function setPlanPriorityLookup(next: PlanPriorityLookup | null): void {
  lookup = next;
}

/** Where the portal names a model call's buyer: the coordinator queues it (POST /inference/submit). */
export const PLAN_PRIORITY_PATHS: ReadonlySet<string> = new Set(["/inference/submit"]);

/**
 * `body` with the account's plan priority added when the call is one the coordinator queues and the
 * account's plan ranks above standard; otherwise `body` unchanged. A failed lookup sends nothing.
 */
export async function withPlanPriority(path: string, body: unknown, accountId: string): Promise<unknown> {
  if (!lookup || !PLAN_PRIORITY_PATHS.has(path) || !body || typeof body !== "object" || Array.isArray(body) || !accountId) return body;
  const priority = await lookup(accountId).catch(() => null);
  if (!priority || priority === "standard") return body;
  return { ...(body as Record<string, unknown>), planPriority: priority };
}

/**
 * A lookup from the plans' perks, cached per account for `ttlMs` (a chat turn makes several calls;
 * a plan change shows within the TTL). `accountId` is the portal's `acct-<userId>`.
 */
export function cachedPlanPriorityLookup(perks: (userId: string) => Promise<{ priority: PlanQueuePriority } | null>, opts: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}): PlanPriorityLookup {
  const ttlMs = opts.ttlMs ?? 30_000;
  const maxEntries = opts.maxEntries ?? 10_000;
  const now = opts.now ?? Date.now;
  const cache = new Map<string, { priority: PlanQueuePriority | null; atMs: number }>();
  return async (accountId) => {
    if (!accountId.startsWith("acct-")) return null;
    const hit = cache.get(accountId);
    const t = now();
    if (hit && t - hit.atMs < ttlMs) return hit.priority;
    const p = await perks(accountId.slice("acct-".length));
    const priority = p?.priority ?? null;
    if (cache.size >= maxEntries) cache.delete(cache.keys().next().value as string);
    cache.delete(accountId);
    cache.set(accountId, { priority, atMs: t });
    return priority;
  };
}
