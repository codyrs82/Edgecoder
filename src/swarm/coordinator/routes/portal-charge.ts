// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * POST /ledger/v1/portal-charge (src/ledger-service/portal-charge.ts): the portal charges an
 * account's wallet for what it runs itself (cloud workspace time). Only a request the portal signed
 * for this coordinator, verified in full (audience, body hash, single-use nonce), naming the same
 * account in x-edgecoder-account as in the body; the legacy service token alone is refused. Seeds
 * only: a coordinator that bills through the ledger service has no wallets to charge.
 */
import { chargeCreditsUpTo, remoteLedger } from "../../../credits/store.js";
import { PORTAL_CHARGE_MAX_CSATS, PORTAL_CHARGE_PATH, portalChargeSchema, type PortalChargeReply } from "../../../ledger-service/portal-charge.js";
import { PORTAL_ACCOUNT_HEADER } from "../../../security/service-request-signing.js";
import type { CoordinatorApp } from "../app.js";
import { isPortalSignedRequest } from "../auth.js";

export interface PortalChargeDeps {
  isPortalSigned: (headers: Record<string, unknown>) => boolean;
  /** This coordinator holds the ledger (not billing through LEDGER_SERVICE_URL). */
  ledgerLocal: () => boolean;
  charge: typeof chargeCreditsUpTo;
  log?: { info: (o: object, msg: string) => void; warn: (o: object, msg: string) => void };
}

type Answer = { code: number; body: Record<string, unknown> };

const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;

/** The route's logic, apart from Fastify (tests drive it directly too). */
export async function handlePortalCharge(deps: PortalChargeDeps, headers: Record<string, unknown>, rawBody: unknown): Promise<Answer> {
  if (!deps.isPortalSigned(headers)) return { code: 401, body: { error: "portal_signature_required" } };
  if (!deps.ledgerLocal()) return { code: 503, body: { error: "ledger_not_here" } };
  const parsed = portalChargeSchema.safeParse(rawBody ?? {});
  if (!parsed.success) return { code: 400, body: { error: "invalid_request" } };
  const b = parsed.data;
  if (b.amountCSats > PORTAL_CHARGE_MAX_CSATS) return { code: 400, body: { error: "amount_too_large", maxCSats: PORTAL_CHARGE_MAX_CSATS } };
  if (round6(b.amountCSats) <= 0) return { code: 400, body: { error: "invalid_request" } };
  const signedFor = headers[PORTAL_ACCOUNT_HEADER];
  if (typeof signedFor !== "string" || signedFor !== b.accountId) return { code: 403, body: { error: "account_mismatch" } };
  const r = await deps.charge(b.accountId, b.amountCSats, b.reason, b.ref, b.idempotencyKey);
  if (r.status === "unknown") return { code: 404, body: { error: "unknown_account" } };
  const requested = round6(b.amountCSats);
  const reply: PortalChargeReply = {
    status: r.status,
    chargedCSats: round6(r.charged),
    requestedCSats: requested,
    shortCSats: r.status === "duplicate" ? 0 : round6(Math.max(0, requested - r.charged)),
    balanceCSats: round6(Math.max(0, r.balance)),
    txId: r.txId,
  };
  deps.log?.info({ accountId: b.accountId, reason: b.reason, ref: b.ref, status: r.status, charged: reply.chargedCSats, requested }, "portal_charge");
  return { code: 200, body: reply as unknown as Record<string, unknown> };
}

export function registerPortalChargeRoute(app: CoordinatorApp): void {
  const deps: PortalChargeDeps = {
    isPortalSigned: isPortalSignedRequest,
    ledgerLocal: () => remoteLedger() === null,
    charge: chargeCreditsUpTo,
    log: { info: (o, m) => app.log.info(o, m), warn: (o, m) => app.log.warn(o, m) },
  };
  app.post(PORTAL_CHARGE_PATH, async (req, reply) => {
    try {
      const a = await handlePortalCharge(deps, (req.headers ?? {}) as Record<string, unknown>, req.body);
      return reply.code(a.code).send(a.body);
    } catch (err) {
      req.log.error({ err }, "portal_charge_failed");
      return reply.code(500).send({ error: "charge_failed" });
    }
  });
}
