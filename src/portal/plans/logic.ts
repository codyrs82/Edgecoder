// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Plans (docs/plans-design.md), the pure parts: the catalog, prices in sats, terms and months, the
 * allowance grants a payment funds, proration, and the plan an account is on at a moment.
 *
 * A plan is a prepaid term (one month, or a year paid as 10 months) of monthly allowances in plan
 * cSats (src/db/plan-ledger.ts: spent first, each lapsing at the end of the month after its own)
 * plus perks. Every payment is a "funding": a paid Lightning invoice or a debit of bought cSats
 * (auto-renew). A funding pays for a list of monthly grants; each grant's `paid` part is backed by
 * the funding's sats and its `bonus` part (5% of the price, by default) is EdgeCoder's.
 */

import { z } from "zod";

export const PLAN_TIERS = ["free", "pro", "max", "ultra"] as const;
export type PlanTier = (typeof PLAN_TIERS)[number];
export const PLAN_CYCLES = ["monthly", "annual"] as const;
export type PlanCycle = (typeof PLAN_CYCLES)[number];
export type PlanPriority = "standard" | "priority" | "top";

export interface TierSpec {
  id: PlanTier;
  label: string;
  /** USD per month; 0 for Free (pay as you go). */
  priceUsdMonthly: number;
  /** Cloud workspace time not charged per minute, per month (docs/cloud-workspaces.md, "Costs"). */
  workspaceHoursPerMonth: number;
  cloudSessionsAtOnce: number;
  /** The account's daily cap on cloud spend (CLOUD_WORKSPACES_ACCOUNT_CSATS_PER_DAY for this tier). */
  dailyCloudCapCSats: number;
  /** Cloud bits the account may have (CLOUD_BOTS_MAX_PER_ACCOUNT for this tier). */
  bits: number;
  /** Queue priority among waiting calls (plans step 3, src/portal/plans/queue-priority.ts). */
  priority: PlanPriority;
}

export interface PlanCatalog {
  tiers: TierSpec[];
  /** An annual plan costs this many monthly prices and grants 12 monthly allowances. */
  annualPriceMonths: number;
  /** Allowance = price in sats at purchase × (1 + bonusBps / 10000). */
  bonusBps: number;
  /** After a term ends unpaid, the plan's perks last this long, then the account is on Free. */
  graceDays: number;
  /** The renewal reminder goes this long before the end. */
  reminderDays: number;
}

/** Owner-approved 2026-11-30 (docs/plans-design.md). PLANS_CATALOG_JSON replaces it. */
export const DEFAULT_PLAN_CATALOG: PlanCatalog = {
  tiers: [
    { id: "free", label: "Free", priceUsdMonthly: 0, workspaceHoursPerMonth: 0, cloudSessionsAtOnce: 1, dailyCloudCapCSats: 500, bits: 20, priority: "standard" },
    { id: "pro", label: "Pro", priceUsdMonthly: 20, workspaceHoursPerMonth: 40, cloudSessionsAtOnce: 2, dailyCloudCapCSats: 2_000, bits: 40, priority: "standard" },
    { id: "max", label: "Max", priceUsdMonthly: 100, workspaceHoursPerMonth: 150, cloudSessionsAtOnce: 4, dailyCloudCapCSats: 10_000, bits: 100, priority: "priority" },
    { id: "ultra", label: "Ultra", priceUsdMonthly: 200, workspaceHoursPerMonth: 400, cloudSessionsAtOnce: 8, dailyCloudCapCSats: 25_000, bits: 200, priority: "top" },
  ],
  annualPriceMonths: 10,
  bonusBps: 500,
  graceDays: 3,
  reminderDays: 3,
};

const tierSchema = z.object({
  id: z.enum(PLAN_TIERS),
  label: z.string().min(1).max(40),
  priceUsdMonthly: z.number().min(0).max(100_000),
  workspaceHoursPerMonth: z.number().min(0).max(10_000),
  cloudSessionsAtOnce: z.number().int().min(1).max(20),
  dailyCloudCapCSats: z.number().int().min(1).max(10_000_000),
  bits: z.number().int().min(1).max(1_000),
  priority: z.enum(["standard", "priority", "top"]),
});
const catalogSchema = z.object({
  tiers: z.array(tierSchema).length(4),
  annualPriceMonths: z.number().min(1).max(12),
  bonusBps: z.number().int().min(0).max(2_000),
  graceDays: z.number().min(0).max(30),
  reminderDays: z.number().min(0).max(30),
});

