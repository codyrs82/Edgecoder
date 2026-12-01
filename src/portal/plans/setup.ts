// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/** Plans for the portal server (src/portal/plans/service.ts) and Zcash payments (src/portal/zcash/): null without a database. */

import type { FastifyInstance } from "fastify";
import type { KeyedRows } from "../cloud-failover/service.js";
import type { PlanPerks } from "./logic.js";
import { registerPlanRoutes } from "./routes.js";
import { planCatalogFromEnv } from "./logic.js";
import { PlanService } from "./service.js";
import { cachedPlanPriorityLookup, setPlanPriorityLookup } from "./queue-priority.js";
import { registerZcashRoutes } from "../zcash/routes.js";
import { ZcashPayments } from "../zcash/service.js";

type Transport = (method: "GET" | "POST", path: string, body?: Record<string, unknown>) => Promise<{ status: number; json: unknown }>;

/** The rate oracle's BTC price (GET /economy/rates/current), null when unknown or stale. */
export async function oracleBtcUsd(transport: Transport): Promise<number | null> {
  const r = await transport("GET", "/economy/rates/current");
  if (r.status !== 200) return null;
  const j = (r.json ?? {}) as { stale?: boolean; epoch?: { btcUsd?: unknown } | null };
  const btc = Number(j.epoch?.btcUsd);
  return j.stale === true || !(btc > 0) ? null : btc;
}

export function createPlanService(deps: {
  enabled: boolean;
  /** Zcash plans and top-ups (ZCASH_PAYMENTS_ENABLED). */
  zcashEnabled?: boolean;
  rows: KeyedRows | null;
  /** A seed call as the portal for an account (routes/compute.ts portalCoordinatorTransport). */
  transport: (accountId: string) => Transport;
  emailOf: (userId: string) => Promise<string | null>;
  sendEmail: (input: { email: string; subject: string; line: string }) => Promise<void>;
  log: { info: (o: object, msg: string) => void; warn: (o: object, msg: string) => void };
  env?: Record<string, string | undefined>;
}): PlanService | null {
  return createPayments(deps)?.plans ?? null;
}

/** The plan service and the Zcash payments it can be paid with (each other's hooks wired). */
export function createPayments(deps: Parameters<typeof createPlanService>[0]): { plans: PlanService; zcash: ZcashPayments } | null {
  if (!deps.rows) return null;
  const catalog = planCatalogFromEnv(deps.env ?? process.env, (msg) => deps.log.warn({}, msg));
  const coord = (accountId: string, method: "GET" | "POST", path: string, body?: Record<string, unknown>) => deps.transport(accountId)(method, path, body);
  let plans: PlanService | null = null;
  const zcash = new ZcashPayments({
    enabled: deps.zcashEnabled === true,
    rows: deps.rows,
    coord,
    onPlanPaid: async (userId, purchase) => (plans ? plans.applyZcashPayment(userId, purchase) : false),
    log: deps.log,
  });
  plans = new PlanService({
    enabled: deps.enabled,
    catalog,
    rows: deps.rows,
    zcash: deps.zcashEnabled ? zcash : null,
    coord,
    btcUsd: () => oracleBtcUsd(deps.transport("")),
    remind: async (userId, message) => {
      const email = await deps.emailOf(userId);
      if (email) await deps.sendEmail({ email, subject: message.subject, line: message.line });
    },
    log: deps.log,
  });
  return { plans, zcash };
}

/**
 * The portal server's plans: the service, its routes and tick. Returns the perks lookup the cloud
 * workspaces and Bits use, or undefined when plans are off (their own settings apply). With plans
 * on, model calls the portal forwards to a coordinator carry the buyer's queue priority
 * (queue-priority.ts).
 */
export function setupPlans(
  app: FastifyInstance,
  deps: Parameters<typeof createPlanService>[0] & { getCurrentUser: (req: { headers: Record<string, unknown> }) => Promise<{ userId: string } | null> }
): ((userId: string) => Promise<PlanPerks | null>) | undefined {
  const made = createPayments(deps);
  if (!made) return undefined;
  const { plans, zcash } = made;
  registerPlanRoutes(app, { plans, getCurrentUser: deps.getCurrentUser });
  registerZcashRoutes(app, { zcash, getCurrentUser: deps.getCurrentUser });
  plans.start();
  setPlanPriorityLookup(plans.enabled ? cachedPlanPriorityLookup((userId) => plans.perks(userId)) : null);
  zcash.start();
  return plans.enabled ? (userId) => plans.perks(userId) : undefined;
}
