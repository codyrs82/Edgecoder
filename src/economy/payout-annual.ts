// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Paid payouts per calendar year (UTC), in sats and USD, for host tax reporting
 * (docs/host-tax-info.md): GET /economy/payouts/annual, read by the portal's earnings statement and
 * its admin 1099 export.
 *
 * Payout rows don't carry a price, so each is priced at the BTC/USD of the latest rate epoch
 * created at or before the payout settled (the price the network was using then). A payout with no
 * earlier epoch on record has `btcUsd: null` and is counted as unpriced, never guessed.
 */

export interface AnnualPayoutRow {
  payoutId: string;
  accountId: string;
  kind: string;
  amountMsat: number;
  settledAtMs: number;
  btcUsd: number | null;
}

export interface AnnualPayoutLine {
  payoutId: string;
  settledAtMs: number;
  sats: number;
  btcUsd: number | null;
  usd: number | null;
  kind: string;
}

export interface AnnualAccountTotal {
  accountId: string;
  payouts: number;
  sats: number;
  usd: number;
  unpricedPayouts: number;
}

export function yearRangeMs(year: number): { fromMs: number; toMs: number } {
  return { fromMs: Date.UTC(year, 0, 1), toMs: Date.UTC(year + 1, 0, 1) };
}

/** USD of `sats` at `btcUsd` dollars per bitcoin, to the cent. */
export function satsToUsd(sats: number, btcUsd: number): number {
  return Math.round(((sats * btcUsd) / 1e8) * 100) / 100;
}

export function toLine(r: AnnualPayoutRow): AnnualPayoutLine {
  const sats = Math.floor(r.amountMsat / 1000);
  const priced = r.btcUsd !== null && Number.isFinite(r.btcUsd) && r.btcUsd > 0;
  return { payoutId: r.payoutId, settledAtMs: r.settledAtMs, sats, btcUsd: priced ? r.btcUsd : null, usd: priced ? satsToUsd(sats, r.btcUsd!) : null, kind: r.kind };
}

/** Per account: count, sats, USD of the priced payouts, and how many had no price. */
export function annualTotals(rows: AnnualPayoutRow[]): AnnualAccountTotal[] {
  const by = new Map<string, AnnualAccountTotal>();
  for (const r of rows) {
    const t = by.get(r.accountId) ?? { accountId: r.accountId, payouts: 0, sats: 0, usd: 0, unpricedPayouts: 0 };
    const line = toLine(r);
    t.payouts += 1;
    t.sats += line.sats;
    if (line.usd === null) t.unpricedPayouts += 1;
    else t.usd = Math.round((t.usd + line.usd) * 100) / 100;
    by.set(r.accountId, t);
  }
  return [...by.values()].sort((a, b) => a.accountId.localeCompare(b.accountId));
}

/** The latest epoch price at or before `atMs` (epochs in any order), or null. */
export function priceAt(epochs: Array<{ createdAtMs: number; btcUsd: number }>, atMs: number): number | null {
  let best: { createdAtMs: number; btcUsd: number } | null = null;
  for (const e of epochs) if (e.createdAtMs <= atMs && (!best || e.createdAtMs > best.createdAtMs)) best = e;
  return best ? best.btcUsd : null;
}