/** The catalog from PLANS_CATALOG_JSON (every tier once, Free at 0), else the default. */
export function planCatalogFromEnv(env: Record<string, string | undefined> = process.env, warn?: (msg: string) => void): PlanCatalog {
  const raw = env.PLANS_CATALOG_JSON?.trim();
  if (!raw) return DEFAULT_PLAN_CATALOG;
  try {
    const parsed = catalogSchema.parse(JSON.parse(raw));
    const ids = new Set(parsed.tiers.map((t) => t.id));
    if (ids.size !== PLAN_TIERS.length) throw new Error("each tier once");
    if (parsed.tiers.find((t) => t.id === "free")!.priceUsdMonthly !== 0) throw new Error("free costs 0");
    return { ...parsed, tiers: PLAN_TIERS.map((id) => parsed.tiers.find((t) => t.id === id)!) };
  } catch (err) {
    warn?.(`PLANS_CATALOG_JSON ignored (${(err as Error).message.slice(0, 120)}); using the default catalog`);
    return DEFAULT_PLAN_CATALOG;
  }
}

export function tierSpec(catalog: PlanCatalog, tier: PlanTier): TierSpec {
  return catalog.tiers.find((t) => t.id === tier) ?? catalog.tiers[0];
}

export const monthsOf = (cycle: PlanCycle): number => (cycle === "annual" ? 12 : 1);

/** USD for a term of the tier. */
export function termPriceUsd(catalog: PlanCatalog, tier: PlanTier, cycle: PlanCycle): number {
  const m = tierSpec(catalog, tier).priceUsdMonthly;
  return cycle === "annual" ? m * catalog.annualPriceMonths : m;
}

/** Whole sats for a USD amount at a BTC price (USD per BTC). */
export function usdToSats(usd: number, btcUsd: number): number {
  if (!(btcUsd > 0) || !(usd >= 0)) throw new Error("invalid_price");
  return Math.round((usd / btcUsd) * 100_000_000);
}

/** The most plan cSats a funding's sats may buy (allowance / paid): 1.05 a month, 1.26 for a year at 10 months. */
export function maxAllowanceRatio(catalog: PlanCatalog, cycle: PlanCycle): number {
  const bonus = 1 + catalog.bonusBps / 10_000;
  return cycle === "annual" ? (12 * bonus) / catalog.annualPriceMonths : bonus;
}

/** Calendar months in UTC, the day clamped to the month's length (Jan 31 + 1 month = Feb 28/29). */
export function addMonths(ms: number, months: number): number {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const target = new Date(Date.UTC(y, m, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), last));
  return target.getTime();
}

export interface PlanGrant {
  /** Month of the term (0 = the term's first). */
  m: number;
  /** cSats backed by the funding's sats. */
  paid: number;
  /** cSats with no sats behind them (the bonus). */
  bonus: number;
}

export interface PlanFunding {
  /** The paid intent's id (invoice), or the renewal key (balance). */
  id: string;
  kind: "invoice" | "balance";
  /** Sats paid (the invoice's amount, or the bought cSats debited). */
  paidSats: number;
  grants: PlanGrant[];
  /** Months of `grants` already granted on the ledger. */
  granted: number[];
  /** The checkout consent the invoice was made with (kept with the payment it covers). */
  consent?: PlanConsent;
}

/**
 * The checkbox at plan checkout (Terms section 4A): the buyer asked for the plan to start at once
 * and acknowledged losing the 14-day right of withdrawal once it starts. When, and under which
 * Terms version (TERMS_VERSION at the time).
 */
export interface PlanConsent {
  atMs: number;
  termsVersion: string;
}

