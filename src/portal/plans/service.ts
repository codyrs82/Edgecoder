// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Plans on the portal (docs/plans-design.md, step 2): each account's plan lives in a keyed row
 * (portal_onboarding, `plan:<userId>`, compare-and-set, no schema change). Money goes through the
 * seeds (src/swarm/coordinator/routes/plans.ts): a plan invoice, the monthly allowance grants it
 * funds, and auto-renew from bought cSats. Every ledger call has a fixed key (the invoice, the
 * renewal, the month), so retries, restarts and several portal machines never charge or grant
 * twice. The tick (every PLAN_TICK_MS on each portal machine) settles paid invoices, grants the
 * months that are due, renews, reminds, and ends terms after their grace days.
 */

import type { KeyedRows } from "../cloud-failover/service.js";
import type { ZcashInvoiceRecord, ZcashPayments } from "../zcash/service.js";
import {
  applyPurchase,
  dueGrants,
  effectiveTier,
  emptyPlanState,
  monthAllowance,
  monthlyAllowance,
  newTerm,
  parsePlanState,
  perksOf,
  planNotice,
  termAllowances,
  termPriceUsd,
  tierSpec,
  upgradeQuote,
  usdToSats,
  PLAN_TIERS,
  type PlanCatalog,
  type PlanConsent,
  type PlanCycle,
  type PlanPerks,
  type PlanPurchase,
  type PlanState,
  type PlanTier,
} from "./logic.js";

export const PLAN_KEY_PREFIX = "plan:";
export const PLAN_TICK_MS = 5 * 60_000;
/** A plan invoice is watched this long (late payments are still credited by the seeds' recovery). */
const PURCHASE_WATCH_MS = 7 * 24 * 60 * 60_000;
/** Auto-renew tries again this often while the bought balance is short (until the grace days end). */
const RENEW_RETRY_MS = 60 * 60_000;

type Json = Record<string, unknown>;
/** A seed call as the portal, for the account (routes/compute.ts portalCoordinatorTransport). */
export type PlanTransport = (accountId: string, method: "GET" | "POST", path: string, body?: Json) => Promise<{ status: number; json: unknown }>;

export interface PlanServiceDeps {
  enabled: boolean;
  catalog: PlanCatalog;
  rows: KeyedRows;
  coord: PlanTransport;
  /** BTC price in USD now (the rate oracle the wallet shows), null when unknown or stale. */
  btcUsd: () => Promise<number | null>;
  /** Zcash plan payments (ZCASH_PAYMENTS_ENABLED; src/portal/zcash/service.ts), null when off. */
  zcash?: ZcashPayments | null;
  /** The renewal reminder by email (null: no mailer configured). */
  remind?: ((userId: string, message: { subject: string; line: string }) => Promise<void>) | null;
  now?: () => number;
  log?: { info: (o: object, msg: string) => void; warn: (o: object, msg: string) => void };
}

export const accountIdFor = (userId: string) => `acct-${userId}`;

export type PlanRail = "lightning" | "zcash";

export type BuyResult =
  | { ok: true; kind: "invoice"; purchase: PlanPurchase }
  | { ok: true; kind: "zcash"; invoice: ZcashInvoiceRecord }
  | { ok: true; kind: "scheduled"; change: { tier: PlanTier; cycle: PlanCycle } }
  | { ok: false; status: number; error: string; message: string };

export class PlanService {
  private readonly now: () => number;

  constructor(private readonly d: PlanServiceDeps) {
    this.now = d.now ?? Date.now;
  }

  get enabled(): boolean {
    return this.d.enabled;
  }

  get catalog(): PlanCatalog {
    return this.d.catalog;
  }

  async state(userId: string): Promise<{ state: PlanState; version: number | null }> {
    const row = await this.d.rows.getKeyedRow(PLAN_KEY_PREFIX + userId);
    return { state: row ? parsePlanState(row.state) : emptyPlanState(), version: row ? row.version : null };
  }

