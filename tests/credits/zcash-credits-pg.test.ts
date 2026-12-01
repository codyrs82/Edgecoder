import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PG_URL, twoCoordinatorsOneDatabase, type SharedDb } from "../helpers/shared-pg.js";

/*
 * Zcash plans and top-ups, the seeds' ledger side (PostgresStore.recordZcashCredits /
 * listZcashIntents) against real Postgres: each intent is written once across two seeds; a top-up
 * credits bought cSats (and the purchase fee to the fee pool); a plan payment credits nothing by
 * itself and funds the plan's grants like a paid Lightning plan invoice.
 */

const DAY = 86_400_000;

describe.skipIf(!PG_URL)("Zcash credits (Postgres)", () => {
  let db: SharedDb;
  beforeAll(async () => {
    db = await twoCoordinatorsOneDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });
  const base = { coordinatorId: "c", network: "regtest", feePoolAccount: "network:fee_pool" };

  it("a top-up is written once across two seeds and credits bought cSats after the fee", async () => {
    const acct = `acct-${randomUUID().slice(0, 8)}`;
    const inv = randomUUID();
    const credit = { intentId: `zcash:${inv}:main`, kind: "topup" as const, amountSats: 10_000, feeBps: 100, feeSats: 100, netSats: 9_900, txRef: `${"a".repeat(64)}:0` };
    const [a, b] = await Promise.all([
      db.a.recordZcashCredits({ ...base, accountId: acct, credits: [credit], nowMs: Date.now() }),
      db.b.recordZcashCredits({ ...base, accountId: acct, credits: [credit], nowMs: Date.now() }),
    ]);
    expect([...a, ...b]).toEqual([credit.intentId]);
    expect(await db.a.creditBuckets(acct)).toMatchObject({ bought: 9_900, plan: 0 });
    expect(await db.a.listZcashIntents(inv)).toEqual([{ intentId: credit.intentId, accountId: acct, amountSats: 10_000, netSats: 9_900, quotedCredits: 9_900, txRef: credit.txRef }]);
    expect((await db.a.getPaymentIntent(credit.intentId))?.status).toBe("settled");
  });

  it("a plan payment credits nothing by itself and funds the plan's grants", async () => {
    const acct = `acct-${randomUUID().slice(0, 8)}`;
    const inv = randomUUID();
    const id = `zcash:${inv}:plan`;
    await db.a.recordZcashCredits({ ...base, accountId: acct, credits: [{ intentId: id, kind: "plan", amountSats: 1_000, feeBps: 0, feeSats: 0, netSats: 1_000, txRef: `${"b".repeat(64)}:1` }], nowMs: Date.now() });
    expect(await db.a.creditBalance(acct)).toBe(0);
    const grant = { m: 0, paidCredits: 1_000, bonusCredits: 50, expiresAtMs: Date.now() + 60 * DAY };
    expect(await db.b.grantFundedPlanCredits({ accountId: acct, funding: { kind: "invoice", id }, maxRatio: 1.05, grants: [grant] })).toMatchObject({ status: "granted", granted: [0] });
    expect(await db.a.creditBuckets(acct)).toMatchObject({ plan: 1_050, bought: 0 });
    expect(await db.a.grantFundedPlanCredits({ accountId: `acct-other`, funding: { kind: "invoice", id }, maxRatio: 1.05, grants: [{ ...grant, m: 1 }] })).toMatchObject({ status: "refused", error: "unknown_funding" });
  });
});
