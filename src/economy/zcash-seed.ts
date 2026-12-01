// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The seed's side of Zcash plans and top-ups (src/swarm/coordinator/routes/zcash.ts): it quotes,
 * asks the wallet service for the invoice's address and what it received, and writes the settled
 * payment intents (and the bought cSats) with fixed ids. The portal never names an amount: it asks
 * for an invoice of a USD price and later asks "settle invoice X", and the seed works out the rest
 * from the wallet service, as it asks LND for a Lightning invoice.
 *
 * The quote is stored with the address on the wallet service (its `meta`), so any seed can settle
 * any invoice, and a restart loses nothing.
 */

import { randomUUID } from "node:crypto";
import {
  buildZcashQuote,
  evaluateZcashInvoice,
  zcashCreditFee,
  zcashQuoteSchema,
  zcashUri,
  ZCASH_INVOICE_ID_RE,
  type ZcashCredit,
  type ZcashInvoiceStatus,
  type ZcashPaymentsConfig,
  type ZcashPurpose,
  type ZcashQuote,
} from "./zcash-payments.js";
import type { ZcashPrices } from "./zcash-prices.js";
import type { ZcashWallet } from "./zcash-wallet-client.js";

/** A settled Zcash payment intent as stored (payment_intents, wallet_type 'zcash'). */
export interface ZcashIntentRow {
  intentId: string;
  accountId: string;
  amountSats: number;
  netSats: number;
  quotedCredits: number;
  /** Note keys (txid:index) it covers, comma-separated. */
  txRef: string;
}

export interface ZcashCreditWrite {
  intentId: string;
  kind: "plan" | "topup";
  amountSats: number;
  feeBps: number;
  feeSats: number;
  netSats: number;
  txRef: string;
}

export interface ZcashIntentStore {
  /** Intents written for this invoice (ids start with `zcash:<invoiceId>:`). */
  listZcashIntents(invoiceId: string): Promise<ZcashIntentRow[]>;
  /**
   * In one transaction: each intent (settled) unless its id exists, and for a new top-up its credit
   * row (and the purchase fee to the fee pool). Returns the ids written now.
   */
  recordZcashCredits(input: { accountId: string; credits: ZcashCreditWrite[]; nowMs: number }): Promise<string[]>;
}

export interface ZcashSeedDeps {
  wallet: ZcashWallet;
  prices: () => Promise<ZcashPrices | null>;
  store: ZcashIntentStore;
  config: ZcashPaymentsConfig;
  /** COORDINATOR_FEE_BPS: the purchase fee on bought cSats (0 by default). */
  feeBps: number;
  /** Largest top-up and plan payment, USD. */
  maxTopupUsd: number;
  maxPlanUsd: number;
  now?: () => number;
  newId?: () => string;
  log?: { info: (o: object, msg: string) => void; warn: (o: object, msg: string) => void };
}

export type ZcashInvoiceResult =
  | { ok: true; invoiceId: string; address: string; uri: string; quote: ZcashQuote; confirmations: number }
  | { ok: false; status: number; error: string };

export interface ZcashSettleView {
  invoiceId: string;
  purpose: ZcashPurpose;
  status: ZcashInvoiceStatus;
  address: string;
  quote: ZcashQuote;
  receivedZat: number;
  confirmations: number | null;
  required: number;
  /** The plan's payment, once written: the portal starts the plan with these sats. */
  plan: { intentId: string; sats: number } | null;
  /** Bought cSats credited from this invoice (after the purchase fee). */
  boughtCSats: number;
  topups: Array<{ intentId: string; cSats: number }>;
}