  /** Compare-and-set on the account's row; `fn` returns null to leave it. */
  private async mutate(userId: string, fn: (s: PlanState) => PlanState | null): Promise<PlanState | null> {
    for (let i = 0; i < 5; i++) {
      const { state, version } = await this.state(userId);
      const next = fn(state);
      if (!next) return null;
      if ((await this.d.rows.compareAndSetKeyedRow(PLAN_KEY_PREFIX + userId, version, next, this.now())) !== null) return next;
    }
    return null;
  }

  /** The account's perks now; null when plans are off (the services' own settings apply). */
  async perks(userId: string): Promise<PlanPerks | null> {
    if (!this.d.enabled) return null;
    const { state } = await this.state(userId);
    return perksOf(this.d.catalog, effectiveTier(this.d.catalog, state, this.now()).tier);
  }

  /** Everything the Plans page shows. */
  async view(userId: string): Promise<Json> {
    const nowMs = this.now();
    const { state } = await this.state(userId);
    const { tier, inGrace } = effectiveTier(this.d.catalog, state, nowMs);
    const btcUsd = this.d.enabled ? await this.d.btcUsd().catch(() => null) : null;
    const summary = this.d.enabled ? await this.d.coord(accountIdFor(userId), "POST", "/account/summary", {}).catch(() => null) : null;
    const acct = summary?.status === 200 ? (summary.json as Json) : null;
    const term = state.term;
    const quote = (t: PlanTier, cycle: PlanCycle) => {
      const usd = termPriceUsd(this.d.catalog, t, cycle);
      return { usd, sats: btcUsd && usd > 0 ? usdToSats(usd, btcUsd) : null };
    };
    return {
      enabled: this.d.enabled,
      btcUsd,
      tiers: this.d.catalog.tiers.map((t) => ({
        ...t,
        monthly: quote(t.id, "monthly"),
        annual: quote(t.id, "annual"),
        allowanceCSats: btcUsd && t.priceUsdMonthly > 0 ? monthlyAllowance(this.d.catalog, t.id, btcUsd) : 0,
      })),
      annualPriceMonths: this.d.catalog.annualPriceMonths,
      current: {
        tier,
        label: tierSpec(this.d.catalog, tier).label,
        cycle: term && tier !== "free" ? term.cycle : null,
        termEndMs: term && tier !== "free" ? term.endMs : null,
        inGrace,
        graceEndsMs: inGrace && term ? term.endMs + this.d.catalog.graceDays * 86_400_000 : null,
        next: state.next ? { tier: state.next.tier, cycle: state.next.cycle, startMs: state.next.startMs, endMs: state.next.endMs } : null,
        autoRenew: state.autoRenew,
        pendingChange: state.pendingChange,
        perks: perksOf(this.d.catalog, tier),
      },
      allowance: acct ? { planCSats: acct.planCSats ?? null, boughtCSats: acct.boughtCSats ?? null, nextPlanExpiry: acct.nextPlanExpiry ?? null, ...(tier !== "free" ? monthAllowance(term, nowMs) : null) } : null,
      notice: planNotice(this.d.catalog, state, nowMs),
      pending: state.purchases.filter((p) => nowMs < p.expiresAtMs).map((p) => ({ intentId: p.intentId, kind: p.kind, tier: p.tier, cycle: p.cycle, usd: p.usd, sats: p.sats, invoice: p.invoice, expiresAtMs: p.expiresAtMs })),
    };
  }

