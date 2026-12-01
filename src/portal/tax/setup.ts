// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Wires host tax info into the portal (docs/host-tax-info.md): the routes, the coordinator client
 * for payout totals, the withdraw gate and the daily retention sweep.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { coordinatorRequest } from "../coordinator-request.js";
import { moduleLogger } from "../../common/logger.js";
import type { SecondFactorGate } from "../routes/account-security.js";
import type { AdminAuditEntry } from "../account-admin.js";
import { taxPolicyFromConfig } from "./policy.js";
import { TaxSealer } from "./seal.js";
import { PgTaxProfileStore } from "./store.js";
import { createPayoutTaxHold, registerTaxInternalRoute, registerTaxRoutes, type AnnualPayoutLine, type TaxCoordinatorClient } from "./routes.js";
import type { AnnualPayoutTotal } from "./export.js";

const logger = moduleLogger("portal-tax");
const DAY_MS = 24 * 60 * 60 * 1000;

export function taxCoordinatorClient(d: { serviceToken: string | undefined; timeoutMs: number; coordinatorUrls: () => Promise<string[]> }): TaxCoordinatorClient {
  async function getJson(path: string): Promise<unknown | null> {
    const urls = await d.coordinatorUrls().catch(() => []);
    const base = urls[0]?.replace(/\/$/, "");
    if (!base || !d.serviceToken) return null;
    try {
      const res = await coordinatorRequest(`${base}${path}`, {
        method: "GET",
        headers: { "x-portal-service-token": d.serviceToken },
        headersTimeout: d.timeoutMs,
        bodyTimeout: Math.max(d.timeoutMs, 30_000)
      });
      if (res.statusCode !== 200) {
        await res.body.dump();
        return null;
      }
      return await res.body.json();
    } catch (error) {
      logger.warn({ error: error instanceof Error ? error.message : String(error), path: path.split("?")[0] }, "tax_coordinator_request_failed");
      return null;
    }
  }
  return {
    async annualTotals(year) {
      const r = (await getJson(`/economy/payouts/annual?year=${year}`)) as { accounts?: AnnualPayoutTotal[] } | null;
      return r && Array.isArray(r.accounts) ? r.accounts : null;
    },
    async annualPayouts(year, accountId) {
      const r = (await getJson(`/economy/payouts/annual?year=${year}&accountId=${encodeURIComponent(accountId)}`)) as { payouts?: AnnualPayoutLine[] } | null;
      return r && Array.isArray(r.payouts) ? r.payouts : null;
    },
    async hasEarnings(accountId) {
      const r = (await getJson(`/economy/payouts/${encodeURIComponent(accountId)}`)) as { balance?: { earnedMsat?: number; paidMsat?: number } } | null;
      if (!r || !r.balance) return null;
      return Number(r.balance.earnedMsat ?? 0) > 0 || Number(r.balance.paidMsat ?? 0) > 0;
    }
  };
}

export interface TaxSetupDeps {
  app: FastifyInstance;
  pool: Pick<Pool, "query"> | null;
  config: { HOST_TAX_INFO_REQUIRED?: boolean; HOST_TAX_INFO_ENFORCE_FROM?: string };
  env?: Record<string, string | undefined>;
  getCurrentUser: (req: { headers: Record<string, unknown> }) => Promise<{ userId: string; email: string } | null>;
  buildAccessContext: (user: { userId: string; email: string }) => Promise<{ isSystemAdmin: boolean }>;
  secondFactor: SecondFactorGate | null;
  appendAdminAudit: ((e: Omit<AdminAuditEntry, "auditId" | "atMs">) => Promise<string>) | null;
  clientIp: (req: FastifyRequest) => string;
  coordinator: TaxCoordinatorClient;
}

export function setupTaxInfo(d: TaxSetupDeps) {
  const { sealer, problem } = TaxSealer.fromEnv(d.env ?? process.env);
  const policy = taxPolicyFromConfig(d.config);
  const store = d.pool ? new PgTaxProfileStore(d.pool) : null;
  if (problem && problem !== "unset") logger.error({ problem }, "tax_info_key_rejected");
  if (policy.required && !sealer.enabled) logger.warn({ problem }, "tax_info_required_without_key");
  registerTaxRoutes(d.app, { store, sealer, keyProblem: problem, policy, coordinator: d.coordinator, getCurrentUser: d.getCurrentUser, buildAccessContext: d.buildAccessContext, secondFactor: d.secondFactor, appendAdminAudit: d.appendAdminAudit, clientIp: d.clientIp });
  return {
    policy,
    payoutTaxHold: createPayoutTaxHold({ store, policy }),
    registerInternal: (internal: FastifyInstance) => registerTaxInternalRoute(internal, { store, policy }),
    /** Daily: remove tax forms whose 7-year retention ended (superseded forms, deleted accounts). */
    startRetentionSweep() {
      if (!store) return;
      const run = () =>
        void store
          .sweepExpired(Date.now())
          .then((n) => n && logger.info({ removed: n }, "tax_profiles_swept"))
          .catch((error) => logger.warn({ error: String(error) }, "tax_profiles_sweep_failed"));
      setTimeout(run, 60_000).unref?.();
      setInterval(run, DAY_MS).unref?.();
    }
  };
}
