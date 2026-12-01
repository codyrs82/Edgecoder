// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Plans API for the signed-in user (docs/plans-design.md; the page is pages/plans.ts):
 * - GET /portal/api/plans: tiers with today's prices in sats, the current plan, allowance left,
 *   renewal, notice, open invoices.
 * - POST /portal/api/plans/buy { tier, cycle, consentImmediateSupply }: a Lightning invoice (with
 *   `qrSvg`), or a change scheduled for the renewal (a lower tier, another cycle, or Free while a
 *   term runs). An invoice needs `consentImmediateSupply: true` (the checkout checkbox, Terms
 *   section 4A), else 400 `consent_required`; the time and TERMS_VERSION are kept with the purchase.
 *   `rail: "zcash"` (ZCASH_PAYMENTS_ENABLED) answers `{ zcash: invoice }` instead: a shielded address
 *   and ZEC amount for the price, followed at /portal/api/zcash/invoices/:invoiceId (zcash/routes.ts).
 * - GET /portal/api/plans/purchase/:intentId: an invoice's state; once paid, the plan is applied.
 * - POST /portal/api/plans/settings { autoRenew?, change?, cancel? }.
 * - POST /portal/api/plans/priority-pass: a signed priority pass for the account's own direct calls
 *   to a coordinator (src/common/plan-priority-pass.ts), `{ pass, priority, expiresAtMs }`; or
 *   `{ pass: null, priority: "standard" }` (plans off, Free/Pro, no signing key), asked again later.
 */

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { TERMS_VERSION } from "../../common/legal-notices.js";
import { withInvoiceQr } from "../invoice-qr.js";
import { withZcashQr } from "../zcash/routes.js";
import { zcashInvoiceView } from "../zcash/service.js";
import { PLAN_CYCLES, PLAN_TIERS } from "./logic.js";
import type { PlanService } from "./service.js";
import { signingKey } from "../portal-action-signer.js";
import { signPlanPriorityPass } from "../../common/plan-priority-pass.js";

export interface PlanRoutesDeps {
  plans: Pick<PlanService, "enabled" | "view" | "buy" | "purchaseStatus" | "settings" | "perks">;
  getCurrentUser: (req: { headers: Record<string, unknown> }) => Promise<{ userId: string } | null>;
}

export function registerPlanRoutes(app: FastifyInstance, deps: PlanRoutesDeps): void {
  const userOf = async (req: unknown, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    const user = await deps.getCurrentUser(req as { headers: Record<string, unknown> });
    if (!user) reply.code(401).send({ error: "not_authenticated" });
    return user;
  };

  app.get("/portal/api/plans", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    return reply.send(await deps.plans.view(user.userId));
  });

  app.post("/portal/api/plans/buy", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const parsed = z.object({ tier: z.enum(PLAN_TIERS), cycle: z.enum(PLAN_CYCLES).default("monthly"), consentImmediateSupply: z.boolean().optional(), rail: z.enum(["lightning", "zcash"]).default("lightning") }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_plan" });
    // Only an explicit true counts as consent; the service refuses an invoice without it.
    const consent = parsed.data.consentImmediateSupply === true ? { atMs: Date.now(), termsVersion: TERMS_VERSION } : null;
    const r = await deps.plans.buy(user.userId, parsed.data.tier, parsed.data.cycle, consent, parsed.data.rail);
    if (!r.ok) return reply.code(r.status).send({ error: r.error, message: r.message });
    if (r.kind === "scheduled") return reply.send({ scheduled: r.change });
    if (r.kind === "zcash") return reply.send(withZcashQr({ zcash: zcashInvoiceView(r.invoice) }));
    const p = r.purchase;
    return reply.send(withInvoiceQr(200, { intentId: p.intentId, invoice: p.invoice, kind: p.kind, tier: p.tier, cycle: p.cycle, usd: p.usd, amountSats: p.sats, expiresAtMs: p.expiresAtMs }));
  });

  app.get("/portal/api/plans/purchase/:intentId", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const parsed = z.object({ intentId: z.string().min(1).max(100) }).safeParse(req.params);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_intent" });
    const r = await deps.plans.purchaseStatus(user.userId, parsed.data.intentId);
    if (!r) return reply.code(404).send({ error: "unknown_intent" });
    return reply.send(r);
  });

  app.post("/portal/api/plans/settings", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const parsed = z
      .object({
        autoRenew: z.boolean().optional(),
        change: z.object({ tier: z.enum(PLAN_TIERS), cycle: z.enum(PLAN_CYCLES) }).nullable().optional(),
        cancel: z.boolean().optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_settings" });
    if (!deps.plans.enabled) return reply.code(404).send({ error: "plans_off" });
    await deps.plans.settings(user.userId, parsed.data);
    return reply.send(await deps.plans.view(user.userId));
  });

  // Signed priority pass (docs/plans-design.md "Built: step 3"): only while plans are on, only
  // above standard, only for the signed-in account. The desktop app asks again before it ends.
  app.post("/portal/api/plans/priority-pass", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    reply.header("cache-control", "no-store");
    const none = { pass: null, priority: "standard" as const };
    const key = deps.plans.enabled ? signingKey() : null;
    if (!key) return reply.send(none);
    const perks = await deps.plans.perks(user.userId).catch(() => null);
    const priority = perks?.priority;
    if (priority !== "priority" && priority !== "top") return reply.send(none);
    const { pass, expiresAtMs } = signPlanPriorityPass(key, { accountId: `acct-${user.userId}`, priority });
    return reply.send({ pass, priority, expiresAtMs });
  });
}