  /**
   * Buy (or renew, or upgrade to) a tier: a Lightning invoice for its USD price in sats at today's
   * BTC price, locked for the invoice's life. A lower tier, a change of cycle or Free while a term
   * runs is scheduled for the next renewal instead (no invoice). Every invoice needs the checkout
   * consent (Terms section 4A: start now, the 14-day withdrawal right lost once it starts); it is
   * kept on the purchase and then on the payment it funds.
   */
  async buy(userId: string, tier: PlanTier, cycle: PlanCycle, consent?: PlanConsent | null, rail: PlanRail = "lightning"): Promise<BuyResult> {
    if (!this.d.enabled) return { ok: false, status: 404, error: "plans_off", message: "Plans aren't available yet." };
    if (rail === "zcash" && !this.d.zcash?.enabled) return { ok: false, status: 404, error: "zcash_disabled", message: "Zcash payments aren't available yet." };
    const nowMs = this.now();
    const { state } = await this.state(userId);
    const cat = this.d.catalog;
    const { tier: current } = effectiveTier(cat, state, nowMs);
    const term = current !== "free" ? state.term : null;
    const rank = (t: PlanTier) => PLAN_TIERS.indexOf(t);
    // While a term runs, a lower tier, Free or another cycle waits for the renewal (in the grace days: bought now).
    if (term && nowMs < term.endMs && (tier === "free" || rank(tier) < rank(term.tier) || cycle !== term.cycle)) {
      const change = { tier, cycle };
      await this.mutate(userId, (s) => ({ ...s, pendingChange: change }));
      return { ok: true, kind: "scheduled", change };
    }
    if (tier === "free") return { ok: false, status: 400, error: "already_free", message: "You're on Free." };
    if (state.next) return { ok: false, status: 409, error: "already_renewed", message: "Your next term is already paid." };
    if (!consent) return { ok: false, status: 400, error: "consent_required", message: "Tick the box to start your plan now." };
    const btcUsd = await this.d.btcUsd().catch(() => null);
    if (!btcUsd) return { ok: false, status: 503, error: "price_unavailable", message: "The BTC price isn't available right now; try again soon." };
    const draft = this.draft(term, tier, cycle, btcUsd, nowMs);
    if ("error" in draft) return { ok: false, ...draft };
    if (rail === "zcash") {
      // Priced in ZEC by the seed; the allowance follows the quote's BTC price (the USD price is the same).
      const z = await this.d.zcash!.createInvoice(userId, "plan", draft.usd, (q) => {
        const at = this.draft(term, tier, cycle, q.btcUsd, nowMs);
        const base = "error" in at ? draft : at;
        return { ...base, sats: q.sats, btcUsd: q.btcUsd, intentId: `zcash:${q.invoiceId}:plan`, invoice: q.address, createdAtMs: q.createdAtMs, expiresAtMs: q.expiresAtMs, consent };
      });
      if (!z.ok) return z;
      this.d.log?.info({ userId, invoiceId: z.invoice.invoiceId, kind: draft.kind, tier, cycle, usd: draft.usd }, "plan_zcash_invoice_created");
      return { ok: true, kind: "zcash", invoice: z.invoice };
    }
    const purchase = draft;
    const r = await this.d.coord(accountIdFor(userId), "POST", "/account/plan/invoice", { amountSats: purchase.sats }).catch(() => ({ status: 502, json: { error: "coordinator_unreachable" } }));
    const j = (r.json ?? {}) as Json;
    if (r.status !== 200 || typeof j.intentId !== "string" || typeof j.invoice !== "string") {
      return { ok: false, status: r.status === 429 ? 429 : 502, error: String(j.error ?? "invoice_failed"), message: r.status === 429 ? "Too many open invoices; pay or wait for one to expire." : "Couldn't create the invoice; try again." };
    }
    const full: PlanPurchase = { ...purchase, intentId: j.intentId, invoice: j.invoice, createdAtMs: nowMs, expiresAtMs: nowMs + Number(j.expiresInSeconds ?? 900) * 1000, consent };
    await this.mutate(userId, (s) => ({ ...s, purchases: [...s.purchases.filter((p) => nowMs - p.createdAtMs < PURCHASE_WATCH_MS), full].slice(-20) }));
    this.d.log?.info({ userId, intentId: full.intentId, kind: full.kind, tier, cycle, sats: full.sats }, "plan_invoice_created");
    return { ok: true, kind: "invoice", purchase: full };
  }

