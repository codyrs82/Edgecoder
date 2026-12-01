import { describe, expect, it } from "vitest";
import type { KeyedRows } from "../../src/portal/cloud-failover/service.js";
import { DEFAULT_PLAN_CATALOG as CAT, monthlyAllowance } from "../../src/portal/plans/logic.js";
import { PlanService } from "../../src/portal/plans/service.js";
import { MAX_OPEN_ZCASH_INVOICES, ZcashPayments } from "../../src/portal/zcash/service.js";
import { DEFAULT_ZCASH_PAYMENTS_CONFIG } from "../../src/economy/zcash-payments.js";
import { MemoryZcashIntentStore, ZcashSeedService } from "../../src/economy/zcash-seed.js";
import { MemoryZcashWallet } from "../../src/economy/zcash-wallet-client.js";

// Zcash on the portal (src/portal/zcash/service.ts) end to end with the seed's real Zcash service,
// a fake wallet service and a fake ledger: plan bought with Zcash → paid → confirmed → the watcher
// starts the plan and grants month 0 once; an under-paid plan becomes bought cSats; top-ups.

const T0 = Date.UTC(2026, 11, 1, 12);
const BTC_ORACLE = 59_368;

function memoryRows(): KeyedRows {
  const rows = new Map<string, { state: unknown; version: number }>();
  let v = 0;
  return {
    async getKeyedRow(key) {
      const r = rows.get(key);
      return r ? { state: JSON.parse(JSON.stringify(r.state)), version: r.version } : null;
    },
    async compareAndSetKeyedRow(key, expected, state) {
      const cur = rows.get(key);
      if ((cur?.version ?? null) !== expected) return null;
      rows.set(key, { state: JSON.parse(JSON.stringify(state)), version: ++v });
      return v;
    },
    async listKeyedRows(prefix) {
      return [...rows].filter(([k]) => k.startsWith(prefix)).map(([key, r]) => ({ key, state: r.state, version: r.version }));
    },
  };
}

function world() {
  const now = { t: T0 };
  const wallet = new MemoryZcashWallet(() => now.t);
  const store = new MemoryZcashIntentStore();
  let ids = 0;
  const seed = new ZcashSeedService({
    wallet,
    prices: async () => ({ usdPerZec: 40, btcUsd: 60_000, atMs: now.t, zecSources: ["a", "b"], btcSources: ["c", "d"] }),
    store,
    config: DEFAULT_ZCASH_PAYMENTS_CONFIG,
    feeBps: 0,
    maxTopupUsd: 1_000,
    maxPlanUsd: 10_000,
    now: () => now.t,
    newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
  });
  const grants: Array<{ fundingId: string; kind: string; m: number; paid: number; bonus: number }> = [];
  const coord = async (acct: string, _m: string, path: string, body: Record<string, unknown> = {}) => {
    if (path === "/account/zcash/invoice") {
      const r = await seed.createInvoice(acct, body.purpose as "plan" | "topup", Number(body.usd));
      return r.ok ? { status: 200, json: r } : { status: r.status, json: { error: r.error } };
    }
    if (path === "/account/zcash/settle") {
      const v = await seed.settle(acct, String(body.invoiceId));
      return v ? { status: 200, json: v } : { status: 404, json: { error: "unknown_invoice" } };
    }
    if (path === "/account/plan/grant") {
      const f = body.funding as { kind: string; id: string };
      // The seed checks the funding is a settled plan payment of this account.
      const intent = store.intents.get(f.id);
      if (!intent || intent.accountId !== acct || intent.quotedCredits !== 0) return { status: 409, json: { error: "funding_not_paid" } };
      const granted: number[] = [];
      const duplicate: number[] = [];
      for (const g of body.grants as Array<{ m: number; paidCredits: number; bonusCredits: number }>) {
        if (grants.some((x) => x.fundingId === f.id && x.m === g.m)) duplicate.push(g.m);
        else {
          if (g.paidCredits > intent.netSats + 1e-6) return { status: 422, json: { error: "over_funding" } };
          grants.push({ fundingId: f.id, kind: f.kind, m: g.m, paid: g.paidCredits, bonus: g.bonusCredits });
          granted.push(g.m);
        }
      }
      return { status: 200, json: { status: "granted", granted, duplicate } };
    }
    if (path === "/account/summary") return { status: 200, json: { planCSats: 0, boughtCSats: 0, nextPlanExpiry: null } };
    return { status: 404, json: { error: "not_found" } };
  };
  const rows = memoryRows();
  let plans: PlanService | null = null;
  const zcash = new ZcashPayments({ enabled: true, rows, coord: coord as never, onPlanPaid: (u, p) => plans!.applyZcashPayment(u, p), now: () => now.t });
  plans = new PlanService({ enabled: true, catalog: CAT, rows, coord: coord as never, btcUsd: async () => BTC_ORACLE, zcash, now: () => now.t });
  return { now, wallet, store, grants, zcash, plans };
}

const consent = { atMs: T0, termsVersion: "2026-11-30" };

