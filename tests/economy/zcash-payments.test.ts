import { describe, expect, it } from "vitest";
import {
  buildZcashQuote,
  DEFAULT_ZCASH_PAYMENTS_CONFIG as CFG,
  evaluateZcashInvoice,
  mainIntentId,
  noteIntentId,
  noteKey,
  planIntentId,
  zcashCreditFee,
  zcashUri,
  type WalletNote,
  type ZcashCredit,
} from "../../src/economy/zcash-payments.js";

// Zcash plans and top-ups, the pure parts (src/economy/zcash-payments.ts): quote, tolerance,
// confirmations, late notes and idempotency (what was already written is never credited again).

const T0 = Date.UTC(2026, 11, 1, 12);
const INV = "11111111-2222-4333-8444-555555555555";
const q = (purpose: "plan" | "topup" = "plan", usd = 20) => buildZcashQuote({ invoiceId: INV, accountId: "acct-u1", purpose, usd, usdPerZec: 40, btcUsd: 60_000, nowMs: T0, ttlMs: CFG.quoteTtlMs });
const note = (zat: number, confirmations: number, opts: { txid?: string; index?: number; at?: number } = {}): WalletNote => ({ txid: (opts.txid ?? "a").repeat(64).slice(0, 64), index: opts.index ?? 0, zat, confirmations, firstSeenMs: opts.at ?? T0 + 60_000 });
const none = { intentIds: new Set<string>(), covered: new Set<string>() };
const doneOf = (credits: ZcashCredit[]) => ({ intentIds: new Set(credits.map((c) => c.intentId)), covered: new Set(credits.flatMap((c) => c.notes)) });
const ev = (notes: WalletNote[], nowMs = T0 + 5 * 60_000, done = none, currentUsdPerZec?: number) => evaluateZcashInvoice(q(), notes, { nowMs, config: CFG, done, currentUsdPerZec });

describe("quote", () => {
  it("prices USD in zatoshi (rounded up) and sats at the same moment's BTC price, locked 30 minutes", () => {
    const quote = q();
    expect(quote.zat).toBe(50_000_000); // $20 at $40/ZEC = 0.5 ZEC
    expect(quote.sats).toBe(33_333); // $20 at $60,000/BTC
    expect(quote.expiresAtMs - quote.createdAtMs).toBe(30 * 60_000);
    expect(buildZcashQuote({ invoiceId: INV, accountId: "a", purpose: "topup", usd: 10, usdPerZec: 33.3333, btcUsd: 60_000, nowMs: T0, ttlMs: 1 }).zat).toBeGreaterThanOrEqual(30_000_003);
  });

  it("refuses without both prices", () => {
    expect(() => buildZcashQuote({ invoiceId: INV, accountId: "a", purpose: "plan", usd: 20, usdPerZec: 0, btcUsd: 60_000, nowMs: T0, ttlMs: 1 })).toThrow("zcash_no_rate");
  });

  it("builds a ZIP-321 URI", () => {
    expect(zcashUri("u1abc", 50_000_000)).toBe("zcash:u1abc?amount=0.5");
    expect(zcashUri("u1abc", 200_000_000)).toBe("zcash:u1abc?amount=2");
    expect(zcashUri("u1abc", 1)).toBe("zcash:u1abc?amount=0.00000001");
  });
});

describe("confirmations", () => {
  it("waits for a payment, then for 10 confirmations", () => {
    expect(ev([]).status).toBe("waiting");
    const r = ev([note(50_000_000, 3)]);
    expect(r.status).toBe("confirming");
    expect(r.confirmations).toBe(3);
    expect(r.credits).toEqual([]);
    expect(ev([note(50_000_000, 9)]).credits).toEqual([]);
    expect(ev([note(50_000_000, 10)]).status).toBe("settled");
  });

  it("an unpaid quote expires", () => {
    expect(ev([], T0 + 31 * 60_000).status).toBe("expired");
  });
});