const parseConsent = (v: unknown): PlanConsent | undefined => {
  const c = v as Partial<PlanConsent> | null | undefined;
  return c && typeof c.atMs === "number" && Number.isFinite(c.atMs) && typeof c.termsVersion === "string" ? { atMs: c.atMs, termsVersion: c.termsVersion.slice(0, 64) } : undefined;
};

export interface PlanTerm {
  tier: PlanTier;
  cycle: PlanCycle;
  startMs: number;
  endMs: number;
  fundings: PlanFunding[];
}

export interface PlanPurchase {
  intentId: string;
  kind: "new" | "renew" | "upgrade";
  tier: PlanTier;
  cycle: PlanCycle;
  /** For an upgrade: the tier it was priced from. */
  fromTier?: PlanTier;
  usd: number;
  sats: number;
  btcUsd: number;
  /** The monthly allowances (cSats), month 0 first; an upgrade's are the prorated differences. */
  allowances: number[];
  /** The first month index the allowances start at (an upgrade: the current month of the term). */
  firstMonth: number;
  invoice: string;
  createdAtMs: number;
  expiresAtMs: number;
  /** The checkout consent (required for every plan invoice: service.ts buy). */
  consent?: PlanConsent;
}

export interface PlanState {
  v: 1;
  term: PlanTerm | null;
  /** A renewal paid before the current term ended: starts at its startMs. */
  next: PlanTerm | null;
  autoRenew: boolean;
  /** Takes effect at the next renewal (a downgrade, or a change of cycle). */
  pendingChange: { tier: PlanTier; cycle: PlanCycle } | null;
  /** Invoices created and not yet settled or given up on (newest last). */
  purchases: PlanPurchase[];
  /** The term end the renewal reminder was sent for. */
  remindedForEndMs: number | null;
  /** The last auto-renew attempt that found too few bought cSats. */
  renewFailedAtMs: number | null;
}

export function emptyPlanState(): PlanState {
  return { v: 1, term: null, next: null, autoRenew: false, pendingChange: null, purchases: [], remindedForEndMs: null, renewFailedAtMs: null };
}

const isTier = (v: unknown): v is PlanTier => typeof v === "string" && (PLAN_TIERS as readonly string[]).includes(v);
const isCycle = (v: unknown): v is PlanCycle => v === "monthly" || v === "annual";
const n = (v: unknown, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);

function parseTerm(raw: unknown): PlanTerm | null {
  const t = raw as Partial<PlanTerm> | null;
  if (!t || !isTier(t.tier) || !isCycle(t.cycle)) return null;
  return {
    tier: t.tier,
    cycle: t.cycle,
    startMs: n(t.startMs),
    endMs: n(t.endMs),
    fundings: (Array.isArray(t.fundings) ? t.fundings : []).map((f) => ({
      id: String(f.id),
      kind: f.kind === "balance" ? "balance" : "invoice",
      paidSats: n(f.paidSats),
      grants: (Array.isArray(f.grants) ? f.grants : []).map((g) => ({ m: n(g.m), paid: n(g.paid), bonus: n(g.bonus) })),
      granted: (Array.isArray(f.granted) ? f.granted : []).map((x) => n(x)),
      ...(parseConsent(f.consent) ? { consent: parseConsent(f.consent) } : {}),
    })),
  };
}

export function parsePlanState(raw: unknown): PlanState {
  const s = (raw ?? {}) as Partial<PlanState>;
  return {
    v: 1,
    term: parseTerm(s.term),
    next: parseTerm(s.next),
    autoRenew: s.autoRenew === true,
    pendingChange: s.pendingChange && isTier(s.pendingChange.tier) && isCycle(s.pendingChange.cycle) ? { tier: s.pendingChange.tier, cycle: s.pendingChange.cycle } : null,
    purchases: (Array.isArray(s.purchases) ? s.purchases : []).filter((p) => p && typeof p.intentId === "string" && isTier(p.tier) && isCycle(p.cycle)) as PlanPurchase[],
    remindedForEndMs: typeof s.remindedForEndMs === "number" ? s.remindedForEndMs : null,
    renewFailedAtMs: typeof s.renewFailedAtMs === "number" ? s.renewFailedAtMs : null,
  };
}

