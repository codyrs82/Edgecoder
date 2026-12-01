import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresStore, SCHEMA_SQL } from "../../src/db/postgres.js";
import { PLAN_BREAKAGE_ACCOUNT } from "../../src/db/plan-ledger.js";
import { reconcileLedger } from "../../src/ledger/reconcile.js";
import type { CreditTransaction } from "../../src/common/types.js";
import { PG_URL, twoCoordinatorsOneDatabase, type SharedDb } from "../helpers/shared-pg.js";

/*
 * Plans (docs/plans-design.md, src/db/plan-ledger.ts) against real Postgres (CI: TEST_DATABASE_URL):
 * plan cSats are spent first on every spend path, a refund gives the plan its share back, lapsed plan
 * cSats go to network:plan_breakage once (two seeds sweeping at once), payouts never take plan cSats,
 * and the migration leaves existing rows bought.
 */

const DAY = 86_400_000;
const earn = (accountId: string, credits: number, reason = "credit_purchase:test"): CreditTransaction => ({ txId: randomUUID(), accountId, type: "earn", credits, reason, timestampMs: Date.now() });
const spend = (accountId: string, credits: number, over: Partial<CreditTransaction> = {}): CreditTransaction => ({ txId: `debit:${randomUUID()}`, accountId, type: "spend", credits, reason: "inference_reserve", timestampMs: Date.now(), ...over });
const acct = () => `acct-${randomUUID().slice(0, 8)}`;