describe("tolerance (plan)", () => {
  it("exact payment: the plan's payment is the paid value", () => {
    const r = ev([note(50_000_000, 10)]);
    expect(r.credits).toEqual([{ intentId: planIntentId(INV), kind: "plan", zat: 50_000_000, usd: 20, sats: 33_333, usdPerZec: 40, notes: [noteKey(note(0, 0))] }]);
  });

  it("within 1% under or over: the plan starts with what was paid", () => {
    const under = ev([note(49_600_000, 10)]); // -0.8%
    expect(under.status).toBe("settled");
    expect(under.credits.map((c) => [c.kind, c.sats])).toEqual([["plan", 33_067]]);
    const over = ev([note(50_400_000, 10)]); // +0.8%
    expect(over.credits.map((c) => [c.kind, c.sats])).toEqual([["plan", 33_600]]);
  });

  it("more than 1% over: the plan gets the quote, the rest is bought cSats", () => {
    const r = ev([note(60_000_000, 10)]); // +20%
    expect(r.status).toBe("settled");
    expect(r.credits.map((c) => [c.intentId, c.kind, c.sats, c.zat])).toEqual([
      [planIntentId(INV), "plan", 33_333, 50_000_000],
      [mainIntentId(INV), "topup", 6_667, 10_000_000],
    ]);
  });

  it("more than 1% under: waits while the quote is open, then credits it all as bought cSats", () => {
    expect(ev([note(40_000_000, 10)]).status).toBe("partial");
    expect(ev([note(40_000_000, 10)]).credits).toEqual([]);
    const r = ev([note(40_000_000, 10)], T0 + 31 * 60_000);
    expect(r.status).toBe("underpaid");
    expect(r.credits.map((c) => [c.intentId, c.kind, c.sats])).toEqual([[mainIntentId(INV), "topup", 26_667]]);
  });

  it("two notes add up", () => {
    const r = ev([note(25_000_000, 12, { txid: "b" }), note(25_000_000, 10, { txid: "c" })]);
    expect(r.credits).toHaveLength(1);
    expect(r.credits[0]).toMatchObject({ kind: "plan", zat: 50_000_000, sats: 33_333 });
    expect(r.credits[0].notes).toHaveLength(2);
  });
});

describe("top-up", () => {
  it("whatever arrives (here twice the quote) is bought cSats at the quote", () => {
    const quote = q("topup", 20);
    const r = evaluateZcashInvoice(quote, [note(100_000_000, 10)], { nowMs: T0 + 60_000, config: CFG, done: none });
    expect(r.status).toBe("settled");
    expect(r.credits.map((c) => [c.kind, c.sats])).toEqual([["topup", 66_667]]); // 1 ZEC = $40
  });

  it("the purchase fee applies to bought cSats only", () => {
    expect(zcashCreditFee({ kind: "topup", sats: 10_000 }, 100)).toEqual({ feeBps: 100, feeSats: 100, netSats: 9_900 });
    expect(zcashCreditFee({ kind: "plan", sats: 10_000 }, 100)).toEqual({ feeBps: 0, feeSats: 0, netSats: 10_000 });
  });
});

describe("idempotency", () => {
  it("nothing already written is credited again", () => {
    const first = ev([note(60_000_000, 10)]);
    expect(first.credits).toHaveLength(2);
    const again = ev([note(60_000_000, 11)], T0 + 6 * 60_000, doneOf(first.credits));
    expect(again.credits).toEqual([]);
    expect(again.status).toBe("settled");
  });

  it("a plan intent written without the main one still reads as settled; an underpaid plan as underpaid", () => {
    expect(ev([note(50_000_000, 10)], T0 + 9 * 60_000, doneOf(ev([note(50_000_000, 10)]).credits)).status).toBe("settled");
    const under = ev([note(40_000_000, 10)], T0 + 31 * 60_000);
    expect(ev([note(40_000_000, 10)], T0 + 40 * 60_000, doneOf(under.credits)).status).toBe("underpaid");
  });

  it("a note after the invoice was settled is its own bought credit, once", () => {
    const first = ev([note(50_000_000, 10)]);
    const notes = [note(50_000_000, 20), note(5_000_000, 10, { txid: "d", at: T0 + 10 * 60_000 })];
    const extra = ev(notes, T0 + 20 * 60_000, doneOf(first.credits));
    expect(extra.credits.map((c) => [c.intentId, c.kind, c.sats])).toEqual([[noteIntentId(INV, notes[1]), "topup", 3_333]]);
    expect(ev(notes, T0 + 21 * 60_000, doneOf([...first.credits, ...extra.credits])).credits).toEqual([]);
  });
});

describe("late payments", () => {
  const late = note(50_000_000, 10, { txid: "e", at: T0 + 45 * 60_000 });

  it("a note first seen after the quote expired needs the current price", () => {
    const r = ev([late], T0 + 60 * 60_000);
    expect(r.needsCurrentPrice).toBe(true);
    expect(r.credits).toEqual([]);
  });

  it("is bought cSats at the lower of the quote and the current price; the plan doesn't start", () => {
    const cheaper = ev([late], T0 + 60 * 60_000, none, 30);
    expect(cheaper.status).toBe("late");
    expect(cheaper.credits.map((c) => [c.kind, c.usdPerZec, c.sats])).toEqual([["topup", 30, 25_000]]);
    const dearer = ev([late], T0 + 60 * 60_000, none, 50);
    expect(dearer.credits.map((c) => [c.usdPerZec, c.sats])).toEqual([[40, 33_333]]);
    expect(ev([late], T0 + 61 * 60_000, doneOf(cheaper.credits)).status).toBe("late");
  });
});