/**
 * Split `paidSats` over monthly `allowances` (cSats): each grant's paid part in proportion, the rest
 * bonus. The allowances are first scaled down to at most paidSats × `maxRatio` (what the ledger
 * accepts for a funding).
 */
export function fundGrants(paidSats: number, allowances: Array<{ m: number; cSats: number }>, maxRatio: number): PlanGrant[] {
  const list = allowances.filter((a) => a.cSats > 0);
  const total = list.reduce((s, a) => s + a.cSats, 0);
  if (!(total > 0) || !(paidSats > 0)) return [];
  const cap = Math.floor(paidSats * maxRatio);
  const scale = total > cap ? cap / total : 1;
  const amounts = list.map((a) => Math.floor(a.cSats * scale));
  const sum = amounts.reduce((s, a) => s + a, 0);
  let paidLeft = Math.min(paidSats, sum);
  return list.map((a, i) => {
    const amount = amounts[i];
    const paid = i === list.length - 1 ? paidLeft : Math.min(paidLeft, Math.floor((amount * Math.min(paidSats, sum)) / sum));
    paidLeft -= paid;
    return { m: a.m, paid, bonus: Math.max(0, amount - paid) };
  });
}

/** A new term starting at `startMs`, funded by one payment, and its monthly grants. */
export function newTerm(catalog: PlanCatalog, input: { tier: PlanTier; cycle: PlanCycle; startMs: number; funding: { id: string; kind: "invoice" | "balance"; paidSats: number; consent?: PlanConsent }; allowances: number[] }): PlanTerm {
  const months = monthsOf(input.cycle);
  const allowances = Array.from({ length: months }, (_, m) => ({ m, cSats: input.allowances[m] ?? input.allowances[input.allowances.length - 1] ?? 0 }));
  return {
    tier: input.tier,
    cycle: input.cycle,
    startMs: input.startMs,
    endMs: addMonths(input.startMs, months),
    fundings: [{ ...input.funding, grants: fundGrants(input.funding.paidSats, allowances, maxAllowanceRatio(catalog, input.cycle)), granted: [] }],
  };
}

/** The monthly allowance (cSats) of a tier at a BTC price: the monthly price in sats plus the bonus. */
export function monthlyAllowance(catalog: PlanCatalog, tier: PlanTier, btcUsd: number): number {
  return Math.floor(usdToSats(tierSpec(catalog, tier).priceUsdMonthly, btcUsd) * (1 + catalog.bonusBps / 10_000));
}

/** Month `m` of a term: [start, end). */
export function monthWindow(term: Pick<PlanTerm, "startMs">, m: number): { startMs: number; endMs: number } {
  return { startMs: addMonths(term.startMs, m), endMs: addMonths(term.startMs, m + 1) };
}

/** The term's month that holds `nowMs` (0-based; clamped to the term). */
export function monthIndex(term: Pick<PlanTerm, "startMs" | "cycle">, nowMs: number): number {
  const months = monthsOf(term.cycle);
  for (let m = months - 1; m >= 0; m--) if (nowMs >= addMonths(term.startMs, m)) return m;
  return 0;
}

/** A plan grant lapses at the end of the month after its own (one rollover). */
export function grantExpiresAtMs(term: Pick<PlanTerm, "startMs">, m: number): number {
  return addMonths(term.startMs, m + 2);
}

export interface UpgradeQuote {
  usd: number;
  sats: number;
  /** Allowances from `firstMonth` on: the current month prorated, the rest whole. */
  allowances: number[];
  firstMonth: number;
}

/**
 * Upgrade mid-term: the price difference for the time left in the term, and the allowance
 * difference for the time left (the current month prorated, later months of an annual term whole).
 */