export class ZcashSeedService {
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly d: ZcashSeedDeps) {
    this.now = d.now ?? Date.now;
    this.newId = d.newId ?? randomUUID;
  }

  async createInvoice(accountId: string, purpose: ZcashPurpose, usd: number): Promise<ZcashInvoiceResult> {
    const max = purpose === "plan" ? this.d.maxPlanUsd : this.d.maxTopupUsd;
    if (!(usd >= 1) || usd > max) return { ok: false, status: 400, error: "invalid_amount" };
    const prices = await this.d.prices().catch(() => null);
    if (!prices) return { ok: false, status: 503, error: "price_unavailable" };
    const invoiceId = this.newId();
    if (!ZCASH_INVOICE_ID_RE.test(invoiceId)) throw new Error("zcash_bad_invoice_id");
    const quote = buildZcashQuote({ invoiceId, accountId, purpose, usd, usdPerZec: prices.usdPerZec, btcUsd: prices.btcUsd, nowMs: this.now(), ttlMs: this.d.config.quoteTtlMs });
    let address: string;
    try {
      address = (await this.d.wallet.newAddress(invoiceId, { accountId, quote, sources: { zec: prices.zecSources, btc: prices.btcSources } })).address;
    } catch (err) {
      this.d.log?.warn({ err: (err as Error).message }, "zcash_address_failed");
      return { ok: false, status: 502, error: "zcash_wallet_unavailable" };
    }
    this.d.log?.info({ accountId, invoiceId, purpose, usd: quote.usd, zat: quote.zat, sats: quote.sats }, "zcash_invoice_created");
    return { ok: true, invoiceId, address, uri: zcashUri(address, quote.zat), quote, confirmations: this.d.config.confirmations };
  }

  /** Credit what the invoice's address received (idempotent) and report where it stands; null: unknown to this account. */
  async settle(accountId: string, invoiceId: string): Promise<ZcashSettleView | null> {
    if (!ZCASH_INVOICE_ID_RE.test(invoiceId)) return null;
    const view = await this.d.wallet.address(invoiceId);
    if (!view) return null;
    const parsed = zcashQuoteSchema.safeParse((view.meta as { quote?: unknown }).quote);
    if (!parsed.success || parsed.data.accountId !== accountId || parsed.data.invoiceId !== invoiceId) return null;
    const quote = parsed.data;
    const nowMs = this.now();
    const done = async () => {
      const rows = (await this.d.store.listZcashIntents(invoiceId)).filter((r) => r.accountId === accountId);
      return { rows, intentIds: new Set(rows.map((r) => r.intentId)), covered: new Set(rows.flatMap((r) => r.txRef.split(",").filter(Boolean))) };
    };
    let prior = await done();
    let ev = evaluateZcashInvoice(quote, view.notes, { nowMs, config: this.d.config, done: prior });
    if (ev.needsCurrentPrice) {
      const p = await this.d.prices().catch(() => null);
      if (p) ev = evaluateZcashInvoice(quote, view.notes, { nowMs, config: this.d.config, done: prior, currentUsdPerZec: p.usdPerZec });
    }
    if (ev.credits.length) {
      const written = await this.d.store.recordZcashCredits({ accountId, credits: ev.credits.map((c) => this.toWrite(c)), nowMs });
      if (written.length) this.d.log?.info({ accountId, invoiceId, written, receivedZat: ev.receivedZat }, "zcash_payment_credited");
      prior = await done();
      // Re-read: another seed may have written first; the status follows what is stored.
      ev = { ...evaluateZcashInvoice(quote, view.notes, { nowMs, config: this.d.config, done: prior }), credits: [] };
    }
    const planRow = prior.rows.find((r) => r.intentId.endsWith(":plan"));
    const topups = prior.rows.filter((r) => !r.intentId.endsWith(":plan")).map((r) => ({ intentId: r.intentId, cSats: r.quotedCredits }));
    return {
      invoiceId,
      purpose: quote.purpose,
      status: ev.status,
      address: view.address,
      quote,
      receivedZat: ev.receivedZat,
      confirmations: ev.confirmations,
      required: ev.required,
      plan: planRow ? { intentId: planRow.intentId, sats: planRow.netSats } : null,
      boughtCSats: Math.round(topups.reduce((s, t) => s + t.cSats, 0) * 1e6) / 1e6,
      topups,
    };
  }

  private toWrite(c: ZcashCredit): ZcashCreditWrite {
    const fee = zcashCreditFee(c, this.d.feeBps);
    return { intentId: c.intentId, kind: c.kind, amountSats: c.sats, feeBps: fee.feeBps, feeSats: fee.feeSats, netSats: fee.netSats, txRef: c.notes.join(",") };
  }
}

/** In-memory intent store (tests, development): the same idempotency as the Postgres one. */
export class MemoryZcashIntentStore implements ZcashIntentStore {
  readonly intents = new Map<string, ZcashIntentRow & { kind: "plan" | "topup"; feeSats: number }>();
  readonly credits: Array<{ accountId: string; txId: string; cSats: number }> = [];

  async listZcashIntents(invoiceId: string): Promise<ZcashIntentRow[]> {
    return [...this.intents.values()].filter((r) => r.intentId.startsWith(`zcash:${invoiceId}:`)).map((r) => ({ ...r }));
  }

  async recordZcashCredits(input: { accountId: string; credits: ZcashCreditWrite[]; nowMs: number }): Promise<string[]> {
    const written: string[] = [];
    for (const c of input.credits) {
      if (this.intents.has(c.intentId)) continue;
      const quotedCredits = c.kind === "plan" ? 0 : c.netSats;
      this.intents.set(c.intentId, { intentId: c.intentId, accountId: input.accountId, amountSats: c.amountSats, netSats: c.netSats, quotedCredits, txRef: c.txRef, kind: c.kind, feeSats: c.feeSats });
      if (quotedCredits > 0) this.credits.push({ accountId: input.accountId, txId: `zcash_credit:${c.intentId}`, cSats: quotedCredits });
      written.push(c.intentId);
    }
    return written;
  }
}
