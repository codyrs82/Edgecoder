// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Zcash payments for the signed-in user (ZCASH_PAYMENTS_ENABLED; service.ts):
 * - GET /portal/api/zcash: whether Zcash is on, and the account's recent Zcash invoices.
 * - POST /portal/api/zcash/topup { usd }: a Zcash invoice that buys cSats (bought, never expire),
 *   with `qrSvg` for its payment URI.
 * - GET /portal/api/zcash/invoices/:invoiceId: an invoice's state, checked with the seed now.
 * A plan is bought with POST /portal/api/plans/buy { rail: "zcash" } (plans/routes.ts).
 */

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { zcashUriQrSvg } from "../invoice-qr.js";
import { zcashInvoiceView, type ZcashPayments } from "./service.js";

/** Top-up limits in USD (the seed enforces its own maximum, ZCASH_TOPUP_MAX_USD). */
export const ZCASH_TOPUP_MIN_USD = 1;
export const ZCASH_TOPUP_MAX_USD = 1_000;

/** `{ zcash: view }` with `qrSvg` added for the payment URI. */
export function withZcashQr(body: { zcash: Record<string, unknown> }): unknown {
  const uri = body.zcash.uri;
  const qrSvg = typeof uri === "string" ? zcashUriQrSvg(uri) : null;
  return qrSvg ? { ...body, qrSvg } : body;
}

export function registerZcashRoutes(app: FastifyInstance, deps: { zcash: ZcashPayments; getCurrentUser: (req: { headers: Record<string, unknown> }) => Promise<{ userId: string } | null> }): void {
  const userOf = async (req: unknown, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    const user = await deps.getCurrentUser(req as { headers: Record<string, unknown> });
    if (!user) reply.code(401).send({ error: "not_authenticated" });
    return user;
  };

  app.get("/portal/api/zcash", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    if (!deps.zcash.enabled) return reply.send({ enabled: false, invoices: [] });
    const list = await deps.zcash.invoices(user.userId);
    return reply.send({ enabled: true, minUsd: ZCASH_TOPUP_MIN_USD, maxUsd: ZCASH_TOPUP_MAX_USD, invoices: list.slice(-10).reverse().map(zcashInvoiceView) });
  });

  app.post("/portal/api/zcash/topup", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const parsed = z.object({ usd: z.number().min(ZCASH_TOPUP_MIN_USD).max(ZCASH_TOPUP_MAX_USD) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_amount", detail: `usd: ${ZCASH_TOPUP_MIN_USD} to ${ZCASH_TOPUP_MAX_USD}` });
    const r = await deps.zcash.createInvoice(user.userId, "topup", Math.round(parsed.data.usd * 100) / 100);
    if (!r.ok) return reply.code(r.status).send({ error: r.error, message: r.message });
    return reply.send(withZcashQr({ zcash: zcashInvoiceView(r.invoice) }));
  });

  app.get("/portal/api/zcash/invoices/:invoiceId", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const parsed = z.object({ invoiceId: z.string().min(1).max(64) }).safeParse(req.params);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_invoice" });
    const rec = await deps.zcash.status(user.userId, parsed.data.invoiceId);
    if (!rec) return reply.code(404).send({ error: "unknown_invoice" });
    return reply.send({ zcash: zcashInvoiceView(rec) });
  });
}
