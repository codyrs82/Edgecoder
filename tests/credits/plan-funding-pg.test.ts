import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PaymentIntent } from "../../src/common/types.js";
import { PG_URL, twoCoordinatorsOneDatabase, type SharedDb } from "../helpers/shared-pg.js";

/*
 * Plans step 2, the seeds' side (PostgresStore.grantFundedPlanCredits / renewPlanFromBought) against
 * real Postgres: a plan invoice funds at most what was paid (plus the bonus cap), only once paid and
 * only for its account; grants are once per month across two seeds; auto-renew takes bought cSats
 * only, once per key.
 */

const DAY = 86_400_000;

describe.skipIf(!PG_URL)("plan funding (Postgres)", () => {
  let db: SharedDb;
  beforeAll(async () => {
    db = await twoCoordinatorsOneDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });

  const intent = async (accountId: string, sats: number, over: Partial<PaymentIntent> = {}): Promise<string> => {
    const i: PaymentIntent = {
      intentId: randomUUID(), accountId, coordinatorId: "c", walletType: "lightning", network: "regtest", invoiceRef: `lnbc${randomUUID()}`, amountSats: sats,
      coordinatorFeeBps: 0, coordinatorFeeSats: 0, netSats: sats, quotedCredits: 0, status: "created", createdAtMs: Date.now(), ...over,
    };
    await db.a.upsertPaymentIntent(i);
    return i.intentId;
  };
  const grant = (m: number, paid: number, bonus: number) => ({ m, paidCredits: paid, bonusCredits: bonus, expiresAtMs: Date.now() + 60 * DAY });

  it("a paid plan invoice funds its grants: once per month, never more than paid (and the bonus cap)", async () => {
    const acct = `acct-${randomUUID().slice(0, 8)}`;
    const id = await intent(acct, 1_000);
    const req = { accountId: acct, funding: { kind: "invoice" as const, id }, maxRatio: 1.26 };
    expect(await db.a.grantFundedPlanCredits({ ...req, grants: [grant(0, 1_000, 50)] })).toEqual({ status: "refused", error: "funding_not_paid" });
    await db.a.settlePaymentIntentAtomic(id, "tx");
    // Settling a plan invoice credits nothing by itself.
    expect(await db.a.creditBalance(acct)).toBe(0);
    const [r1, r2] = await Promise.all([db.a.grantFundedPlanCredits({ ...req, grants: [grant(0, 500, 25)] }), db.b.grantFundedPlanCredits({ ...req, grants: [grant(0, 500, 25)] })]);
    expect([r1, r2].map((r) => (r.status === "granted" ? [r.granted, r.duplicate] : r))).toEqual(expect.arrayContaining([[[0], []], [[], [0]]]));
    expect(await db.a.creditBuckets(acct)).toMatchObject({ plan: 525, bought: 0 });
    // Month 1 within what is left; month 2 past it is refused, nothing written.
    expect(await db.a.grantFundedPlanCredits({ ...req, grants: [grant(1, 500, 25)] })).toMatchObject({ status: "granted", granted: [1] });
    expect(await db.a.grantFundedPlanCredits({ ...req, grants: [grant(2, 1, 0)] })).toMatchObject({ status: "refused", error: "over_funding" });
    expect(await db.a.creditBuckets(acct)).toMatchObject({ plan: 1_050 });
    // Bonus above the cap: refused.
    const id2 = await intent(acct, 100, { status: "created" });
    await db.a.settlePaymentIntentAtomic(id2, "tx2");
    expect(await db.a.grantFundedPlanCredits({ accountId: acct, funding: { kind: "invoice", id: id2 }, maxRatio: 1.05, grants: [grant(0, 100, 10)] })).toMatchObject({ status: "refused", error: "over_funding" });
    // Another account's invoice, or a top-up invoice (cSats quoted): refused.
    expect(await db.a.grantFundedPlanCredits({ accountId: `acct-other`, funding: { kind: "invoice", id }, maxRatio: 1.26, grants: [grant(3, 1, 0)] })).toMatchObject({ status: "refused", error: "unknown_funding" });
    const topup = await intent(acct, 1_000, { quotedCredits: 1_000 });
    await db.a.settlePaymentIntentAtomic(topup, "tx3");
    expect(await db.a.grantFundedPlanCredits({ accountId: acct, funding: { kind: "invoice", id: topup }, maxRatio: 1.26, grants: [grant(0, 1, 0)] })).toMatchObject({ status: "refused", error: "not_a_plan_invoice" });
  });

  it("auto-renew takes bought cSats only (never plan cSats), once per key; then funds the grants", async () => {
    const acct = `acct-${randomUUID().slice(0, 8)}`;
    await db.a.persistCreditTransaction({ txId: randomUUID(), accountId: acct, type: "earn", credits: 300, reason: "credit_purchase:x", timestampMs: Date.now() });
    await db.a.grantPlanCredits({ accountId: acct, key: `t:${acct}`, paidCredits: 500, bonusCredits: 0, expiresAtMs: Date.now() + 60 * DAY });
    // 400 > 300 bought (though the total is 800): refused, nothing taken.
    expect(await db.a.renewPlanFromBought({ accountId: acct, key: "renew-1", amountCSats: 400 })).toEqual({ status: "insufficient", boughtCSats: 300, paidCSats: 0 });
    const [a, b] = await Promise.all([db.a.renewPlanFromBought({ accountId: acct, key: "renew-2", amountCSats: 200 }), db.b.renewPlanFromBought({ accountId: acct, key: "renew-2", amountCSats: 210 })]);
    expect([a.status, b.status].sort()).toEqual(["duplicate", "renewed"]);
    const paid = a.status === "renewed" ? a.paidCSats : b.paidCSats;
    expect((a.status === "duplicate" ? a : b).paidCSats).toBe(paid);
    expect(await db.a.creditBuckets(acct)).toMatchObject({ plan: 500, bought: 300 - paid });
    const req = { accountId: acct, funding: { kind: "balance" as const, id: "renew-2" }, maxRatio: 1.05 };
    expect(await db.a.grantFundedPlanCredits({ ...req, grants: [grant(0, paid, Math.floor(paid * 0.05))] })).toMatchObject({ status: "granted", granted: [0] });
    expect(await db.a.grantFundedPlanCredits({ ...req, grants: [grant(1, 1, 0)] })).toMatchObject({ status: "refused", error: "over_funding" });
    expect(await db.a.grantFundedPlanCredits({ ...req, funding: { kind: "balance", id: "renew-none" }, grants: [grant(0, 1, 0)] })).toMatchObject({ status: "refused", error: "unknown_funding" });
  });
});
