import { describe, expect, it } from "vitest";
import { isPlanInternalReason, nextPlanExpiry, planReturnSql, planSpendSql } from "../../src/db/plan-ledger.js";
import { accountActivity } from "../../src/ledger-service/earnings-view.js";
import { reconcileLedger, type ReconcileInput } from "../../src/ledger/reconcile.js";
import { walletOverviewView } from "../../src/portal/routes/wallet-api.js";

// Plans (src/db/plan-ledger.ts): the pure parts. The ledger paths run against Postgres in plan-buckets-pg.test.ts.

describe("nextPlanExpiry", () => {
  it("oldest grant first: what is left above the grants that outlive it", () => {
    const grants = [{ expiresAtMs: 2000, credits: 100 }, { expiresAtMs: 1000, credits: 100 }];
    expect(nextPlanExpiry(150, grants)).toEqual({ atMs: 1000, credits: 50 });
    expect(nextPlanExpiry(80, grants)).toEqual({ atMs: 2000, credits: 80 });
    expect(nextPlanExpiry(0, grants)).toBeNull();
    expect(nextPlanExpiry(10, [])).toBeNull();
  });
});

describe("plan SQL", () => {
  it("inlines values as escaped literals and refuses a zero draw", () => {
    const sql = planSpendSql({ accountId: "a'; DROP TABLE x; --", spendTxId: "t", link: "l", credits: 1, nowMs: 5 });
    expect(sql).toContain("'a''; DROP TABLE x; --'");
    expect(() => planSpendSql({ accountId: "a", spendTxId: "t", link: "l", credits: 0, nowMs: 5 })).toThrow("invalid_credit_amount");
    expect(planReturnSql({ accountId: "a", refundTxId: "r", link: "task", refundCredits: 2, nowMs: 5 })).toContain("'plan_return:task'");
  });
  it("draw and return rows are bookkeeping, not activity", () => {
    expect(isPlanInternalReason("plan_draw:task")).toBe(true);
    expect(isPlanInternalReason("plan_return:task")).toBe(true);
    expect(isPlanInternalReason("plan_grant:x")).toBe(false);
    expect(isPlanInternalReason("plan_expiry")).toBe(false);
  });
});

describe("activity with plans", () => {
  it("hides draw/return pairs and marks grants and expiries as plan", () => {
    const { recent } = accountActivity(
      [
        { type: "earn", credits: 100, reason: "plan_grant:p1", timestampMs: 1, bucket: "plan", expiresAtMs: 99 },
        { type: "spend", credits: 10, reason: "inference_reserve", relatedTaskId: "t", timestampMs: 2 },
        { type: "spend", credits: 10, reason: "plan_draw:t", timestampMs: 2, bucket: "plan" },
        { type: "earn", credits: 10, reason: "plan_draw:t", timestampMs: 2, bucket: "bought" },
        { type: "spend", credits: 5, reason: "plan_expiry", timestampMs: 3, bucket: "plan" }
      ],
      () => undefined
    );
    expect(recent.map((r) => [r.reason, r.bucket ?? null, r.expiresAtMs ?? null])).toEqual([
      ["plan_expiry", "plan", null],
      ["inference_reserve", null, null],
      ["plan_grant:p1", "plan", 99]
    ]);
  });
});

describe("reconcile: plan bucket", () => {
  const base: ReconcileInput = { balances: [], reports: [], accrualRecords: [], earnRows: [], feeRows: [], projections: [], reservations: [], chain: { records: 0, forks: [], duplicateHashes: [], sequenceBreaks: [], gaps: 0 } };
  it("flags plan cSats below 0 or above the balance", () => {
    const r = reconcileLedger({
      ...base,
      balances: [
        { accountId: "ok", earned: 10, spent: 2, rows: 3, plan: 8 },
        { accountId: "neg", earned: 10, spent: 2, rows: 3, plan: -1 },
        { accountId: "over", earned: 10, spent: 2, rows: 3, plan: 9 }
      ]
    });
    expect(r.byKind.plan_bucket_out_of_range).toBe(2);
    expect(r.discrepancies.map((d) => d.accountId)).toEqual(["neg", "over"]);
  });
});

describe("wallet overview", () => {
  it("passes plan and bought cSats through; null from older coordinators", () => {
    const view = walletOverviewView({ fallbackNetwork: "regtest", overview: { connected: true, account: { accountId: "a", cSats: 15, planCSats: 10, boughtCSats: 5, nextPlanExpiry: { atMs: 9, credits: 10 } } }, rates: null, book: null, payouts: null });
    expect(view).toMatchObject({ cSats: 15, planCSats: 10, boughtCSats: 5, nextPlanExpiry: { atMs: 9, credits: 10 } });
    const old = walletOverviewView({ fallbackNetwork: "regtest", overview: { connected: true, account: { accountId: "a", cSats: 15 } }, rates: null, book: null, payouts: null });
    expect(old).toMatchObject({ planCSats: null, boughtCSats: null, nextPlanExpiry: null });
  });
});
