import { describe, expect, it } from "vitest";
import { DEFAULT_ZCASH_PAYMENTS_CONFIG } from "../../src/economy/zcash-payments.js";
import { createZcashPriceFeed } from "../../src/economy/zcash-prices.js";
import { MemoryZcashIntentStore, ZcashSeedService } from "../../src/economy/zcash-seed.js";
import { MemoryZcashWallet } from "../../src/economy/zcash-wallet-client.js";

// The seed's Zcash service (src/economy/zcash-seed.ts) with a fake wallet service and an in-memory
// intent store: quote, address per invoice, settle once, never twice, other accounts refused.

const T0 = Date.UTC(2026, 11, 1, 12);
let ids = 0;
function setup(opts: { prices?: boolean; feeBps?: number } = {}) {
  const now = { t: T0 };
  const wallet = new MemoryZcashWallet(() => now.t);
  const store = new MemoryZcashIntentStore();
  const svc = new ZcashSeedService({
    wallet,
    prices: async () => (opts.prices === false ? null : { usdPerZec: 40, btcUsd: 60_000, atMs: now.t, zecSources: ["a", "b"], btcSources: ["c", "d"] }),
    store,
    config: DEFAULT_ZCASH_PAYMENTS_CONFIG,
    feeBps: opts.feeBps ?? 0,
    maxTopupUsd: 1_000,
    maxPlanUsd: 10_000,
    now: () => now.t,
    newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
  });
  return { now, wallet, store, svc };
}

