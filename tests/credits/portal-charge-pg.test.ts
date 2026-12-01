import { randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { PostgresStore, SCHEMA_SQL } from "../../src/db/postgres.js";
import { debitTxId } from "../../src/credits/store.js";
import type { CreditTransaction } from "../../src/common/types.js";

/*
 * PostgresStore.chargeCreditsUpTo (POST /ledger/v1/portal-charge) against real Postgres (CI sets
 * TEST_DATABASE_URL): one row per key across two coordinators sharing the database, a short balance
 * charged down to 0 and never below, unknown accounts left alone.
 */

const PG_URL = process.env.TEST_DATABASE_URL;

const tx = (accountId: string, credits: number, key: string): CreditTransaction => ({
  txId: debitTxId(`portal_charge:${accountId}:${key}`), accountId, type: "spend", credits, reason: "cloud_workspace", relatedTaskId: "ws_test", timestampMs: Date.now(),
});

describe.skipIf(!PG_URL)("chargeCreditsUpTo against real Postgres", () => {
  it("two seeds, the same key at once: charged once; a short balance goes to 0, never below", async () => {
    const poolUs = new pg.Pool({ connectionString: PG_URL, max: 4 });
    const poolEu = new pg.Pool({ connectionString: PG_URL, max: 4 });
    try {
      await poolUs.query(SCHEMA_SQL);
      const us = new PostgresStore(poolUs);
      const eu = new PostgresStore(poolEu);
      const acct = `acct-${randomUUID()}`;
      await us.persistCreditTransaction({ ...tx(acct, 10, "seed"), txId: randomUUID(), type: "earn", reason: "seed" });

      const key = `cloud_workspace:ws_test:0-${randomUUID()}`;
      const results = await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 ? eu : us).chargeCreditsUpTo(tx(acct, 4, key))));
      expect(results.filter((r) => r.status === "charged")).toHaveLength(1);
      expect(results.filter((r) => r.status === "duplicate").every((r) => r.charged === 4)).toBe(true);
      expect(await us.creditBalance(acct)).toBe(6);

      // Many different windows at once against 6 cSats: never more than the balance.
      const many = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? eu : us).chargeCreditsUpTo(tx(acct, 1.5, `w-${i}-${randomUUID()}`))));
      const taken = many.reduce((s, r) => s + r.charged, 0);
      expect(Math.round(taken * 1e6) / 1e6).toBe(6);
      expect(many.some((r) => r.status === "empty")).toBe(true);
      expect(await us.creditBalance(acct)).toBe(0);

      const rows = await poolUs.query(`SELECT credits::text AS c, reason, related_task_id FROM credit_transactions WHERE account_id = $1 AND tx_type = 'spend'`, [acct]);
      expect(rows.rows.every((r) => r.reason === "cloud_workspace" && r.related_task_id === "ws_test")).toBe(true);
    } finally {
      await poolUs.end();
      await poolEu.end();
    }
  }, 60_000);

  it("partial: what the wallet holds; unknown account: nothing written", async () => {
    const pool = new pg.Pool({ connectionString: PG_URL, max: 2 });
    try {
      await pool.query(SCHEMA_SQL);
      const store = new PostgresStore(pool);
      const acct = `acct-${randomUUID()}`;
      await store.persistCreditTransaction({ ...tx(acct, 2.25, "seed"), txId: randomUUID(), type: "earn", reason: "seed" });
      expect(await store.chargeCreditsUpTo(tx(acct, 5, "k-partial-1"))).toEqual({ status: "partial", charged: 2.25, balance: 0 });
      expect(await store.chargeCreditsUpTo(tx(acct, 5, "k-partial-1"))).toMatchObject({ status: "duplicate", charged: 2.25 });
      expect(await store.chargeCreditsUpTo(tx(acct, 1, "k-empty-1"))).toEqual({ status: "empty", charged: 0, balance: 0 });
      const nobody = `acct-${randomUUID()}`;
      expect(await store.chargeCreditsUpTo(tx(nobody, 1, "k-1"))).toEqual({ status: "unknown", charged: 0, balance: 0 });
      expect((await pool.query(`SELECT COUNT(*)::int AS n FROM credit_transactions WHERE account_id = $1`, [nobody])).rows[0].n).toBe(0);
    } finally {
      await pool.end();
    }
  }, 60_000);
});
