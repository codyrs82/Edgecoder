// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Cost-plus pricing for cloud models (src/cloud-host/catalog.ts): a call on a model a cloud host
 * forwards to a hosted API is priced per token at the provider's USD price plus a margin, instead
 * of the size bands every other model call uses (job-pricing.ts TOKEN_PRICE_USD_PER_M).
 *
 *   price per token (USD) = provider price × (1 + margin)            input, cached input, output
 *   cost (msat)           = ceil(Σ tokens × price  / btcUsd × 1e11)  at the BTC/USD of the rate epoch
 *
 * It plugs into the existing formula as the token price (job-pricing.ts inferenceCostMsat `price`):
 * reserve, settlement and the 95/5 split (splitJobCost, NETWORK_FEE_BPS) are unchanged. A call
 * with its own price has no power floor (a cloud host draws no power per call), so the token price
 * is the whole cost. USD is converted at settlement with the latest rate epoch's BTC/USD, so a BTC move
 * reprices the next call on its own: nothing is cached in sats.
 *
 * Never below cost: the margin is at least what keeps the host's share (after the network fee)
 * at or above the provider's cost, (1 + margin) × (1 − fee) ≥ 1, and token costs are rounded up.
 * The margin is CLOUD_MARGIN_PCT on the coordinator (default 30 %).
 *
 * A shared cloud model (catalog `shared`: ordinary machines serve it too, e.g. muse-glimmer-1.5:30b)
 * has one price whoever serves it, the higher of its size band (tokenPriceUsdPerM, what a machine
 * needs) and the provider's cost plus margin, per token kind. A cached prompt token is priced like
 * any prompt token in the band (machines have no cache discount), so it is the higher of the band's
 * input and the cost-plus cached price.
 */
import { tokenPriceUsdPerM, type TokenPrice } from "./job-pricing.js";
import { cloudModelSpec, type CloudModelSpec } from "../cloud-host/catalog.js";

export const DEFAULT_CLOUD_MARGIN_PCT = 30;

/** A model's own price: every token kind set; `powerFloor` only on a shared model. */
export type OwnPrice = Required<Omit<TokenPrice, "powerFloor">> & Pick<TokenPrice, "powerFloor">;

/** The smallest margin (fraction) at which the host's share after a `feeBps` fee still covers the provider's cost. */
export function minCloudMargin(feeBps: number): number {
  const fee = Math.max(0, Math.min(9_999, feeBps)) / 10_000;
  return fee / (1 - fee);
}

/** The margin used (fraction): the configured percentage, never below minCloudMargin. */
export function effectiveCloudMargin(marginPct: number, feeBps: number): number {
  const m = Number.isFinite(marginPct) && marginPct > 0 ? marginPct / 100 : 0;
  return Math.max(m, minCloudMargin(feeBps));
}

/** A cloud model's price to the buyer, USD per million tokens. */
export function costPlusPrice(spec: Pick<CloudModelSpec, "usdPerM">, margin: number): OwnPrice {
  const k = 1 + Math.max(0, margin);
  // Rounded up at 1e-9 USD/M so a float error can never land a hair under cost.
  const up = (usd: number) => Math.ceil(usd * k * 1e9) / 1e9;
  return { input: up(spec.usdPerM.input), cachedInput: up(spec.usdPerM.cachedInput), output: up(spec.usdPerM.output) };
}

let config = { marginPct: DEFAULT_CLOUD_MARGIN_PCT, feeBps: 500 };

/** The coordinator's margin and network fee (CLOUD_MARGIN_PCT, NETWORK_FEE_BPS), set at start. */
export function configureCloudPricing(c: { marginPct: number; feeBps: number }): void {
  config = { marginPct: c.marginPct, feeBps: c.feeBps };
}

/**
 * The model's own token price when it is a cloud model (cost plus margin), else undefined: the
 * caller then prices it by size (job-pricing.ts tokenPriceUsdPerM).
 */
export function modelTokenPrice(model: string | undefined | null): OwnPrice | undefined {
  const spec = cloudModelSpec(model);
  if (!spec) return undefined;
  const cost = costPlusPrice(spec, effectiveCloudMargin(config.marginPct, config.feeBps));
  return spec.shared ? sharedModelPrice(cost, spec.paramsB) : cost;
}

/** A shared cloud model's price: per token kind, the higher of the size band and the cost-plus price. */
export function sharedModelPrice(costPlus: OwnPrice, paramsB: number): OwnPrice {
  const band = tokenPriceUsdPerM(paramsB);
  // powerFloor: a machine serving it keeps the power floor every local model has (job-pricing.ts).
  return { input: Math.max(band.input, costPlus.input), cachedInput: Math.max(band.input, costPlus.cachedInput), output: Math.max(band.output, costPlus.output), powerFloor: true };
}
