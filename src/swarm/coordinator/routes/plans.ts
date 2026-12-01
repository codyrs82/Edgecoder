// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Plans step 2 (docs/plans-design.md): the ledger side of a plan. The portal keeps each account's
 * plan (src/portal/plans/) and calls these for the money, always naming the account (portal
 * callers only, never a signed agent):
 *
 * - POST /account/plan/invoice: a Lightning invoice for a plan price, with no fee and no cSats
 *   quoted (its settlement credits nothing). State: POST /account/intent, as for a top-up.
 * - POST /account/plan/grant: the monthly allowances a paid plan invoice, or a renewal from the
 *   balance, funds (PostgresStore.grantFundedPlanCredits checks them against what was paid).
 * - POST /account/plan/renew: auto-renew, paid from the account's bought cSats (never plan cSats).
 */
import { z } from "zod";
import { pgStore } from "../../../db/store.js";
import type { CoordinatorApp } from "../app.js";
import { callerAccount } from "../auth.js";
import { ECONOMY_PAYMENTS_ENABLED } from "../payouts.js";
import { createPaymentIntent, openIntentCountFor, MAX_OPEN_INTENTS_PER_ACCOUNT } from "../payments.js";
import { PAYMENT_INTENT_TTL_MS } from "../context.js";

/** Largest plan invoice (an Ultra year at a low BTC price stays under it). */
export const PLAN_INVOICE_MAX_SATS = 20_000_000;
/**
 * Most plan cSats one funding may grant per sat paid: an annual plan's 12 monthly allowances with
 * the 5% bonus for 10 months' price (12 × 1.05 / 10). The portal's catalog stays at or under it.
 */
export const PLAN_MAX_ALLOWANCE_RATIO = 1.26;

const account = z.string().min(3).max(200);

export function registerPlanRoutes(app: CoordinatorApp): void {
  const portalAccount = async (req: unknown, route: string, requested: string | undefined) => {
    const caller = await callerAccount(req, route, requested);
    if ("error" in caller) return caller;
    if (caller.via !== "portal") return { status: 403, error: "portal_only" };
    return caller;
  };

  app.post("/account/plan/invoice", async (req, reply) => {
    const parsed = z.object({ accountId: account, amountSats: z.number().int().min(100).max(PLAN_INVOICE_MAX_SATS) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_plan_invoice" });
    const caller = await portalAccount(req, "/account/plan/invoice", parsed.data.accountId);
    if ("error" in caller) return reply.code(caller.status).send({ error: caller.error });
    if (!ECONOMY_PAYMENTS_ENABLED) return reply.code(503).send({ error: "payments_disabled" });
    if (!pgStore) return reply.code(503).send({ error: "plans_need_postgres" });
    if ((await openIntentCountFor(caller.accountId)) >= MAX_OPEN_INTENTS_PER_ACCOUNT) return reply.code(429).send({ error: "too_many_open_invoices" });
    const intent = await createPaymentIntent(caller.accountId, parsed.data.amountSats, "lightning", { plan: true });
    return reply.send({ intentId: intent.intentId, invoice: intent.invoiceRef, amountSats: intent.amountSats, network: intent.network, expiresInSeconds: Math.floor(PAYMENT_INTENT_TTL_MS / 1000) });
  });

  app.post("/account/plan/grant", async (req, reply) => {
    const parsed = z
      .object({
        accountId: account,
        funding: z.object({ kind: z.enum(["invoice", "balance"]), id: z.string().min(1).max(200).regex(/^[A-Za-z0-9._:-]+$/) }),
        grants: z
          .array(z.object({ m: z.number().int().min(0).max(11), paidCredits: z.number().min(0).max(PLAN_INVOICE_MAX_SATS), bonusCredits: z.number().min(0).max(PLAN_INVOICE_MAX_SATS), expiresAtMs: z.number().int().positive() }))
          .min(1)
          .max(12),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_plan_grant" });
    const caller = await portalAccount(req, "/account/plan/grant", parsed.data.accountId);
    if ("error" in caller) return reply.code(caller.status).send({ error: caller.error });
    if (!pgStore) return reply.code(503).send({ error: "plans_need_postgres" });
    const r = await pgStore.grantFundedPlanCredits({ accountId: caller.accountId, funding: parsed.data.funding, grants: parsed.data.grants, maxRatio: PLAN_MAX_ALLOWANCE_RATIO });
    if (r.status === "refused") return reply.code(r.error === "funding_not_paid" ? 409 : 422).send({ error: r.error, ...(r.detail ? { detail: r.detail } : {}) });
    return reply.send(r);
  });

  app.post("/account/plan/renew", async (req, reply) => {
    const parsed = z.object({ accountId: account, key: z.string().min(1).max(200).regex(/^[A-Za-z0-9._:-]+$/), amountCSats: z.number().positive().max(PLAN_INVOICE_MAX_SATS) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_plan_renewal" });
    const caller = await portalAccount(req, "/account/plan/renew", parsed.data.accountId);
    if ("error" in caller) return reply.code(caller.status).send({ error: caller.error });
    if (!pgStore) return reply.code(503).send({ error: "plans_need_postgres" });
    return reply.send(await pgStore.renewPlanFromBought({ accountId: caller.accountId, key: parsed.data.key, amountCSats: parsed.data.amountCSats }));
  });
}
