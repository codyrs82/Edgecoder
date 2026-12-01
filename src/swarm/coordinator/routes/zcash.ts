// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Zcash plans and top-ups (ZCASH_PAYMENTS_ENABLED; docs/plans-design.md "Built: step 4"). Portal
 * callers only, always naming the account:
 *
 * - POST /account/zcash/invoice { purpose: "plan" | "topup", usd }: a quote (ZEC and sats at the
 *   median prices of the moment, locked for ZCASH_QUOTE_TTL_MS) and a fresh shielded address from
 *   the wallet service. Returns { invoiceId, address, uri, quote, confirmations }.
 * - POST /account/zcash/settle { invoiceId }: asks the wallet service what the address received,
 *   writes what is due (settled payment intents with fixed ids; bought cSats for a top-up), and
 *   returns where the invoice stands. A plan's payment (`plan.intentId`) is then granted through
 *   /account/plan/grant like a paid Lightning plan invoice.
 */
import { z } from "zod";
import { NETWORK_FEE_POOL_ACCOUNT } from "../../../credits/store.js";
import { pgStore } from "../../../db/store.js";
import { ZcashSeedService } from "../../../economy/zcash-seed.js";
import { createZcashPriceFeed, zecSourcesFromJson } from "../../../economy/zcash-prices.js";
import { HttpZcashWallet } from "../../../economy/zcash-wallet-client.js";
import type { CoordinatorApp } from "../app.js";
import { callerAccount } from "../auth.js";
import { BITCOIN_NETWORK, CC, COORDINATOR_FEE_BPS, identity } from "../context.js";
import { ECONOMY_PAYMENTS_ENABLED } from "../payouts.js";

/** Largest plan payment (an Ultra year is $2,000 at the default catalog). */
export const ZCASH_PLAN_MAX_USD = 10_000;

const account = z.string().min(3).max(200);

let service: ZcashSeedService | null | undefined;
function zcashService(app: CoordinatorApp): ZcashSeedService | null {
  if (service !== undefined) return service;
  const store = pgStore;
  if (CC.ZCASH_PAYMENTS_ENABLED !== "on" || !CC.ZCASH_WALLET_URL || !CC.ZCASH_WALLET_TOKEN || !store) {
    service = null;
    return null;
  }
  service = new ZcashSeedService({
    wallet: new HttpZcashWallet(CC.ZCASH_WALLET_URL, CC.ZCASH_WALLET_TOKEN),
    prices: createZcashPriceFeed({ zecSources: zecSourcesFromJson(CC.ZCASH_PRICE_SOURCES_JSON, (m) => app.log.warn({}, m)) }),
    store: {
      listZcashIntents: (invoiceId) => store.listZcashIntents(invoiceId),
      recordZcashCredits: (input) => store.recordZcashCredits({ ...input, coordinatorId: identity.peerId, network: BITCOIN_NETWORK, feePoolAccount: NETWORK_FEE_POOL_ACCOUNT }),
    },
    config: { confirmations: CC.ZCASH_PAYMENTS_CONFIRMATIONS, quoteTtlMs: CC.ZCASH_QUOTE_TTL_MS, toleranceBps: CC.ZCASH_TOLERANCE_BPS },
    feeBps: COORDINATOR_FEE_BPS,
    maxTopupUsd: CC.ZCASH_TOPUP_MAX_USD,
    maxPlanUsd: ZCASH_PLAN_MAX_USD,
    log: app.log,
  });
  return service;
}

export function registerZcashRoutes(app: CoordinatorApp): void {
  const portalAccount = async (req: unknown, route: string, requested: string | undefined) => {
    const caller = await callerAccount(req, route, requested);
    if ("error" in caller) return caller;
    if (caller.via !== "portal") return { status: 403, error: "portal_only" };
    return caller;
  };
  const off = { error: "zcash_disabled" };

  app.post("/account/zcash/invoice", async (req, reply) => {
    const parsed = z.object({ accountId: account, purpose: z.enum(["plan", "topup"]), usd: z.number().positive().max(ZCASH_PLAN_MAX_USD) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_zcash_invoice" });
    const caller = await portalAccount(req, "/account/zcash/invoice", parsed.data.accountId);
    if ("error" in caller) return reply.code(caller.status).send({ error: caller.error });
    if (!ECONOMY_PAYMENTS_ENABLED) return reply.code(503).send({ error: "payments_disabled" });
    if (!pgStore) return reply.code(503).send({ error: "zcash_needs_postgres" });
    const svc = zcashService(app);
    if (!svc) return reply.code(404).send(off);
    const r = await svc.createInvoice(caller.accountId, parsed.data.purpose, parsed.data.usd);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    return reply.send(r);
  });

  app.post("/account/zcash/settle", async (req, reply) => {
    const parsed = z.object({ accountId: account, invoiceId: z.string().min(1).max(64) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_zcash_settle" });
    const caller = await portalAccount(req, "/account/zcash/settle", parsed.data.accountId);
    if ("error" in caller) return reply.code(caller.status).send({ error: caller.error });
    if (!pgStore) return reply.code(503).send({ error: "zcash_needs_postgres" });
    const svc = zcashService(app);
    if (!svc) return reply.code(404).send(off);
    try {
      const view = await svc.settle(caller.accountId, parsed.data.invoiceId);
      if (!view) return reply.code(404).send({ error: "unknown_invoice" });
      return reply.send(view);
    } catch (err) {
      req.log.warn({ err: (err as Error).message, invoiceId: parsed.data.invoiceId }, "zcash_settle_failed");
      return reply.code(502).send({ error: "zcash_wallet_unavailable" });
    }
  });
}