  /** What a plan costs now (a new term, a renewal or an upgrade), or why it can't be bought. */
  private draft(term: PlanState["term"], tier: PlanTier, cycle: PlanCycle, btcUsd: number, nowMs: number): Omit<PlanPurchase, "intentId" | "invoice" | "createdAtMs" | "expiresAtMs"> | { status: number; error: string; message: string } {
    const cat = this.d.catalog;
    const rank = (t: PlanTier) => PLAN_TIERS.indexOf(t);
    if (term && rank(tier) > rank(term.tier) && nowMs < term.endMs) {
      const q = upgradeQuote(cat, term, tier, btcUsd, nowMs);
      if (!q || q.sats < 100) return { status: 409, error: "nothing_to_pay", message: "Too little time is left in this term to upgrade; renew instead." };
      return { kind: "upgrade", tier, cycle, fromTier: term.tier, usd: q.usd, sats: q.sats, btcUsd, allowances: q.allowances, firstMonth: q.firstMonth };
    }
    if (term && tier === term.tier) {
      if (nowMs < term.endMs - cat.reminderDays * 86_400_000) return { status: 409, error: "already_on_plan", message: `You can renew from ${new Date(term.endMs - cat.reminderDays * 86_400_000).toISOString().slice(0, 10)}.` };
      const usd = termPriceUsd(cat, tier, cycle);
      return { kind: "renew", tier, cycle, usd, sats: usdToSats(usd, btcUsd), btcUsd, allowances: termAllowances(cat, tier, cycle, btcUsd), firstMonth: 0 };
    }
    const usd = termPriceUsd(cat, tier, cycle);
    return { kind: term ? "renew" : "new", tier, cycle, usd, sats: usdToSats(usd, btcUsd), btcUsd, allowances: termAllowances(cat, tier, cycle, btcUsd), firstMonth: 0 };
  }

  /**
   * A Zcash plan payment the seed wrote (src/portal/zcash/service.ts): start the plan as for a paid
   * Lightning invoice, funded by `purchase.intentId` with `purchase.sats`, then grant what is due.
   * Idempotent: a payment already funding the term (or the queued one) is not applied again.
   */
  async applyZcashPayment(userId: string, purchase: PlanPurchase): Promise<boolean> {
    if (!this.d.enabled) return false;
    const funded = (s: PlanState) => [s.term, s.next].some((t) => t?.fundings.some((f) => f.id === purchase.intentId));
    const applied = await this.mutate(userId, (s) => (funded(s) ? null : applyPurchase(this.d.catalog, s, purchase, this.now())));
    if (applied) this.d.log?.info({ userId, intentId: purchase.intentId, kind: purchase.kind, tier: purchase.tier, cycle: purchase.cycle }, "plan_purchase_applied");
    const ok = applied !== null || funded((await this.state(userId)).state);
    if (ok) await this.grantDue(userId);
    return ok;
  }

  /** A plan invoice's state; once paid, the plan is applied (and its first month granted). */
  async purchaseStatus(userId: string, intentId: string): Promise<{ status: string } | null> {
    const { state } = await this.state(userId);
    const p = state.purchases.find((x) => x.intentId === intentId);
    if (!p) return null;
    const status = await this.checkPurchase(userId, p);
    if (status === "settled") await this.grantDue(userId);
    return { status };
  }

  /** Ask the seed (it checks with the Lightning node); apply the plan once the invoice is paid. */
  private async checkPurchase(userId: string, p: PlanPurchase): Promise<string> {
    const r = await this.d.coord(accountIdFor(userId), "POST", "/account/intent", { intentId: p.intentId }).catch(() => null);
    const status = r?.status === 200 ? String((r.json as Json).status ?? "unknown") : "unknown";
    if (status === "settled") {
      const applied = await this.mutate(userId, (s) => (s.purchases.some((x) => x.intentId === p.intentId) ? applyPurchase(this.d.catalog, s, p, this.now()) : null));
      if (applied) this.d.log?.info({ userId, intentId: p.intentId, kind: p.kind, tier: p.tier, cycle: p.cycle }, "plan_purchase_applied");
    }
    return status;
  }