describe("ZcashSeedService", () => {
  it("quotes and gets a fresh address per invoice, keeping the quote with it", async () => {
    const { svc, wallet } = setup();
    const a = await svc.createInvoice("acct-u1", "plan", 20);
    const b = await svc.createInvoice("acct-u1", "topup", 10);
    if (!a.ok || !b.ok) throw new Error("expected invoices");
    expect(a.address).not.toBe(b.address);
    expect(a.quote).toMatchObject({ purpose: "plan", usd: 20, zat: 50_000_000, sats: 33_333, accountId: "acct-u1" });
    expect(a.uri).toBe(`zcash:${a.address}?amount=0.5`);
    expect(a.confirmations).toBe(10);
    expect((await wallet.address(a.invoiceId))?.meta).toMatchObject({ accountId: "acct-u1", quote: { invoiceId: a.invoiceId } });
  });

  it("refuses without prices, and amounts out of bounds", async () => {
    expect(await setup({ prices: false }).svc.createInvoice("acct-u1", "topup", 10)).toEqual({ ok: false, status: 503, error: "price_unavailable" });
    const { svc } = setup();
    expect(await svc.createInvoice("acct-u1", "topup", 5_000)).toMatchObject({ ok: false, error: "invalid_amount" });
    expect(await svc.createInvoice("acct-u1", "topup", 0.5)).toMatchObject({ ok: false, error: "invalid_amount" });
  });

  it("settles a plan once 10 confirmations are in, and never twice", async () => {
    const { svc, wallet, store, now } = setup();
    const inv = await svc.createInvoice("acct-u1", "plan", 20);
    if (!inv.ok) throw new Error("no invoice");
    expect((await svc.settle("acct-u1", inv.invoiceId))?.status).toBe("waiting");
    now.t += 60_000;
    wallet.pay(inv.invoiceId, 50_000_000);
    wallet.confirm(inv.invoiceId, 4);
    expect(await svc.settle("acct-u1", inv.invoiceId)).toMatchObject({ status: "confirming", confirmations: 4, required: 10, plan: null });
    wallet.confirm(inv.invoiceId, 6);
    const done = await svc.settle("acct-u1", inv.invoiceId);
    expect(done).toMatchObject({ status: "settled", plan: { intentId: `zcash:${inv.invoiceId}:plan`, sats: 33_333 }, boughtCSats: 0 });
    // Again, and after more confirmations: same answer, nothing new written.
    wallet.confirm(inv.invoiceId, 5);
    expect(await svc.settle("acct-u1", inv.invoiceId)).toMatchObject({ status: "settled", plan: { sats: 33_333 } });
    expect(store.intents.size).toBe(1);
    expect(store.credits).toEqual([]); // a plan payment quotes no cSats: the plan grants are funded by it
  });

  it("credits a top-up as bought cSats, after the purchase fee", async () => {
    const { svc, wallet, store } = setup({ feeBps: 100 });
    const inv = await svc.createInvoice("acct-u1", "topup", 20);
    if (!inv.ok) throw new Error("no invoice");
    wallet.pay(inv.invoiceId, 50_000_000);
    wallet.confirm(inv.invoiceId, 10);
    expect(await svc.settle("acct-u1", inv.invoiceId)).toMatchObject({ status: "settled", plan: null, boughtCSats: 33_000 });
    expect(await svc.settle("acct-u1", inv.invoiceId)).toMatchObject({ boughtCSats: 33_000 });
    expect(store.credits).toEqual([{ accountId: "acct-u1", txId: `zcash_credit:zcash:${inv.invoiceId}:main`, cSats: 33_000 }]);
  });

  it("an under-paid plan becomes bought cSats once the quote expires", async () => {
    const { svc, wallet, now } = setup();
    const inv = await svc.createInvoice("acct-u1", "plan", 20);
    if (!inv.ok) throw new Error("no invoice");
    wallet.pay(inv.invoiceId, 25_000_000);
    wallet.confirm(inv.invoiceId, 10);
    expect((await svc.settle("acct-u1", inv.invoiceId))?.status).toBe("partial");
    now.t += 31 * 60_000;
    expect(await svc.settle("acct-u1", inv.invoiceId)).toMatchObject({ status: "underpaid", plan: null, boughtCSats: 16_667 });
  });

  it("a late note is priced at the lower of the quote and now", async () => {
    const { svc, wallet, now } = setup();
    const inv = await svc.createInvoice("acct-u1", "topup", 20);
    if (!inv.ok) throw new Error("no invoice");
    now.t += 40 * 60_000;
    wallet.pay(inv.invoiceId, 50_000_000);
    wallet.confirm(inv.invoiceId, 10);
    expect(await svc.settle("acct-u1", inv.invoiceId)).toMatchObject({ status: "late", boughtCSats: 33_333 });
  });

  it("another account, or an unknown invoice, gets nothing", async () => {
    const { svc } = setup();
    const inv = await svc.createInvoice("acct-u1", "topup", 20);
    if (!inv.ok) throw new Error("no invoice");
    expect(await svc.settle("acct-u2", inv.invoiceId)).toBeNull();
    expect(await svc.settle("acct-u1", "00000000-0000-4000-8000-999999999999")).toBeNull();
    expect(await svc.settle("acct-u1", "../etc")).toBeNull();
  });
});

describe("price feed", () => {
  it("takes the median of agreeing sources and needs two on each side", async () => {
    const values: Record<string, number> = { z1: 40, z2: 41, z3: 80, b1: 60_000, b2: 60_100 };
    const src = (n: string) => ({ name: n, url: `https://x/${n}`, path: "v" });
    const feed = createZcashPriceFeed({ zecSources: [src("z1"), src("z2"), src("z3")], btcSources: [src("b1"), src("b2")], fetcher: async (url) => ({ v: values[url.split("/").pop()!] }), cacheMs: 0 });
    const p = await feed();
    expect(p?.usdPerZec).toBe(40.5); // z3 is an outlier
    expect(p?.btcUsd).toBe(60_050);
    const one = createZcashPriceFeed({ zecSources: [src("z1")], btcSources: [src("b1"), src("b2")], fetcher: async (url) => ({ v: values[url.split("/").pop()!] }), cacheMs: 0 });
    expect(await one()).toBeNull();
  });
});