export function upgradeQuote(catalog: PlanCatalog, term: PlanTerm, toTier: PlanTier, btcUsd: number, nowMs: number): UpgradeQuote | null {
  if (nowMs >= term.endMs || nowMs < term.startMs) return null;
  const fromUsd = termPriceUsd(catalog, term.tier, term.cycle);
  const toUsd = termPriceUsd(catalog, toTier, term.cycle);
  if (!(toUsd > fromUsd)) return null;
  const left = (term.endMs - nowMs) / (term.endMs - term.startMs);
  const usd = Math.round((toUsd - fromUsd) * left * 100) / 100;
  const sats = usdToSats(usd, btcUsd);
  const diffMonthly = monthlyAllowance(catalog, toTier, btcUsd) - monthlyAllowance(catalog, term.tier, btcUsd);
  const c = monthIndex(term, nowMs);
  const w = monthWindow(term, c);
  const monthLeft = Math.max(0, Math.min(1, (w.endMs - nowMs) / (w.endMs - w.startMs)));
  const allowances = [Math.floor(diffMonthly * monthLeft)];
  for (let m = c + 1; m < monthsOf(term.cycle); m++) allowances.push(diffMonthly);
  return { usd, sats, allowances, firstMonth: c };
}

/** The tier an account is on at `nowMs`: its term's (through the grace days after it ends), else Free. */
export function effectiveTier(catalog: PlanCatalog, state: PlanState, nowMs: number): { tier: PlanTier; inGrace: boolean } {
  const graceMs = catalog.graceDays * 86_400_000;
  for (const t of [state.next, state.term]) {
    if (t && nowMs >= t.startMs && nowMs < t.endMs) return { tier: t.tier, inGrace: false };
  }
  const t = state.term;
  if (t && nowMs >= t.endMs && nowMs < t.endMs + graceMs && !(state.next && nowMs >= state.next.startMs)) return { tier: t.tier, inGrace: true };
  return { tier: "free", inGrace: false };
}

export interface PlanPerks {
  tier: PlanTier;
  cloudSessionsAtOnce: number;
  dailyCloudCapCSats: number;
  workspaceMsPerMonth: number;
  bits: number;
  priority: PlanPriority;
}

export function perksOf(catalog: PlanCatalog, tier: PlanTier): PlanPerks {
  const s = tierSpec(catalog, tier);
  return { tier, cloudSessionsAtOnce: s.cloudSessionsAtOnce, dailyCloudCapCSats: s.dailyCloudCapCSats, workspaceMsPerMonth: Math.round(s.workspaceHoursPerMonth * 3_600_000), bits: s.bits, priority: s.priority };
}

/**
 * This month of the term's allowance (cSats granted for it, upgrades included) and when the month
 * ends; null outside a running term. Spends take the oldest plan cSats first, so what is used of
 * this month's allowance is `monthCSats - planCSats` once last month's rollover is gone.
 */
export function monthAllowance(term: PlanTerm | null, nowMs: number): { monthCSats: number; monthEndMs: number } | null {
  if (!term || nowMs < term.startMs || nowMs >= term.endMs) return null;
  let m = 0;
  while (addMonths(term.startMs, m + 1) <= nowMs) m++;
  let monthCSats = 0;
  for (const f of term.fundings) for (const g of f.grants) if (g.m === m && f.granted.includes(m)) monthCSats += g.paid + g.bonus;
  return { monthCSats, monthEndMs: Math.min(addMonths(term.startMs, m + 1), term.endMs) };
}

/** Grants of a term due at `nowMs` and not yet on the ledger: [funding, grant, expiresAtMs]. */
export function dueGrants(term: PlanTerm, nowMs: number): Array<{ funding: PlanFunding; grant: PlanGrant; expiresAtMs: number }> {
  const out: Array<{ funding: PlanFunding; grant: PlanGrant; expiresAtMs: number }> = [];
  if (nowMs < term.startMs) return out;
  for (const f of term.fundings) {
    for (const g of f.grants) {
      if (f.granted.includes(g.m)) continue;
      if (nowMs < addMonths(term.startMs, g.m)) continue;
      const expiresAtMs = grantExpiresAtMs(term, g.m);
      if (expiresAtMs <= nowMs) continue; // lapsed before it was granted (the portal was down for months)
      out.push({ funding: f, grant: g, expiresAtMs });
    }
  }
  return out;
}

