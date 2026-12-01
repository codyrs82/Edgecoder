// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Zcash plans and top-ups on the portal (ZCASH_PAYMENTS_ENABLED; docs/plans-design.md "Built: step
 * 4"). Each account's Zcash invoices live in a keyed row (`zcash:<userId>` in portal_onboarding,
 * compare-and-set; no schema change). Money goes through the seeds
 * (src/swarm/coordinator/routes/zcash.ts): the seed quotes and gets the address, and later works out
 * what the address received and writes it with fixed ids. This service only asks and remembers:
 *
 * - createInvoice: a top-up of a USD amount, or a plan payment (the plan purchase is kept with the
 *   invoice, priced at the quote's BTC price).
 * - the watcher (every ZCASH_TICK_MS on each portal machine): asks the seed to settle each open
 *   invoice; once the seed reports the plan's payment, the plan is started through the plan service
 *   (its grants keyed by the payment intent, as for Lightning). Invoices are watched for 7 days, so a
 *   late payment is still credited (as bought cSats).
 */

import type { KeyedRows } from "../cloud-failover/service.js";
import type { PlanPurchase } from "../plans/logic.js";
import { accountIdFor, type PlanTransport } from "../plans/service.js";

export const ZCASH_KEY_PREFIX = "zcash:";
export const ZCASH_TICK_MS = 60_000;
const WATCH_MS = 7 * 24 * 60 * 60_000;
/** Open (unpaid, unexpired) Zcash invoices one account may hold. */
export const MAX_OPEN_ZCASH_INVOICES = 5;

export type ZcashPurpose = "plan" | "topup";
export type ZcashStatus = "waiting" | "partial" | "confirming" | "settled" | "underpaid" | "late" | "expired";
const FINAL: ReadonlySet<ZcashStatus> = new Set(["settled", "underpaid", "late", "expired"]);

export interface ZcashInvoiceRecord {
  invoiceId: string;
  purpose: ZcashPurpose;
  address: string;
  uri: string;
  zat: number;
  usd: number;
  /** The USD price in sats at the quote's BTC price. */
  sats: number;
  usdPerZec: number;
  btcUsd: number;
  createdAtMs: number;
  expiresAtMs: number;
  required: number;
  status: ZcashStatus;
  receivedZat: number;
  confirmations: number | null;
  /** The plan bought with this invoice (priced at the quote); started once the seed reports its payment. */
  plan: PlanPurchase | null;
  planApplied: boolean;
  boughtCSats: number;
  lastCheckMs: number;
}

interface ZcashRow {
  v: 1;
  invoices: ZcashInvoiceRecord[];
}

type Json = Record<string, unknown>;

export interface ZcashPaymentsDeps {
  enabled: boolean;
  rows: KeyedRows;
  coord: PlanTransport;
  /** Start the plan a Zcash payment paid for (idempotent on the purchase's intent id); true once it is on the account. */
  onPlanPaid?: (userId: string, purchase: PlanPurchase) => Promise<boolean>;
  now?: () => number;
  log?: { info: (o: object, msg: string) => void; warn: (o: object, msg: string) => void };
}

export type ZcashCreateResult = { ok: true; invoice: ZcashInvoiceRecord } | { ok: false; status: number; error: string; message: string };

const MESSAGES: Record<string, string> = {
  zcash_disabled: "Zcash payments aren't available yet.",
  price_unavailable: "The ZEC price isn't available right now; try again soon.",
  zcash_wallet_unavailable: "Couldn't get a Zcash address right now; try again in a minute.",
  invalid_amount: "That amount isn't allowed.",
  too_many_open_invoices: "Too many open Zcash invoices; pay or wait for one to expire.",
};

export class ZcashPayments {
  private readonly now: () => number;

  constructor(private readonly d: ZcashPaymentsDeps) {
    this.now = d.now ?? Date.now;
  }

  get enabled(): boolean {
    return this.d.enabled;
  }

  private async read(userId: string): Promise<{ row: ZcashRow; version: number | null }> {
    const r = await this.d.rows.getKeyedRow(ZCASH_KEY_PREFIX + userId);
    const s = (r?.state ?? {}) as Partial<ZcashRow>;
    return { row: { v: 1, invoices: Array.isArray(s.invoices) ? s.invoices.filter((i) => i && typeof i.invoiceId === "string") : [] }, version: r ? r.version : null };
  }

  private async mutate(userId: string, fn: (row: ZcashRow) => ZcashRow | null): Promise<ZcashRow | null> {
    for (let i = 0; i < 5; i++) {
      const { row, version } = await this.read(userId);
      const next = fn(row);
      if (!next) return null;
      if ((await this.d.rows.compareAndSetKeyedRow(ZCASH_KEY_PREFIX + userId, version, next, this.now())) !== null) return next;
    }
    return null;
  }

  async invoices(userId: string): Promise<ZcashInvoiceRecord[]> {
    return (await this.read(userId)).row.invoices;
  }

  /**
   * A Zcash invoice for `usd`. For a plan, `planFor(btcUsd, sats)` prices the purchase at the quote
   * (the allowance follows the quote's BTC price, as a Lightning plan's follows the oracle's).
   */
  async createInvoice(userId: string, purpose: ZcashPurpose, usd: number, planFor?: (q: { btcUsd: number; sats: number; invoiceId: string; address: string; createdAtMs: number; expiresAtMs: number }) => PlanPurchase): Promise<ZcashCreateResult> {
    const fail = (status: number, error: string): ZcashCreateResult => ({ ok: false, status, error, message: MESSAGES[error] ?? "Couldn't create the Zcash invoice; try again." });
    if (!this.d.enabled) return fail(404, "zcash_disabled");
    const nowMs = this.now();
    const open = (await this.invoices(userId)).filter((i) => !FINAL.has(i.status) && nowMs <= i.expiresAtMs);
    if (open.length >= MAX_OPEN_ZCASH_INVOICES) return fail(429, "too_many_open_invoices");
    const r = await this.d.coord(accountIdFor(userId), "POST", "/account/zcash/invoice", { purpose, usd }).catch(() => ({ status: 502, json: { error: "coordinator_unreachable" } }));
    const j = (r.json ?? {}) as Json;
    const q = (j.quote ?? {}) as Json;
    if (r.status !== 200 || typeof j.invoiceId !== "string" || typeof j.address !== "string" || typeof j.uri !== "string" || !(Number(q.zat) > 0) || !(Number(q.btcUsd) > 0)) {
      return fail(r.status === 404 ? 404 : r.status === 503 || r.status === 400 ? r.status : 502, String(j.error ?? "zcash_invoice_failed"));
    }
    const rec: ZcashInvoiceRecord = {
      invoiceId: j.invoiceId,
      purpose,
      address: j.address,
      uri: j.uri,
      zat: Number(q.zat),
      usd: Number(q.usd),
      sats: Number(q.sats),
      usdPerZec: Number(q.usdPerZec),
      btcUsd: Number(q.btcUsd),
      createdAtMs: Number(q.createdAtMs) || nowMs,
      expiresAtMs: Number(q.expiresAtMs) || nowMs + 30 * 60_000,
      required: Number(j.confirmations) || 10,
      status: "waiting",
      receivedZat: 0,
      confirmations: null,
      plan: null,
      planApplied: false,
      boughtCSats: 0,
      lastCheckMs: nowMs,
    };
    if (purpose === "plan") {
      if (!planFor) return fail(400, "invalid_amount");
      rec.plan = planFor({ btcUsd: rec.btcUsd, sats: rec.sats, invoiceId: rec.invoiceId, address: rec.address, createdAtMs: rec.createdAtMs, expiresAtMs: rec.expiresAtMs });
    }
    await this.mutate(userId, (row) => ({ v: 1, invoices: [...row.invoices.filter((i) => nowMs - i.createdAtMs <= WATCH_MS), rec].slice(-30) }));
    this.d.log?.info({ userId, invoiceId: rec.invoiceId, purpose, usd: rec.usd, zat: rec.zat }, "zcash_invoice_created");
    return { ok: true, invoice: rec };
  }

  /** One invoice, checked with the seed now (the page polls this). */
  async status(userId: string, invoiceId: string): Promise<ZcashInvoiceRecord | null> {
    const rec = (await this.invoices(userId)).find((i) => i.invoiceId === invoiceId);
    if (!rec) return null;
    return (await this.check(userId, rec)) ?? rec;
  }

  /** Ask the seed to settle the invoice; start the plan once its payment is written. */
  private async check(userId: string, rec: ZcashInvoiceRecord): Promise<ZcashInvoiceRecord | null> {
    const r = await this.d.coord(accountIdFor(userId), "POST", "/account/zcash/settle", { invoiceId: rec.invoiceId }).catch(() => null);
    if (r?.status !== 200) {
      if (r) this.d.log?.warn({ userId, invoiceId: rec.invoiceId, status: r.status }, "zcash_settle_failed");
      return null;
    }
    const j = (r.json ?? {}) as Json;
    const plan = (j.plan ?? null) as { intentId?: string; sats?: number } | null;
    let planApplied = rec.planApplied;
    if (rec.plan && plan?.intentId && !planApplied && this.d.onPlanPaid) {
      // The seed's numbers: the plan is funded by what was paid (within the tolerance of the quote).
      const purchase: PlanPurchase = { ...rec.plan, intentId: plan.intentId, sats: Number(plan.sats) || rec.plan.sats };
      planApplied = await this.d.onPlanPaid(userId, purchase).catch((err) => {
        this.d.log?.warn({ userId, invoiceId: rec.invoiceId, err: (err as Error).message }, "zcash_plan_apply_failed");
        return false;
      });
      if (planApplied) this.d.log?.info({ userId, invoiceId: rec.invoiceId, tier: rec.plan.tier, cycle: rec.plan.cycle, sats: purchase.sats }, "zcash_plan_started");
    }
    const status = (typeof j.status === "string" ? j.status : rec.status) as ZcashStatus;
    const update = {
      status,
      receivedZat: Number(j.receivedZat ?? rec.receivedZat) || 0,
      confirmations: typeof j.confirmations === "number" ? j.confirmations : null,
      boughtCSats: Number(j.boughtCSats ?? rec.boughtCSats) || 0,
      planApplied,
      lastCheckMs: this.now(),
    };
    const next = await this.mutate(userId, (row) => ({ v: 1, invoices: row.invoices.map((i) => (i.invoiceId === rec.invoiceId ? { ...i, ...update } : i)) }));
    return next?.invoices.find((i) => i.invoiceId === rec.invoiceId) ?? { ...rec, ...update };
  }

  /** Every account's open invoices (each portal machine; the seed's fixed ids keep it exact). */
  async tick(limit = 5000): Promise<void> {
    if (!this.d.enabled) return;
    const nowMs = this.now();
    for (const r of await this.d.rows.listKeyedRows(ZCASH_KEY_PREFIX, limit)) {
      const userId = r.key.slice(ZCASH_KEY_PREFIX.length);
      if (!userId) continue;
      for (const rec of (await this.read(userId)).row.invoices) {
        if (nowMs - rec.createdAtMs > WATCH_MS) continue;
        const pendingPlan = rec.plan !== null && !rec.planApplied && rec.status === "settled";
        // Open invoices every tick; finished ones hourly (a payment after the quote is still credited).
        if (FINAL.has(rec.status) && !pendingPlan && Math.floor(nowMs / ZCASH_TICK_MS) % 60 !== 0) continue;
        await this.check(userId, rec).catch((err) => this.d.log?.warn({ userId, invoiceId: rec.invoiceId, err: (err as Error).message }, "zcash_tick_failed"));
      }
    }
  }

  start(): void {
    if (!this.d.enabled) return;
    setInterval(() => void this.tick(), ZCASH_TICK_MS).unref?.();
  }
}

/** What the pages see of an invoice. */
export function zcashInvoiceView(i: ZcashInvoiceRecord): Json {
  return {
    invoiceId: i.invoiceId,
    purpose: i.purpose,
    address: i.address,
    uri: i.uri,
    zec: (i.zat / 1e8).toFixed(8).replace(/\.?0+$/, ""),
    zat: i.zat,
    usd: i.usd,
    sats: i.sats,
    usdPerZec: i.usdPerZec,
    expiresAtMs: i.expiresAtMs,
    status: i.status,
    receivedZec: (i.receivedZat / 1e8).toFixed(8).replace(/\.?0+$/, "") || "0",
    confirmations: i.confirmations,
    required: i.required,
    plan: i.plan ? { tier: i.plan.tier, cycle: i.plan.cycle, kind: i.plan.kind, applied: i.planApplied } : null,
    boughtCSats: i.boughtCSats,
  };
}
