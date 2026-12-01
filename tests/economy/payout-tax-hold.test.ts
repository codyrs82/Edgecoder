import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MockOnchainWallet, onchainConfigFromEnv, taprootAddressFor } from "../../src/economy/onchain.js";
import { MemoryOnchainPayoutStore, OnchainPayoutService } from "../../src/economy/onchain-payouts.js";
import { annualTotals, priceAt, satsToUsd, toLine, yearRangeMs } from "../../src/economy/payout-annual.js";
import { MemoryPayoutStore, PayoutService } from "../../src/economy/payout-service.js";
import { MemoryPayoutPauseStore, PayoutPauseControl } from "../../src/economy/payout-safeguards.js";
import { DEFAULT_PAYOUT_POLICY, type PayoutPolicy } from "../../src/economy/payouts.js";
import type { LightningProvider } from "../../src/economy/lightning.js";
import { encodeTestBolt11 } from "./helpers/bolt11-encode.js";

/* Host tax info (docs/host-tax-info.md): the coordinator's account-level payout hold, and the annual payout totals. */

const policy: PayoutPolicy = { ...DEFAULT_PAYOUT_POLICY, network: "signet" };
function invoice(amountMsat: number) {
  const preimage = randomBytes(32).toString("hex");
  const hash = createHash("sha256").update(Buffer.from(preimage, "hex")).digest("hex");
  return { bolt11: encodeTestBolt11({ network: "tbs", amountMsat, paymentHashHex: hash }), preimage };
}

describe("PayoutService payoutHold", () => {
  function setup(hold: (accountId: string) => Promise<{ code: string } | null>) {
    const store = new MemoryPayoutStore(() => 50_000_000, () => 50_000);
    store.received = 1_000_000_000;
    let paid = 0;
    const provider: LightningProvider = {
      createInvoice: async () => { throw new Error("n/a"); },
      checkSettlement: async () => ({ settled: false }),
      payInvoice: async () => ((paid += 1), { status: "succeeded" })
    };
    const svc = new PayoutService({ store, provider, policy, coordinatorId: "c", feePoolAccountId: "pool", payoutHold: hold });
    return { store, svc, paid: () => paid };
  }

  it("refuses a held account's withdrawal before anything is reserved or paid", async () => {
    const t = setup(async (a) => (a === "acct-held" ? { code: "tax_info_required" } : null));
    expect(await t.svc.withdraw("acct-held", invoice(2_000_000).bolt11)).toMatchObject({ ok: false, code: "tax_info_required" });
    expect(t.store.payouts.size).toBe(0);
    expect(t.paid()).toBe(0);
    expect((await t.svc.withdraw("acct-ok", invoice(2_000_000).bolt11)).ok).toBe(true);
  });

  it("fails closed when the check throws (portal unreachable)", async () => {
    const t = setup(async () => { throw new Error("ECONNREFUSED"); });
    expect(await t.svc.withdraw("acct-x", invoice(2_000_000).bolt11)).toMatchObject({ ok: false, code: "payout_hold_unavailable" });
    expect(t.paid()).toBe(0);
  });

  it("skips held accounts in automatic payouts without asking their wallet for an invoice", async () => {
    const t = setup(async () => ({ code: "tax_info_required" }));
    t.store.autoAccounts.set("acct-held", "host@example.com");
    let fetched = 0;
    const svc = new PayoutService({ store: t.store, provider: {} as never, policy, coordinatorId: "c", feePoolAccountId: "pool", fetcher: async () => ((fetched += 1), {}), payoutHold: async () => ({ code: "tax_info_required" }) });
    const r = await svc.runAutoPayouts();
    expect(r).toEqual([{ accountId: "acct-held", result: { ok: false, code: "tax_info_required", detail: undefined } }]);
    expect(fetched).toBe(0);
  });

  it("leaves held accounts out of an on-chain batch", async () => {
    const payouts = new MemoryPayoutStore((id) => ({ "acct-a": 200_000_000, "acct-held": 120_000_000 } as Record<string, number>)[id] ?? 0, (id) => (id === "acct-a" ? 200_000 : 120_000));
    payouts.received = 10_000_000_000;
    const p: PayoutPolicy = { ...DEFAULT_PAYOUT_POLICY, reserveBps: 0, network: "regtest", earningsHoldMs: 0 };
    const pause = new PayoutPauseControl({ store: new MemoryPayoutPauseStore(), envPaused: false });
    const payoutService = new PayoutService({ store: payouts, provider: {} as never, policy: p, coordinatorId: "c1", feePoolAccountId: "pool", pause, payoutHold: async (a) => (a === "acct-held" ? { code: "tax_info_required" } : null) });
    const store = new MemoryOnchainPayoutStore(payouts);
    const wallet = new MockOnchainWallet("regtest");
    wallet.feeRateSatVb = 10;
    const config = { ...onchainConfigFromEnv("regtest", { ONCHAIN_ENABLED: "1" }), payoutMinSats: 50_000, payoutIntervalMs: 3_600_000, payoutMaxFeeRateSatVb: 50 };
    await store.setOnchainDestination("acct-a", taprootAddressFor("regtest", new Uint8Array(32).fill(1)), "regtest");
    await store.setOnchainDestination("acct-held", taprootAddressFor("regtest", new Uint8Array(32).fill(2)), "regtest");
    const svc = new OnchainPayoutService({ store, payouts, payoutService, wallet, config, policy: p, pause, coordinatorId: "c1", feePoolAccountId: "pool" });
    expect(await svc.tick()).toMatchObject({ payouts: 1 });
    expect(await payouts.listPayouts("acct-held")).toEqual([]);
  });
});

describe("annual payout totals", () => {
  it("prices each payout at the epoch in force when it settled; unpriced ones are counted, not guessed", () => {
    const epochs = [{ createdAtMs: 100, btcUsd: 50_000 }, { createdAtMs: 300, btcUsd: 100_000 }];
    expect(priceAt(epochs, 99)).toBeNull();
    expect(priceAt(epochs, 200)).toBe(50_000);
    expect(priceAt(epochs, 300)).toBe(100_000);
    expect(satsToUsd(100_000_000, 60_000)).toBe(60_000);
    expect(satsToUsd(1_234, 61_234.5)).toBe(0.76);
    const rows = [
      { payoutId: "1", accountId: "acct-a", kind: "auto", amountMsat: 1_000_000_999, settledAtMs: 200, btcUsd: 50_000 },
      { payoutId: "2", accountId: "acct-a", kind: "withdraw", amountMsat: 500_000_000, settledAtMs: 300, btcUsd: 100_000 },
      { payoutId: "3", accountId: "acct-a", kind: "onchain", amountMsat: 10_000_000, settledAtMs: 50, btcUsd: null },
      { payoutId: "4", accountId: "acct-b", kind: "auto", amountMsat: 1_000, settledAtMs: 200, btcUsd: 50_000 }
    ];
    expect(toLine(rows[0]!)).toMatchObject({ sats: 1_000_000, usd: 500 });
    expect(annualTotals(rows)).toEqual([
      { accountId: "acct-a", payouts: 3, sats: 1_510_000, usd: 1_000, unpricedPayouts: 1 },
      { accountId: "acct-b", payouts: 1, sats: 1, usd: 0, unpricedPayouts: 0 }
    ]);
    expect(yearRangeMs(2026)).toEqual({ fromMs: Date.UTC(2026, 0, 1), toMs: Date.UTC(2027, 0, 1) });
  });
});