describe.skipIf(!PG_URL)("plan and bought cSats (Postgres)", () => {
  let db: SharedDb;
  beforeAll(async () => {
    db = await twoCoordinatorsOneDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });

  it("a grant shows as plan cSats with its expiry; a repeat of the key grants nothing", async () => {
    const a = acct();
    const now = Date.now();
    await db.a.persistCreditTransaction(earn(a, 50));
    expect(await db.a.grantPlanCredits({ accountId: a, key: `t:${a}:1`, paidCredits: 100, bonusCredits: 5, expiresAtMs: now + 60 * DAY })).toEqual({ status: "granted", credits: 105 });
    expect(await db.b.grantPlanCredits({ accountId: a, key: `t:${a}:1`, paidCredits: 100, bonusCredits: 5, expiresAtMs: now + 60 * DAY })).toEqual({ status: "duplicate", credits: 0 });
    const b = await db.a.creditBuckets(a);
    expect(b).toMatchObject({ total: 155, plan: 105, bought: 50 });
    expect(b.nextExpiry).toEqual({ atMs: Math.round(now + 60 * DAY), credits: 105 });
    // Balance checks see the total.
    expect(await db.a.creditBalance(a)).toBe(155);
    const rows = await db.poolA.query(`SELECT tx_id, bucket, expires_at_ms FROM credit_transactions WHERE account_id = $1 AND bucket = 'plan' ORDER BY tx_id`, [a]);
    expect(rows.rows.map((r) => r.tx_id)).toEqual([`plan_bonus:t:${a}:1`, `plan_grant:t:${a}:1`]);
  });

  it("every spend path draws plan cSats first, then bought; the spend row and the total are as before", async () => {
    const a = acct();
    await db.a.persistCreditTransaction(earn(a, 100));
    await db.a.grantPlanCredits({ accountId: a, key: `t:${a}`, paidCredits: 60, bonusCredits: 0, expiresAtMs: Date.now() + 60 * DAY });

    // debitCredits (spendCredits): 40 of 60 plan.
    expect((await db.a.debitCredits(spend(a, 40, { reason: "compute_reservation", relatedTaskId: "res-1" }))).status).toBe("applied");
    expect(await db.a.creditBuckets(a)).toMatchObject({ total: 120, plan: 20, bought: 100 });

    // reserveTaskBillingDebit (model calls and jobs): 20 plan + 10 bought.
    const r = await db.b.reserveTaskBillingDebit({ taskId: `task-${a}`, coordinatorId: "us", accountId: a, kind: "inference", perSubtaskReserveMsat: 1000, createdAtMs: 1 }, spend(a, 30, { relatedTaskId: `task-${a}` }));
    expect(r).toMatchObject({ billing: "inserted", debit: "applied" });
    expect(await db.a.creditBuckets(a)).toMatchObject({ total: 90, plan: 0, bought: 90 });

    // chargeCreditsUpTo (portal: cloud workspace time) with plan cSats again.
    await db.a.grantPlanCredits({ accountId: a, key: `t:${a}:2`, paidCredits: 10, bonusCredits: 0, expiresAtMs: Date.now() + 60 * DAY });
    expect((await db.a.chargeCreditsUpTo(spend(a, 4, { reason: "cloud_workspace", relatedTaskId: "ws" }))).status).toBe("charged");
    expect(await db.a.creditBuckets(a)).toMatchObject({ total: 96, plan: 6, bought: 90 });

    // BLE transfer: requester's plan first; the provider's earn is unchanged (bought).
    const host = acct();
    expect(await db.a.applyBleTransfer({ txId: randomUUID(), requesterAccountId: a, providerAccountId: host, credits: 8 })).toBe("applied");
    expect(await db.a.creditBuckets(a)).toMatchObject({ total: 88, plan: 0, bought: 88 });
    expect(await db.a.creditBuckets(host)).toMatchObject({ total: 8, plan: 0, bought: 8 });

    // The spend rows are as they always were (bought bucket, full amount); the draws are pairs.
    const spends = await db.poolA.query(`SELECT reason, credits::float AS c, bucket FROM credit_transactions WHERE account_id = $1 AND tx_type = 'spend' AND reason NOT LIKE 'plan%' ORDER BY timestamp_ms`, [a]);
    expect(spends.rows.map((x) => [x.reason, x.c, x.bucket])).toEqual([["compute_reservation", 40, "bought"], ["inference_reserve", 30, "bought"], ["cloud_workspace", 4, "bought"], ["ble_compute", 8, "bought"]]);
  });

  it("overflow at settle draws plan first, and the host's earning is the usual 95/5 split", async () => {
    const buyer = acct();
    const host = acct();
    await db.a.grantPlanCredits({ accountId: buyer, key: `t:${buyer}`, paidCredits: 10, bonusCredits: 0, expiresAtMs: Date.now() + 60 * DAY });
    const taskId = `task-${buyer}`;
    const r = await db.a.persistContributionWithOverflow(
      { report: { reportId: `result:${randomUUID()}`, agentId: host, taskId, resourceClass: "cpu", cpuSeconds: 1, gpuSeconds: 0, success: true, qualityScore: 1, timestampMs: Date.now() }, accountId: host, sourceAgentId: host, reliabilityScore: 1, weightedContribution: 1 },
      (coveredMsat) => ({
        tx: { txId: randomUUID(), accountId: host, type: "earn", credits: (coveredMsat * 0.95) / 1000, reason: "compute_contribution", relatedTaskId: taskId, timestampMs: Date.now(), msat: coveredMsat * 0.95 },
        feeTx: { txId: randomUUID(), accountId: "network:fee_pool", type: "earn", credits: (coveredMsat * 0.05) / 1000, reason: `network_fee:${taskId}`, relatedTaskId: taskId, timestampMs: Date.now(), msat: coveredMsat * 0.05 }
      }),
      { accountId: buyer, wantMsat: 8000, txId: `debit:of:${buyer}`, reason: "inference_reserve", relatedTaskId: taskId, timestampMs: Date.now() }
    );
    expect(r).toEqual({ inserted: true, coveredMsat: 8000 });
    expect(await db.a.creditBuckets(buyer)).toMatchObject({ total: 2, plan: 2, bought: 0 });
    expect(await db.a.creditBuckets(host)).toMatchObject({ total: 7.6, plan: 0, bought: 7.6 });
    expect(await db.a.earnedMsat(host)).toBe(7600);
  });

  it("a refund gives the plan back its unused share (the bought part first), once", async () => {
    const a = acct();
    await db.a.persistCreditTransaction(earn(a, 70));
    await db.a.grantPlanCredits({ accountId: a, key: `t:${a}`, paidCredits: 30, bonusCredits: 0, expiresAtMs: Date.now() + 60 * DAY });
    const taskId = `task-${a}`;
    await db.a.reserveTaskBillingDebit({ taskId, coordinatorId: "us", accountId: a, kind: "inference", perSubtaskReserveMsat: 1000, createdAtMs: 1 }, spend(a, 100, { relatedTaskId: taskId }));
    expect(await db.a.creditBuckets(a)).toMatchObject({ total: 0, plan: 0, bought: 0 });
    // 20 used: of the 80 unused, 70 were bought and 10 plan.
    const refund: CreditTransaction = { txId: `task_submit_refund:${a}`, accountId: a, type: "earn", credits: 80, reason: `task_submit_refund:${taskId}`, timestampMs: Date.now() };
    expect(await db.a.grantRefund(refund, taskId)).toBe(true);
    expect(await db.b.grantRefund(refund, taskId)).toBe(false);
    expect(await db.a.creditBuckets(a)).toMatchObject({ total: 80, plan: 10, bought: 70 });

    // A refund of a spend that drew no plan cSats returns nothing to the plan.
    const b = acct();
    await db.a.persistCreditTransaction(earn(b, 10));
    const s = spend(b, 10, { reason: "tool:web_search", relatedTaskId: "tool:k" });
    await db.a.debitCredits(s);
    await db.a.grantRefund({ txId: "refund:tool:k:" + b, accountId: b, type: "earn", credits: 10, reason: "tool:web_search_refund", timestampMs: Date.now() }, "tool:k");
    expect(await db.a.creditBuckets(b)).toMatchObject({ total: 10, plan: 0, bought: 10 });
  });

  it("payouts are capped at bought cSats: plan cSats are never withdrawn", async () => {
    const a = acct();
    await db.a.persistCreditTransaction({ ...earn(a, 5, "compute_contribution"), msat: 5000 });
    await db.a.grantPlanCredits({ accountId: a, key: `t:${a}`, paidCredits: 100, bonusCredits: 0, expiresAtMs: Date.now() + 60 * DAY });
    expect(await db.a.creditBalance(a)).toBe(105);
    expect(await db.a.boughtCreditBalance(a)).toBe(5);
    const res = await db.a.reservePayout(
      { payoutId: randomUUID(), accountId: a, coordinatorId: "c", kind: "withdraw", bolt11: "lnbc", paymentHash: randomUUID(), amountMsat: 6000, maxFeeMsat: 0, createdAtMs: Date.now() } as never,
      () => 1e12
    );
    expect(res).toMatchObject({ ok: false, code: "insufficient_payable", payableMsat: 5000 });
  });

  it("lapsed plan cSats go to network:plan_breakage once, oldest grant first, even with two seeds sweeping", async () => {
    const a = acct();
    const t0 = Date.now();
    await db.a.persistCreditTransaction(earn(a, 7));
    await db.a.grantPlanCredits({ accountId: a, key: `t:${a}:old`, paidCredits: 40, bonusCredits: 0, expiresAtMs: t0 + 1000, nowMs: t0 });
    await db.a.grantPlanCredits({ accountId: a, key: `t:${a}:new`, paidCredits: 50, bonusCredits: 0, expiresAtMs: t0 + 5000, nowMs: t0 });
    // 30 spent: from the old grant (oldest first), 10 of it left.
    await db.a.debitCredits(spend(a, 30));
    const before = await db.a.creditBuckets(a, t0 + 10);
    expect(before).toMatchObject({ plan: 60, bought: 7 });
    expect(before.nextExpiry).toEqual({ atMs: t0 + 1000, credits: 10 });

    const breakage0 = await db.a.creditBalance(PLAN_BREAKAGE_ACCOUNT);
    const runs = await Promise.all([db.a.sweepExpiredPlanCredits(t0 + 2000), db.b.sweepExpiredPlanCredits(t0 + 2000), db.a.sweepExpiredPlanCredits(t0 + 2001)]);
    const expiredForA = await db.poolA.query(`SELECT COALESCE(SUM(credits), 0)::float AS c FROM credit_transactions WHERE account_id = $1 AND reason = 'plan_expiry'`, [a]);
    expect(expiredForA.rows[0].c).toBe(10);
    expect(runs.reduce((s, r) => s + r.expired, 0)).toBeGreaterThanOrEqual(10);
    expect(await db.a.creditBuckets(a, t0 + 2000)).toMatchObject({ total: 57, plan: 50, bought: 7 });
    expect(Math.round(((await db.a.creditBalance(PLAN_BREAKAGE_ACCOUNT)) - breakage0) * 1e6) / 1e6).toBeGreaterThanOrEqual(10);
    // Again: nothing more for this account.
    await db.b.sweepExpiredPlanCredits(t0 + 3000);
    expect((await db.poolA.query(`SELECT COUNT(*)::int AS n FROM credit_transactions WHERE account_id = $1 AND reason = 'plan_expiry'`, [a])).rows[0].n).toBe(1);
    // The rest at the newer grant's expiry; bought cSats never lapse.
    await db.a.sweepExpiredPlanCredits(t0 + 6000);
    expect(await db.a.creditBuckets(a, t0 + 6000)).toMatchObject({ total: 7, plan: 0, bought: 7 });
  });

  it("a spend never uses lapsed plan cSats, even before the sweep ran", async () => {
    const a = acct();
    await db.a.persistCreditTransaction(earn(a, 5));
    await db.a.grantPlanCredits({ accountId: a, key: `t:${a}`, paidCredits: 100, bonusCredits: 0, expiresAtMs: Date.now() + 150 });
    await new Promise((r) => setTimeout(r, 300));
    expect(await db.a.creditBuckets(a)).toMatchObject({ total: 5, plan: 0, bought: 5 });
    const r = await db.a.debitCredits(spend(a, 50));
    expect(r.status).toBe("insufficient");
    expect(r.balance).toBe(5);
    const ok = await db.b.debitCredits(spend(a, 5));
    expect(ok.status).toBe("applied");
    expect(await db.a.creditBalance(a)).toBe(0);
    expect(await db.a.creditBalance(a)).toBeGreaterThanOrEqual(0);
  });

  it("concurrent spends from two seeds: plan never below 0 nor above the balance, total exact", async () => {
    const a = acct();
    await db.a.persistCreditTransaction(earn(a, 50));
    await db.a.grantPlanCredits({ accountId: a, key: `t:${a}`, paidCredits: 100, bonusCredits: 0, expiresAtMs: Date.now() + 60 * DAY });
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        i % 3 === 0
          ? (i % 2 ? db.a : db.b).chargeCreditsUpTo(spend(a, 7, { reason: "cloud_workspace" })).then((x) => x.charged)
          : (i % 2 ? db.a : db.b).debitCredits(spend(a, 7, { relatedTaskId: `t-${i}` })).then((x) => (x.status === "applied" ? 7 : 0))
      )
    );
    const taken = Math.round(results.reduce((s, x) => s + x, 0) * 1e6) / 1e6;
    expect(taken).toBe(150);
    expect(await db.a.creditBuckets(a)).toMatchObject({ total: 0, plan: 0, bought: 0 });
    const input = await db.a.ledgerReconcileInput("network:fee_pool");
    const report = reconcileLedger({ ...input, balances: input.balances.filter((b) => b.accountId === a) });
    expect(report.byKind.plan_bucket_out_of_range ?? 0).toBe(0);
    expect(report.byKind.negative_balance ?? 0).toBe(0);
  }, 60_000);

  it("solvency counts plan bonuses (no sats behind them) apart", async () => {
    const a = acct();
    const before = await db.a.solvencyMsat();
    await db.a.grantPlanCredits({ accountId: a, key: `t:${a}`, paidCredits: 100, bonusCredits: 5, expiresAtMs: Date.now() + 60 * DAY });
    const after = await db.a.solvencyMsat();
    expect(after.planGrantedMsat! - before.planGrantedMsat!).toBe(5000);
    expect(after.outstandingMsat - before.outstandingMsat).toBe(105_000);
  });
});