/** What to tell the account about its plan right now (one short line), else null. */
export function planNotice(catalog: PlanCatalog, state: PlanState, nowMs: number): string | null {
  const t = state.term;
  if (!t || state.next) return null;
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const label = tierSpec(catalog, t.tier).label;
  if (nowMs >= t.endMs) {
    const graceEnd = t.endMs + catalog.graceDays * 86_400_000;
    return nowMs < graceEnd ? `Your ${label} plan ended; renew by ${day(graceEnd)} to keep it.` : null;
  }
  if (nowMs >= t.endMs - catalog.reminderDays * 86_400_000) {
    return state.autoRenew ? `Your ${label} plan renews from your cSats on ${day(t.endMs)}.` : `Your ${label} plan ends on ${day(t.endMs)}.`;
  }
  return null;
}

/** The allowances of a new or renewed term: the tier's monthly allowance, every month of the term. */
export function termAllowances(catalog: PlanCatalog, tier: PlanTier, cycle: PlanCycle, btcUsd: number): number[] {
  return Array.from({ length: monthsOf(cycle) }, () => monthlyAllowance(catalog, tier, btcUsd));
}

/**
 * The state after a paid plan invoice (pure; the purchase is removed from `purchases`):
 * - new: a term from now (from the end of the current term if one is still running: a late payment);
 * - renew: the next term, from the end of the current one (or from now when there is none left);
 * - upgrade: the term's tier now, with the prorated allowances funded by this payment. If the term
 *   changed since the upgrade was priced (a late payment), the payment still buys plan cSats: one
 *   month's grant of its sats plus the bonus, on the current term or a new monthly term.
 */
export function applyPurchase(catalog: PlanCatalog, state: PlanState, p: PlanPurchase, nowMs: number): PlanState {
  const purchases = state.purchases.filter((x) => x.intentId !== p.intentId);
  const funding = { id: p.intentId, kind: "invoice" as const, paidSats: p.sats, ...(p.consent ? { consent: p.consent } : {}) };
  const graceMs = catalog.graceDays * 86_400_000;
  const term = state.term && nowMs < state.term.endMs + graceMs ? state.term : null;
  if (p.kind === "upgrade") {
    if (term && term.tier === p.fromTier && term.cycle === p.cycle && nowMs < term.endMs) {
      const allowances = p.allowances.map((cSats, i) => ({ m: p.firstMonth + i, cSats })).filter((a) => a.m < monthsOf(term.cycle));
      const f: PlanFunding = { ...funding, grants: fundGrants(p.sats, allowances, maxAllowanceRatio(catalog, term.cycle)), granted: [] };
      return { ...state, purchases, term: { ...term, tier: p.tier, fundings: [...term.fundings, f] } };
    }
    const allowance = [{ m: 0, cSats: Math.floor(p.sats * (1 + catalog.bonusBps / 10_000)) }];
    if (term && nowMs < term.endMs) {
      const m = monthIndex(term, nowMs);
      const f: PlanFunding = { ...funding, grants: fundGrants(p.sats, [{ m, cSats: allowance[0].cSats }], maxAllowanceRatio(catalog, "monthly")), granted: [] };
      return { ...state, purchases, term: { ...term, fundings: [...term.fundings, f] } };
    }
    return { ...state, purchases, term: newTerm(catalog, { tier: p.tier, cycle: "monthly", startMs: nowMs, funding, allowances: [allowance[0].cSats] }) };
  }
  if (state.next) {
    // A renewal is already queued (two renewal invoices both paid): this payment's allowances go
    // on that term too, month for month; the term is not made longer.
    const q = state.next;
    const allowances = p.allowances.map((cSats, m) => ({ m, cSats })).filter((a) => a.m < monthsOf(q.cycle));
    const f: PlanFunding = { ...funding, grants: fundGrants(p.sats, allowances, maxAllowanceRatio(catalog, p.cycle)), granted: [] };
    return { ...state, purchases, next: { ...q, fundings: [...q.fundings, f] } };
  }
  // A renewal starts where the current term ends (also when paid in its grace days).
  const t = newTerm(catalog, { tier: p.tier, cycle: p.cycle, startMs: term ? term.endMs : nowMs, funding, allowances: p.allowances });
  if (t.startMs > nowMs) return { ...state, purchases, next: t, pendingChange: null, renewFailedAtMs: null };
  return { ...state, purchases, term: t, next: null, pendingChange: null, renewFailedAtMs: null };
}
