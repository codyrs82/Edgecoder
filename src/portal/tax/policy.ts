// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Whether an account's payouts need tax info (docs/host-tax-info.md "Gating").
 *
 * HOST_TAX_INFO_REQUIRED (default off) turns the requirement on. HOST_TAX_INFO_ENFORCE_FROM (an ISO
 * date, optional) is the end of the notice period: before it, hosts without tax info see "Add your
 * tax info to keep getting paid" and are still paid; from it (or at once when unset), payouts of an
 * account without a valid form are refused with `tax_info_required`. A W-8 past its expiry (end of
 * the third year after signing) counts as missing. Buyers who never earn are never asked: the
 * banner needs earnings, and only payouts are gated.
 */

import type { TaxProfileRow } from "./store.js";

export interface TaxPolicy {
  required: boolean;
  /** Start of enforcement (ms); null = enforce as soon as required. */
  enforceFromMs: number | null;
}

export function taxPolicyFromConfig(c: { HOST_TAX_INFO_REQUIRED?: boolean; HOST_TAX_INFO_ENFORCE_FROM?: string }): TaxPolicy {
  const raw = (c.HOST_TAX_INFO_ENFORCE_FROM ?? "").trim();
  const ms = raw ? Date.parse(raw) : NaN;
  return { required: Boolean(c.HOST_TAX_INFO_REQUIRED), enforceFromMs: Number.isFinite(ms) ? ms : null };
}

export type TaxProfileState = "valid" | "expired" | "missing";

export function profileState(profile: Pick<TaxProfileRow, "expiresAtMs"> | null, nowMs: number): TaxProfileState {
  if (!profile) return "missing";
  if (profile.expiresAtMs !== null && profile.expiresAtMs < nowMs) return "expired";
  return "valid";
}

/**
 * - not_required: the flag is off;
 * - ok: a valid form is on file;
 * - notice: required, no valid form, still in the notice period (paid, with the banner);
 * - blocked: required, no valid form, enforcement started (payouts refused).
 */
export type TaxGate = { state: "not_required" | "ok" | "notice" | "blocked"; profile: TaxProfileState; enforceFromMs: number | null };

export function taxGate(policy: TaxPolicy, profile: Pick<TaxProfileRow, "expiresAtMs"> | null, nowMs: number): TaxGate {
  const p = profileState(profile, nowMs);
  if (!policy.required) return { state: "not_required", profile: p, enforceFromMs: policy.enforceFromMs };
  if (p === "valid") return { state: "ok", profile: p, enforceFromMs: policy.enforceFromMs };
  const inNotice = policy.enforceFromMs !== null && nowMs < policy.enforceFromMs;
  return { state: inNotice ? "notice" : "blocked", profile: p, enforceFromMs: policy.enforceFromMs };
}

export const TAX_INFO_URL = "/portal/settings/tax";

/** The refusal body for a payout of a blocked account. */
export function taxInfoRequiredBody(gate: TaxGate) {
  return {
    ok: false,
    code: "tax_info_required",
    detail:
      gate.profile === "expired"
        ? "Your tax form has expired. Add your tax info again (Settings > Tax info) to keep getting paid. Your earnings are kept."
        : "Add your tax info (Settings > Tax info) to keep getting paid. Your earnings are kept until you do.",
    url: TAX_INFO_URL
  };
}
