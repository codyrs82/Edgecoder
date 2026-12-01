import { describe, expect, it } from "vitest";
import {
  addMonths,
  applyPurchase,
  DEFAULT_PLAN_CATALOG as CAT,
  dueGrants,
  effectiveTier,
  emptyPlanState,
  fundGrants,
  maxAllowanceRatio,
  monthAllowance,
  monthlyAllowance,
  newTerm,
  perksOf,
  planCatalogFromEnv,
  planNotice,
  termAllowances,
  termPriceUsd,
  upgradeQuote,
  usdToSats,
  type PlanPurchase,
} from "../../src/portal/plans/logic.js";

// Plans (docs/plans-design.md, src/portal/plans/logic.ts): prices, terms, grants, proration, tiers.

const BTC = 59_368;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 31, 12); // Jan 31: month ends clamp

describe("catalog and prices", () => {
  it("owner-approved tiers: $20/$100/$200 a month, a year is 10 months, allowance = sats × 1.05", () => {
    expect(CAT.tiers.map((t) => [t.id, t.priceUsdMonthly, t.workspaceHoursPerMonth, t.cloudSessionsAtOnce, t.dailyCloudCapCSats, t.bits, t.priority])).toEqual([
      ["free", 0, 0, 1, 500, 20, "standard"],
      ["pro", 20, 40, 2, 2_000, 40, "standard"],
      ["max", 100, 150, 4, 10_000, 100, "priority"],
      ["ultra", 200, 400, 8, 25_000, 200, "top"],
    ]);
    expect(termPriceUsd(CAT, "pro", "annual")).toBe(200);
    expect(usdToSats(20, BTC)).toBe(33_688);
    expect(monthlyAllowance(CAT, "pro", BTC)).toBe(Math.floor(33_688 * 1.05));
    expect(maxAllowanceRatio(CAT, "monthly")).toBeCloseTo(1.05);
    expect(maxAllowanceRatio(CAT, "annual")).toBeCloseTo(1.26);
  });
  it("PLANS_CATALOG_JSON replaces it when valid, else the default with a warning", () => {
    const custom = { ...CAT, tiers: CAT.tiers.map((t) => (t.id === "pro" ? { ...t, priceUsdMonthly: 25 } : t)) };
    expect(planCatalogFromEnv({ PLANS_CATALOG_JSON: JSON.stringify(custom) }).tiers[1].priceUsdMonthly).toBe(25);
    const warnings: string[] = [];
    expect(planCatalogFromEnv({ PLANS_CATALOG_JSON: "{not json" }, (m) => warnings.push(m))).toBe(CAT);
    expect(planCatalogFromEnv({ PLANS_CATALOG_JSON: JSON.stringify({ ...CAT, tiers: CAT.tiers.map((t) => ({ ...t, priceUsdMonthly: 1 })) }) }, (m) => warnings.push(m))).toBe(CAT);
    expect(warnings).toHaveLength(2);
  });
  it("calendar months clamp the day", () => {
    expect(new Date(addMonths(T0, 1)).toISOString().slice(0, 10)).toBe("2026-02-28");
    expect(new Date(addMonths(T0, 12)).toISOString().slice(0, 10)).toBe("2027-01-31");
  });
});

describe("terms and grants", () => {
  it("monthly: one grant, paid = price in sats, bonus = 5%; lapses at the end of the following month", () => {
    const sats = usdToSats(20, BTC);
    const t = newTerm(CAT, { tier: "pro", cycle: "monthly", startMs: T0, funding: { id: "i1", kind: "invoice", paidSats: sats }, allowances: termAllowances(CAT, "pro", "monthly", BTC) });
    expect(t.endMs).toBe(addMonths(T0, 1));
    expect(t.fundings[0].grants).toEqual([{ m: 0, paid: sats, bonus: Math.floor(sats * 1.05) - sats }]);
    const due = dueGrants(t, T0);
    expect(due.map((d) => [d.grant.m, d.expiresAtMs])).toEqual([[0, addMonths(T0, 2)]]);
  });
  it("annual: 12 monthly grants, granted month by month; paid parts sum to the price, total ≤ 1.26 × paid", () => {
    const sats = usdToSats(200, BTC);
    const t = newTerm(CAT, { tier: "pro", cycle: "annual", startMs: T0, funding: { id: "i2", kind: "invoice", paidSats: sats }, allowances: termAllowances(CAT, "pro", "annual", BTC) });
    const g = t.fundings[0].grants;
    expect(g).toHaveLength(12);
    expect(g.reduce((s, x) => s + x.paid, 0)).toBe(sats);
    expect(g.reduce((s, x) => s + x.paid + x.bonus, 0)).toBeLessThanOrEqual(Math.floor(sats * 1.26));
    expect(g.every((x) => x.paid + x.bonus === monthlyAllowance(CAT, "pro", BTC))).toBe(true);
    expect(dueGrants(t, T0).map((d) => d.grant.m)).toEqual([0]);
    expect(dueGrants(t, addMonths(T0, 1) + 1).map((d) => d.grant.m)).toEqual([0, 1]);
    // A month whose grant would already have lapsed is never granted late (the portal was down for months).
    expect(dueGrants(t, addMonths(T0, 3) + 1).map((d) => d.grant.m)).toEqual([2, 3]);
    t.fundings[0].granted = [2, 3];
    expect(dueGrants(t, addMonths(T0, 3) + 1)).toEqual([]);
  });
  it("monthAllowance: this month's granted cSats and when the month ends; null outside the term", () => {
    const sats = usdToSats(200, BTC);
    const t = newTerm(CAT, { tier: "pro", cycle: "annual", startMs: T0, funding: { id: "i3", kind: "invoice", paidSats: sats }, allowances: termAllowances(CAT, "pro", "annual", BTC) });
    expect(monthAllowance(t, T0)).toEqual({ monthCSats: 0, monthEndMs: addMonths(T0, 1) });
    t.fundings[0].granted = [0, 1];
    expect(monthAllowance(t, T0 + DAY)).toEqual({ monthCSats: monthlyAllowance(CAT, "pro", BTC), monthEndMs: addMonths(T0, 1) });
    expect(monthAllowance(t, addMonths(T0, 1))).toEqual({ monthCSats: monthlyAllowance(CAT, "pro", BTC), monthEndMs: addMonths(T0, 2) });
    expect(monthAllowance(t, addMonths(T0, 2))?.monthCSats).toBe(0);
    expect(monthAllowance(t, t.endMs)).toBeNull();
    expect(monthAllowance(null, T0)).toBeNull();
  });
  it("fundGrants scales allowances down to what a funding may buy", () => {
    const g = fundGrants(100, [{ m: 0, cSats: 200 }], 1.05);
    expect(g).toEqual([{ m: 0, paid: 100, bonus: 5 }]);
  });
});