  /** Auto-renew on or off; a scheduled change (or none); cancel = no renewal and no change. */
  async settings(userId: string, input: { autoRenew?: boolean; change?: { tier: PlanTier; cycle: PlanCycle } | null; cancel?: boolean }): Promise<PlanState | null> {
    return this.mutate(userId, (s) => ({
      ...s,
      ...(input.autoRenew !== undefined ? { autoRenew: input.autoRenew } : {}),
      ...(input.change !== undefined ? { pendingChange: input.change } : {}),
      ...(input.cancel ? { autoRenew: false, pendingChange: null } : {}),
    })).then(async (r) => r ?? (await this.state(userId)).state);
  }

  /** Grant the months that are due (current and queued terms), each once. */
  async grantDue(userId: string): Promise<number> {
    const nowMs = this.now();
    const { state } = await this.state(userId);
    let granted = 0;
    for (const term of [state.term, state.next]) {
      if (!term) continue;
      const due = dueGrants(term, nowMs);
      const byFunding = new Map<string, typeof due>();
      for (const g of due) byFunding.set(g.funding.id, [...(byFunding.get(g.funding.id) ?? []), g]);
      for (const [fundingId, list] of byFunding) {
        const f = list[0].funding;
        const r = await this.d
          .coord(accountIdFor(userId), "POST", "/account/plan/grant", {
            funding: { kind: f.kind, id: fundingId },
            grants: list.map((g) => ({ m: g.grant.m, paidCredits: g.grant.paid, bonusCredits: g.grant.bonus, expiresAtMs: g.expiresAtMs })),
          })
          .catch(() => null);
        const j = (r?.json ?? {}) as Json;
        if (r?.status !== 200) {
          this.d.log?.warn({ userId, fundingId, status: r?.status ?? 0, error: j.error ?? null }, "plan_grant_failed");
          continue;
        }
        const done = [...((j.granted as number[]) ?? []), ...((j.duplicate as number[]) ?? [])];
        granted += ((j.granted as number[]) ?? []).length;
        await this.mutate(userId, (s) => {
          const mark = (t: PlanState["term"]) =>
            t ? { ...t, fundings: t.fundings.map((x) => (x.id === fundingId ? { ...x, granted: [...new Set([...x.granted, ...done])] } : x)) } : t;
          return { ...s, term: mark(s.term), next: mark(s.next) };
        });
      }
    }
    return granted;
  }

  /** One account's housekeeping (the tick): purchases, terms, grants, renewal, reminder, grace. */
  async process(userId: string): Promise<void> {
    if (!this.d.enabled) return;
    const cat = this.d.catalog;
    let { state } = await this.state(userId);
    // Plan invoices: applied when paid; given up on a week after they were made.
    for (const p of state.purchases) {
      const nowMs = this.now();
      if (nowMs - p.createdAtMs > PURCHASE_WATCH_MS) continue;
      // Past its expiry an invoice is asked about hourly (a late payment is still applied).
      if (nowMs > p.expiresAtMs + 10 * 60_000 && Math.floor(nowMs / PLAN_TICK_MS) % 12 !== 0) continue;
      await this.checkPurchase(userId, p);
    }
    await this.mutate(userId, (s) => {
      const nowMs = this.now();
      let next: PlanState = { ...s, purchases: s.purchases.filter((p) => nowMs - p.createdAtMs <= PURCHASE_WATCH_MS) };
      // A queued term starts.
      if (next.next && nowMs >= next.next.startMs) next = { ...next, term: next.next, next: null, renewFailedAtMs: null };
      // Grace over, not renewed: Free.
      if (next.term && !next.next && nowMs >= next.term.endMs + cat.graceDays * 86_400_000) next = { ...next, term: null, pendingChange: null, renewFailedAtMs: null };
      return JSON.stringify(next) === JSON.stringify(s) ? null : next;
    });
    state = (await this.state(userId)).state;
    await this.renew(userId, state);
    await this.grantDue(userId);
    await this.remind(userId);
  }