describe("Zcash plans on the portal", () => {
  it("buy → pay → 10 confirmations → the watcher starts the plan and grants month 0, once", async () => {
    const w = world();
    const r = await w.plans.buy("u1", "pro", "monthly", consent, "zcash");
    if (!r.ok || r.kind !== "zcash") throw new Error(`expected a Zcash invoice: ${JSON.stringify(r)}`);
    const inv = r.invoice;
    expect(inv).toMatchObject({ purpose: "plan", usd: 20, zat: 50_000_000, sats: 33_333, status: "waiting" });
    // Priced at the quote's BTC price (60,000), not the oracle's.
    expect(inv.plan).toMatchObject({ tier: "pro", cycle: "monthly", kind: "new", sats: 33_333, btcUsd: 60_000, allowances: [monthlyAllowance(CAT, "pro", 60_000)], consent });

    w.now.t += 2 * 60_000;
    w.wallet.pay(inv.invoiceId, 50_000_000);
    await w.zcash.tick();
    expect((await w.zcash.invoices("u1"))[0].status).toBe("confirming");
    expect((await w.plans.state("u1")).state.term).toBeNull();

    w.wallet.confirm(inv.invoiceId, 10);
    w.now.t += 13 * 60_000;
    await w.zcash.tick();
    const rec = (await w.zcash.invoices("u1"))[0];
    expect(rec).toMatchObject({ status: "settled", planApplied: true });
    const { state } = await w.plans.state("u1");
    expect(state.term).toMatchObject({ tier: "pro", cycle: "monthly" });
    expect(state.term!.fundings[0]).toMatchObject({ id: `zcash:${inv.invoiceId}:plan`, kind: "invoice", paidSats: 33_333 });
    expect(w.grants).toEqual([{ fundingId: `zcash:${inv.invoiceId}:plan`, kind: "invoice", m: 0, paid: 33_333, bonus: monthlyAllowance(CAT, "pro", 60_000) - 33_333 }]);

    // More ticks and status checks: nothing granted or applied twice.
    for (let i = 0; i < 3; i++) {
      w.now.t += 60 * 60_000;
      await w.zcash.tick();
      await w.zcash.status("u1", inv.invoiceId);
    }
    expect(w.grants).toHaveLength(1);
    expect((await w.plans.state("u1")).state.term!.fundings).toHaveLength(1);
  });

  it("a plan paid more than 1% short becomes bought cSats; the plan doesn't start", async () => {
    const w = world();
    const r = await w.plans.buy("u1", "pro", "monthly", consent, "zcash");
    if (!r.ok || r.kind !== "zcash") throw new Error("expected a Zcash invoice");
    w.wallet.pay(r.invoice.invoiceId, 40_000_000);
    w.wallet.confirm(r.invoice.invoiceId, 10);
    await w.zcash.tick();
    expect((await w.zcash.invoices("u1"))[0].status).toBe("partial");
    w.now.t += 31 * 60_000;
    const rec = await w.zcash.status("u1", r.invoice.invoiceId);
    expect(rec).toMatchObject({ status: "underpaid", planApplied: false, boughtCSats: 26_667 });
    expect((await w.plans.state("u1")).state.term).toBeNull();
    expect(w.grants).toEqual([]);
    expect(w.store.credits).toEqual([{ accountId: "acct-u1", txId: `zcash_credit:zcash:${r.invoice.invoiceId}:main`, cSats: 26_667 }]);
  });

  it("needs consent and Zcash turned on", async () => {
    const w = world();
    expect(await w.plans.buy("u1", "pro", "monthly", null, "zcash")).toMatchObject({ ok: false, error: "consent_required" });
    const off = new PlanService({ enabled: true, catalog: CAT, rows: memoryRows(), coord: (async () => ({ status: 404, json: {} })) as never, btcUsd: async () => BTC_ORACLE, zcash: null });
    expect(await off.buy("u1", "pro", "monthly", consent, "zcash")).toMatchObject({ ok: false, status: 404, error: "zcash_disabled" });
  });
});

describe("Zcash top-ups on the portal", () => {
  it("credits bought cSats after confirmations", async () => {
    const w = world();
    const r = await w.zcash.createInvoice("u1", "topup", 20);
    if (!r.ok) throw new Error("expected an invoice");
    expect(r.invoice).toMatchObject({ purpose: "topup", plan: null, uri: `zcash:${r.invoice.address}?amount=0.5` });
    w.wallet.pay(r.invoice.invoiceId, 50_000_000);
    w.wallet.confirm(r.invoice.invoiceId, 10);
    expect(await w.zcash.status("u1", r.invoice.invoiceId)).toMatchObject({ status: "settled", boughtCSats: 33_333 });
    expect(await w.zcash.status("u2", r.invoice.invoiceId)).toBeNull();
  });

  it(`allows ${MAX_OPEN_ZCASH_INVOICES} open invoices per account`, async () => {
    const w = world();
    for (let i = 0; i < MAX_OPEN_ZCASH_INVOICES; i++) expect((await w.zcash.createInvoice("u1", "topup", 5)).ok).toBe(true);
    expect(await w.zcash.createInvoice("u1", "topup", 5)).toMatchObject({ ok: false, status: 429, error: "too_many_open_invoices" });
    w.now.t += 31 * 60_000;
    expect((await w.zcash.createInvoice("u1", "topup", 5)).ok).toBe(true);
  });

  it("does nothing while off", async () => {
    const z = new ZcashPayments({ enabled: false, rows: memoryRows(), coord: (async () => ({ status: 500, json: {} })) as never });
    expect(await z.createInvoice("u1", "topup", 5)).toMatchObject({ ok: false, status: 404, error: "zcash_disabled" });
  });
});