describe.skipIf(!PG_URL)("plan migration on an existing ledger", () => {
  it("adds bucket (every existing row bought) and expires_at_ms; running it again changes nothing", async () => {
    const schema = `plan_mig_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const admin = new pg.Pool({ connectionString: PG_URL, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new pg.Pool({ connectionString: PG_URL, max: 2, options: `-c search_path=${schema}` });
    try {
      // The table as it was before plans.
      await pool.query(`CREATE TABLE credit_transactions (tx_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, tx_type TEXT NOT NULL, credits NUMERIC(30, 6) NOT NULL, reason TEXT NOT NULL, related_task_id TEXT, timestamp_ms BIGINT NOT NULL, msat BIGINT)`);
      await pool.query(`INSERT INTO credit_transactions VALUES ('t1','acct','earn',10,'credit_purchase:x',NULL,1,NULL), ('t2','acct','spend',3,'inference_reserve','task',2,NULL)`);
      await pool.query(SCHEMA_SQL);
      await pool.query(SCHEMA_SQL);
      const rows = await pool.query(`SELECT tx_id, bucket, expires_at_ms FROM credit_transactions ORDER BY tx_id`);
      expect(rows.rows).toEqual([{ tx_id: "t1", bucket: "bought", expires_at_ms: null }, { tx_id: "t2", bucket: "bought", expires_at_ms: null }]);
      const store = new PostgresStore(pool);
      expect(await store.creditBuckets("acct")).toEqual({ total: 7, plan: 0, bought: 7, nextExpiry: null });
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => undefined);
      await admin.end();
    }
  });
});