describe("upgrade, renewal, grace", () => {
  const sats = usdToSats(20, BTC);
  const pro = () => newTerm(CAT, { tier: "pro", cycle: "monthly", startMs: T0, funding: { id: "i1", kind: "invoice", paidSats: sats }, allowances: termAllowances(CAT, "pro", "monthly", BTC) });

  it("upgrade mid-month: the prorated price difference, the allowance difference prorated (× 1.05)", () => {
    const t = pro();
    const half = T0 + (t.endMs - T0) / 2;
    const q = upgradeQuote(CAT, t, "max", BTC, half)!;
    expect(q.usd).toBe(40);
    expect(q.sats).toBe(usdToSats(40, BTC));
    expect(q.firstMonth).toBe(0);
    expect(q.allowances).toHaveLength(1);
    expect(q.allowances[0]).toBeCloseTo((monthlyAllowance(CAT, "max", BTC) - monthlyAllowance(CAT, "pro", BTC)) / 2, -1);
    expect(upgradeQuote(CAT, t, "pro", BTC, half)).toBeNull();
    const p: PlanPurchase = { intentId: "u1", kind: "upgrade", tier: "max", cycle: "monthly", fromTier: "pro", usd: q.usd, sats: q.sats, btcUsd: BTC, allowances: q.allowances, firstMonth: 0, invoice: "lnbc", createdAtMs: half, expiresAtMs: half + 900_000 };
    const s = applyPurchase(CAT, { ...emptyPlanState(), term: t, purchases: [p] }, p, half);
    expect(s.term!.tier).toBe("max");
    expect(s.term!.endMs).toBe(t.endMs);
    expect(s.term!.fundings.map((f) => f.id)).toEqual(["i1", "u1"]);
    expect(s.purchases).toEqual([]);
    const f = s.term!.fundings[1];
    expect(f.grants[0].paid + f.grants[0].bonus).toBeLessThanOrEqual(Math.floor(q.sats * 1.05));
  });

  it("a renewal paid before the end queues the next term; paid in the grace days it starts at the old end", () => {
    const t = pro();
    const p: PlanPurchase = { intentId: "r1", kind: "renew", tier: "pro", cycle: "monthly", usd: 20, sats, btcUsd: BTC, allowances: [monthlyAllowance(CAT, "pro", BTC)], firstMonth: 0, invoice: "lnbc", createdAtMs: t.endMs - DAY, expiresAtMs: t.endMs };
    const before = applyPurchase(CAT, { ...emptyPlanState(), term: t, purchases: [p] }, p, t.endMs - DAY);
    expect(before.next!.startMs).toBe(t.endMs);
    expect(effectiveTier(CAT, before, t.endMs + 1)).toEqual({ tier: "pro", inGrace: false });
    const inGrace = applyPurchase(CAT, { ...emptyPlanState(), term: t, purchases: [p] }, p, t.endMs + DAY);
    expect(inGrace.term!.startMs).toBe(t.endMs);
    expect(inGrace.next).toBeNull();
  });

  it("perks hold through the grace days, then Free", () => {
    const s = { ...emptyPlanState(), term: pro() };
    const end = s.term.endMs;
    expect(effectiveTier(CAT, s, end - 1)).toEqual({ tier: "pro", inGrace: false });
    expect(effectiveTier(CAT, s, end + DAY)).toEqual({ tier: "pro", inGrace: true });
    expect(effectiveTier(CAT, s, end + 3 * DAY)).toEqual({ tier: "free", inGrace: false });
    expect(perksOf(CAT, "pro")).toMatchObject({ cloudSessionsAtOnce: 2, dailyCloudCapCSats: 2_000, workspaceMsPerMonth: 40 * 3_600_000, bits: 40, priority: "standard" });
  });

  it("the notice: 3 days before the end, and in the grace days", () => {
    const s = { ...emptyPlanState(), term: pro() };
    const end = s.term.endMs;
    expect(planNotice(CAT, s, end - 4 * DAY)).toBeNull();
    expect(planNotice(CAT, s, end - 2 * DAY)).toMatch(/Pro plan ends on/);
    expect(planNotice(CAT, { ...s, autoRenew: true }, end - 2 * DAY)).toMatch(/renews from your cSats/);
    expect(planNotice(CAT, s, end + DAY)).toMatch(/renew by/);
  });
});