  /** Auto-renew at the end of the term, from bought cSats, at today's price (the scheduled change, if any). */
  private async renew(userId: string, state: PlanState): Promise<void> {
    const nowMs = this.now();
    const cat = this.d.catalog;
    const term = state.term;
    if (!term || state.next || !state.autoRenew || nowMs < term.endMs || nowMs >= term.endMs + cat.graceDays * 86_400_000) return;
    if (state.renewFailedAtMs !== null && nowMs - state.renewFailedAtMs < RENEW_RETRY_MS) return;
    const target = state.pendingChange ?? { tier: term.tier, cycle: term.cycle };
    if (target.tier === "free") return;
    const btcUsd = await this.d.btcUsd().catch(() => null);
    if (!btcUsd) return;
    const key = `renew-${term.endMs}`;
    const sats = usdToSats(termPriceUsd(cat, target.tier, target.cycle), btcUsd);
    const r = await this.d.coord(accountIdFor(userId), "POST", "/account/plan/renew", { key, amountCSats: sats }).catch(() => null);
    const j = (r?.json ?? {}) as Json;
    if (r?.status !== 200) return;
    if (j.status === "insufficient") {
      await this.mutate(userId, (s) => ({ ...s, renewFailedAtMs: nowMs }));
      this.d.log?.info({ userId, needSats: sats, boughtCSats: j.boughtCSats }, "plan_auto_renew_short");
      return;
    }
    const paid = Number(j.paidCSats ?? sats);
    await this.mutate(userId, (s) => {
      if (!s.term || s.term.endMs !== term.endMs || s.next) return null;
      const t = newTerm(cat, { tier: target.tier, cycle: target.cycle, startMs: term.endMs, funding: { id: key, kind: "balance", paidSats: paid }, allowances: termAllowances(cat, target.tier, target.cycle, btcUsd) });
      return { ...s, term: t, pendingChange: null, renewFailedAtMs: null };
    });
    this.d.log?.info({ userId, tier: target.tier, cycle: target.cycle, paidCSats: paid }, "plan_auto_renewed");
  }

  /** The renewal reminder, once per term, `reminderDays` before it ends. */
  private async remind(userId: string): Promise<void> {
    const nowMs = this.now();
    const cat = this.d.catalog;
    const { state } = await this.state(userId);
    const t = state.term;
    if (!t || state.next || state.remindedForEndMs === t.endMs || nowMs >= t.endMs || nowMs < t.endMs - cat.reminderDays * 86_400_000) return;
    // Marked first: two portal machines never both send it.
    const marked = await this.mutate(userId, (s) => (s.term?.endMs === t.endMs && s.remindedForEndMs !== t.endMs ? { ...s, remindedForEndMs: t.endMs } : null));
    if (!marked) return;
    const line = planNotice(cat, marked, nowMs) ?? "";
    await this.d.remind?.(userId, { subject: `Your EdgeCoder ${tierSpec(cat, t.tier).label} plan`, line }).catch((err) => this.d.log?.warn({ userId, err: (err as Error).message }, "plan_reminder_failed"));
  }

  /** Every account with a plan row (each portal machine; compare-and-set and fixed keys keep it exact). */
  async tick(limit = 5000): Promise<void> {
    if (!this.d.enabled) return;
    for (const r of await this.d.rows.listKeyedRows(PLAN_KEY_PREFIX, limit)) {
      const userId = r.key.slice(PLAN_KEY_PREFIX.length);
      if (!userId) continue;
      await this.process(userId).catch((err) => this.d.log?.warn({ userId, err: (err as Error).message }, "plan_tick_failed"));
    }
  }

  start(): void {
    if (!this.d.enabled) return;
    setInterval(() => void this.tick(), PLAN_TICK_MS).unref?.();
  }
}
