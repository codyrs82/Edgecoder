// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * ZEC/USD and BTC/USD at the same moment, each the median of at least two agreeing public sources
 * (the rate oracle's fetchQuotes and agreeingMedian, src/economy/rate-oracle.ts). A Zcash quote is
 * refused when either side has fewer than `minSources` agreeing quotes. Prices are reused for
 * `cacheMs` so a burst of invoices doesn't hit the exchanges once each.
 */

import { agreeingMedian, DEFAULT_BTC_USD_SOURCES, fetchQuotes, undiciJsonFetcher, type JsonFetcher, type JsonNumberSource } from "./rate-oracle.js";
import { DEFAULT_ZEC_USD_SOURCES } from "./zcash-payments.js";

export interface ZcashPrices {
  usdPerZec: number;
  btcUsd: number;
  atMs: number;
  zecSources: string[];
  btcSources: string[];
}

export interface ZcashPriceOptions {
  zecSources?: JsonNumberSource[];
  btcSources?: JsonNumberSource[];
  fetcher?: JsonFetcher;
  minSources?: number;
  maxSpreadPct?: number;
  cacheMs?: number;
  now?: () => number;
}

/** ZCASH_PRICE_SOURCES_JSON: [{ name, url, path }, ...] replaces the default ZEC/USD sources. */
export function zecSourcesFromJson(raw: string | undefined, warn?: (msg: string) => void): JsonNumberSource[] {
  if (!raw?.trim()) return DEFAULT_ZEC_USD_SOURCES;
  try {
    const list = JSON.parse(raw) as JsonNumberSource[];
    if (!Array.isArray(list) || list.length < 2 || !list.every((s) => s && typeof s.name === "string" && typeof s.url === "string" && /^https:\/\//.test(s.url) && typeof s.path === "string")) throw new Error("need two or more { name, url (https), path }");
    return list.map((s) => ({ name: s.name, url: s.url, path: s.path }));
  } catch (err) {
    warn?.(`ZCASH_PRICE_SOURCES_JSON ignored (${(err as Error).message.slice(0, 120)}); using the default ZEC/USD sources`);
    return DEFAULT_ZEC_USD_SOURCES;
  }
}

export function createZcashPriceFeed(opts: ZcashPriceOptions = {}): () => Promise<ZcashPrices | null> {
  const fetcher = opts.fetcher ?? undiciJsonFetcher(8_000);
  const now = opts.now ?? Date.now;
  const minSources = Math.max(2, opts.minSources ?? 2);
  const spread = opts.maxSpreadPct ?? 5;
  const cacheMs = opts.cacheMs ?? 60_000;
  let cached: ZcashPrices | null = null;
  return async () => {
    if (cached && now() - cached.atMs < cacheMs) return cached;
    const [zq, bq] = await Promise.all([fetchQuotes(opts.zecSources ?? DEFAULT_ZEC_USD_SOURCES, fetcher), fetchQuotes(opts.btcSources ?? DEFAULT_BTC_USD_SOURCES, fetcher)]);
    const zec = agreeingMedian(zq, spread, minSources);
    const btc = agreeingMedian(bq, spread, minSources);
    if (!zec.value || !btc.value) return null;
    const names = (qs: typeof zq) => qs.filter((q) => q.ok && q.outlier === false).map((q) => q.name);
    cached = { usdPerZec: zec.value, btcUsd: btc.value, atMs: now(), zecSources: names(zec.quotes), btcSources: names(btc.quotes) };
    return cached;
  };
}
