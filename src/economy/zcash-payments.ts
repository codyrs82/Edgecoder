// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Zcash plans and top-ups (docs/plans-design.md, "Zcash (first version)" and "Built: step 4"): the
 * pure parts. The seed quotes, the wallet service (src/zcash-wallet/) receives, and this module
 * decides what a set of received notes is worth.
 *
 * - Quote: a USD price in ZEC at the median of at least two ZEC/USD sources, and in sats at the
 *   median BTC/USD of the same moment; locked for ZCASH_QUOTE_TTL_MS (30 minutes).
 * - Each invoice has its own shielded (Orchard) address from the wallet service, which holds only a
 *   viewing key. Every note paid to it is credited once (its txid and index are kept on the
 *   payment intent that credited it).
 * - Confirmation: a note counts after ZCASH_PAYMENTS_CONFIRMATIONS (10) confirmations.
 * - Tolerance: a plan paid within ±1% (ZCASH_TOLERANCE_BPS) of the quote starts the plan with what
 *   was paid; more than 1% over, the plan gets the quoted amount and the rest is bought cSats; more
 *   than 1% under (once the quote has expired), everything is bought cSats and the plan isn't started.
 * - cSats: the payment's USD value at the quote, in sats at the quote's BTC price (1 cSat = 1 sat).
 *   A note first seen after the quote expired is valued at the lower of the quote and the price when
 *   it is credited (a late payer can't pick the better price).
 *
 * Payment intent ids (settled rows in payment_intents, wallet_type 'zcash'):
 *   zcash:<invoice>:plan            the plan's payment (no cSats quoted: the plan grants are funded by it)
 *   zcash:<invoice>:main            the bought cSats of a top-up, an over-payment or an under-paid plan
 *   zcash:<invoice>:n:<txid>:<i>    a note that came after the invoice was settled (bought cSats)
 */

import { z } from "zod";
import type { JsonNumberSource } from "./rate-oracle.js";

export type ZcashPurpose = "plan" | "topup";

export const ZEC_ZAT = 100_000_000;
export const ZCASH_INTENT_PREFIX = "zcash:";
/** Invoice ids are UUIDs made by the seed (no LIKE wildcards, safe in intent ids and paths). */
export const ZCASH_INVOICE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const DEFAULT_ZEC_USD_SOURCES: JsonNumberSource[] = [
  { name: "coinbase", url: "https://api.coinbase.com/v2/prices/ZEC-USD/spot", path: "data.amount" },
  { name: "kraken", url: "https://api.kraken.com/0/public/Ticker?pair=ZECUSD", path: "result.XZECZUSD.c[0]" },
  { name: "gemini", url: "https://api.gemini.com/v1/pubticker/zecusd", path: "last" },
  { name: "coingecko", url: "https://api.coingecko.com/api/v3/simple/price?ids=zcash&vs_currencies=usd", path: "zcash.usd" },
];

export interface ZcashPaymentsConfig {
  /** Confirmations before a note is credited. */
  confirmations: number;
  /** How long a quote holds (ms). */
  quoteTtlMs: number;
  /** Accepted difference from the quoted amount for a plan, in basis points (100 = 1%). */
  toleranceBps: number;
}

export const DEFAULT_ZCASH_PAYMENTS_CONFIG: ZcashPaymentsConfig = { confirmations: 10, quoteTtlMs: 30 * 60_000, toleranceBps: 100 };

export interface ZcashQuote {
  invoiceId: string;
  accountId: string;
  purpose: ZcashPurpose;
  usd: number;
  /** ZEC to pay, in zatoshi (rounded up). */
  zat: number;
  usdPerZec: number;
  btcUsd: number;
  /** The USD price in sats at btcUsd. */
  sats: number;
  createdAtMs: number;
  expiresAtMs: number;
}

export const zcashQuoteSchema = z.object({
  invoiceId: z.string().regex(ZCASH_INVOICE_ID_RE),
  accountId: z.string().min(1).max(200),
  purpose: z.enum(["plan", "topup"]),
  usd: z.number().positive(),
  zat: z.number().int().positive(),
  usdPerZec: z.number().positive(),
  btcUsd: z.number().positive(),
  sats: z.number().int().positive(),
  createdAtMs: z.number().int().positive(),
  expiresAtMs: z.number().int().positive(),
});

/** Whole sats for a USD amount at a BTC price (as plans/logic.ts usdToSats). */
export function usdToSatsAt(usd: number, btcUsd: number): number {
  if (!(btcUsd > 0) || !(usd >= 0)) throw new Error("invalid_price");
  return Math.round((usd / btcUsd) * 100_000_000);
}

export function zatToUsd(zat: number, usdPerZec: number): number {
  return (zat / ZEC_ZAT) * usdPerZec;
}

export function buildZcashQuote(input: { invoiceId: string; accountId: string; purpose: ZcashPurpose; usd: number; usdPerZec: number; btcUsd: number; nowMs: number; ttlMs: number }): ZcashQuote {
  if (!(input.usdPerZec > 0) || !(input.btcUsd > 0)) throw new Error("zcash_no_rate");
  if (!(input.usd > 0)) throw new Error("zcash_bad_amount");
  const usd = Math.round(input.usd * 100) / 100;
  return {
    invoiceId: input.invoiceId,
    accountId: input.accountId,
    purpose: input.purpose,
    usd,
    zat: Math.ceil((usd / input.usdPerZec) * ZEC_ZAT),
    usdPerZec: input.usdPerZec,
    btcUsd: input.btcUsd,
    sats: usdToSatsAt(usd, input.btcUsd),
    createdAtMs: input.nowMs,
    expiresAtMs: input.nowMs + input.ttlMs,
  };
}

/** ZIP-321 payment URI (address and amount in ZEC, 8 decimals at most). */
export function zcashUri(address: string, zat: number): string {
  const whole = Math.floor(zat / ZEC_ZAT);
  const frac = String(zat % ZEC_ZAT).padStart(8, "0").replace(/0+$/, "");
  return `zcash:${address}?amount=${whole}${frac ? "." + frac : ""}`;
}

/** A note received at an invoice's address, as the wallet service reports it. */
export interface WalletNote {
  txid: string;
  /** Output (Sapling) or action (Orchard) index in the transaction. */
  index: number;
  zat: number;
  confirmations: number;
  /** When the wallet service first saw it (mempool or block time, whichever came first). */
  firstSeenMs: number;
}

export const noteKey = (n: Pick<WalletNote, "txid" | "index">): string => `${n.txid}:${n.index}`;

/** A payment intent to write (settled). `sats` is gross; the seed applies the purchase fee to top-ups. */
export interface ZcashCredit {
  intentId: string;
  kind: "plan" | "topup";
  zat: number;
  usd: number;
  sats: number;
  usdPerZec: number;
  /** Note keys this credit covers (stored in the intent's tx_ref). */
  notes: string[];
}

export type ZcashInvoiceStatus =
  /** Nothing received yet, quote still open. */
  | "waiting"
  /** Something received, less than the quote (within tolerance), quote still open. */
  | "partial"
  /** Received enough (or the quote is over) and waiting for confirmations. */
  | "confirming"
  /** Paid: the plan started, or the top-up credited. */
  | "settled"
  /** A plan paid more than the tolerance short: credited as bought cSats; the plan didn't start. */
  | "underpaid"
  /** Paid only after the quote expired: credited as bought cSats (a plan didn't start). */
  | "late"
  /** The quote expired and nothing was received. */
  | "expired";

export interface ZcashEvaluation {
  status: ZcashInvoiceStatus;
  receivedZat: number;
  /** Lowest confirmation count of the notes not yet credited (null: none). */
  confirmations: number | null;
  required: number;
  /** Intents to write now (never one already in `done`). */
  credits: ZcashCredit[];
  /** A late note is confirmed but no current price was given: ask again with one. */
  needsCurrentPrice: boolean;
}

export const planIntentId = (invoiceId: string) => `${ZCASH_INTENT_PREFIX}${invoiceId}:plan`;
export const mainIntentId = (invoiceId: string) => `${ZCASH_INTENT_PREFIX}${invoiceId}:main`;
export const noteIntentId = (invoiceId: string, n: Pick<WalletNote, "txid" | "index">) => `${ZCASH_INTENT_PREFIX}${invoiceId}:n:${n.txid}:${n.index}`;

/**
 * What an invoice's notes are worth now. `done` is what was already written for it (intent ids and
 * the note keys they cover), so calling this again after a write returns no credit twice.
 * `currentUsdPerZec` prices notes first seen after the quote expired (null: not fetched).
 */
export function evaluateZcashInvoice(
  q: ZcashQuote,
  notes: WalletNote[],
  opts: { nowMs: number; config: ZcashPaymentsConfig; done: { intentIds: ReadonlySet<string>; covered: ReadonlySet<string> }; currentUsdPerZec?: number | null }
): ZcashEvaluation {
  const cfg = opts.config;
  const tol = cfg.toleranceBps / 10_000;
  const expired = opts.nowMs > q.expiresAtMs;
  const valid = notes.filter((n) => n.zat > 0 && Number.isInteger(n.zat));
  const receivedZat = valid.reduce((s, n) => s + n.zat, 0);
  const fresh = valid.filter((n) => !opts.done.covered.has(noteKey(n)));
  const confirmed = (n: WalletNote) => n.confirmations >= cfg.confirmations;
  const credits: ZcashCredit[] = [];
  const out = (status: ZcashInvoiceStatus, needsCurrentPrice = false): ZcashEvaluation => ({
    status,
    receivedZat,
    confirmations: fresh.length ? Math.min(...fresh.map((n) => n.confirmations)) : null,
    required: cfg.confirmations,
    credits,
    needsCurrentPrice,
  });
  const value = (zat: number, usdPerZec: number) => {
    const usd = zatToUsd(zat, usdPerZec);
    return { usd: Math.round(usd * 1e6) / 1e6, sats: usdToSatsAt(usd, q.btcUsd) };
  };

  const hasPlan = opts.done.intentIds.has(planIntentId(q.invoiceId));
  const hasMain = opts.done.intentIds.has(mainIntentId(q.invoiceId));
  let mainDone = hasPlan || hasMain;
  let status: ZcashInvoiceStatus | null = mainDone ? (q.purpose === "plan" && !hasPlan ? "underpaid" : "settled") : null;
  let extras = fresh;

  if (!mainDone) {
    const inQuote = fresh.filter((n) => n.firstSeenMs <= q.expiresAtMs);
    const sum = inQuote.reduce((s, n) => s + n.zat, 0);
    if (inQuote.length === 0) {
      if (!expired) return out("waiting");
      // Nothing on time: anything that came later is bought cSats (below).
      status = valid.length ? "late" : "expired";
    } else if (!inQuote.every(confirmed)) {
      return out(sum >= (1 - tol) * q.zat || expired ? "confirming" : "partial");
    } else if (sum < (1 - tol) * q.zat && !expired) {
      return out("partial");
    } else {
      const keys = inQuote.map(noteKey);
      const v = value(sum, q.usdPerZec);
      if (q.purpose === "plan" && sum >= (1 - tol) * q.zat) {
        if (sum <= (1 + tol) * q.zat) {
          credits.push({ intentId: planIntentId(q.invoiceId), kind: "plan", zat: sum, usd: v.usd, sats: v.sats, usdPerZec: q.usdPerZec, notes: keys });
        } else {
          const extra = value(sum - q.zat, q.usdPerZec);
          credits.push({ intentId: planIntentId(q.invoiceId), kind: "plan", zat: q.zat, usd: q.usd, sats: q.sats, usdPerZec: q.usdPerZec, notes: keys });
          if (extra.sats > 0) credits.push({ intentId: mainIntentId(q.invoiceId), kind: "topup", zat: sum - q.zat, usd: extra.usd, sats: extra.sats, usdPerZec: q.usdPerZec, notes: keys });
        }
        status = "settled";
      } else {
        if (v.sats > 0) credits.push({ intentId: mainIntentId(q.invoiceId), kind: "topup", zat: sum, usd: v.usd, sats: v.sats, usdPerZec: q.usdPerZec, notes: keys });
        status = q.purpose === "plan" ? "underpaid" : "settled";
      }
      mainDone = true;
      const covered = new Set(keys);
      extras = fresh.filter((n) => !covered.has(noteKey(n)));
    }
  }

  // Notes after the invoice was settled (or after it expired unpaid): each one bought cSats.
  let needsCurrentPrice = false;
  for (const n of extras) {
    if (!confirmed(n)) continue;
    let rate = q.usdPerZec;
    if (n.firstSeenMs > q.expiresAtMs) {
      if (!(opts.currentUsdPerZec && opts.currentUsdPerZec > 0)) {
        needsCurrentPrice = true;
        continue;
      }
      rate = Math.min(q.usdPerZec, opts.currentUsdPerZec);
    }
    const v = value(n.zat, rate);
    if (v.sats > 0) credits.push({ intentId: noteIntentId(q.invoiceId, n), kind: "topup", zat: n.zat, usd: v.usd, sats: v.sats, usdPerZec: rate, notes: [noteKey(n)] });
  }
  return out(status ?? "waiting", needsCurrentPrice);
}

/** The purchase fee on bought cSats (COORDINATOR_FEE_BPS, as for Lightning); none on a plan payment. */
export function zcashCreditFee(c: Pick<ZcashCredit, "kind" | "sats">, feeBps: number): { feeBps: number; feeSats: number; netSats: number } {
  if (c.kind === "plan") return { feeBps: 0, feeSats: 0, netSats: c.sats };
  const feeSats = Math.floor((c.sats * feeBps) / 10_000);
  return { feeBps, feeSats, netSats: Math.max(0, c.sats - feeSats) };
}
