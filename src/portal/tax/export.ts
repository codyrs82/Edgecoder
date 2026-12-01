// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * 1099 reporting support (docs/host-tax-info.md "1099 export"): one row per US payee (or payee with
 * no form on file) paid in a calendar year, for whoever prepares the 1099s. Not e-filing.
 *
 * Amounts come from the coordinator's payouts (GET /economy/payouts/annual): every paid payout's
 * sats in the year (UTC), each converted to USD at the BTC/USD of the rate epoch in force when it
 * settled. Payouts with no rate epoch on record are counted in `unpriced_payouts` and left out of
 * the USD total, so the preparer can see what to price by hand.
 *
 * Thresholds: the $600 flag the owner asked for, and the statutory 1099-NEC/MISC threshold for the
 * year ($600 through 2025; $2,000 for payments from 2026 under Pub. L. 119-21). Which form (1099-NEC
 * or 1099-K) applies is a question for counsel (docs/host-tax-info.md).
 */

import { TAX_FORM_LABELS, formatTin, type SealedTaxDetails } from "./validation.js";
import type { TaxProfileWithSealed } from "./store.js";
import type { TaxSealer } from "./seal.js";

/** One account's payouts in a year, from the coordinator. */
export interface AnnualPayoutTotal {
  accountId: string;
  payouts: number;
  sats: number;
  usd: number;
  unpricedPayouts: number;
}

export const OWNER_FLAG_THRESHOLD_USD = 600;

/** 1099-NEC/MISC reporting threshold for payments made in `year`. */
export function reportingThresholdUsd(year: number): number {
  return year >= 2026 ? 2000 : 600;
}

export const roundUsd = (usd: number) => Math.round(usd * 100) / 100;

const yearEndMs = (year: number) => Date.UTC(year + 1, 0, 1) - 1;

/** The form that covered the year: the latest signed by its end, else the first signed after. */
export function profileForYear(profiles: TaxProfileWithSealed[], year: number): TaxProfileWithSealed | null {
  const sorted = [...profiles].sort((a, b) => a.createdAtMs - b.createdAtMs);
  const end = yearEndMs(year);
  const before = sorted.filter((p) => p.createdAtMs <= end);
  return before.at(-1) ?? sorted[0] ?? null;
}

export const EXPORT_COLUMNS = [
  "tax_year",
  "account_id",
  "status",
  "form",
  "form_version",
  "signed_at_utc",
  "entity_type",
  "legal_name",
  "business_name",
  "tin_type",
  "tin",
  "address_line1",
  "address_line2",
  "city",
  "state",
  "zip",
  "country",
  "payouts",
  "total_sats",
  "total_usd",
  "unpriced_payouts",
  "over_600",
  "reporting_threshold_usd",
  "meets_reporting_threshold",
  "account_deleted"
] as const;

export interface ExportSummary {
  year: number;
  rows: number;
  usPayees: number;
  missingForms: number;
  foreignPayees: number;
  over600: number;
  meetsThreshold: number;
  unsealable: number;
}

/** CSV cell: quoted, with a leading formula character neutralised (=, +, -, @, tab, CR). */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

/**
 * Build the CSV. Decrypts each payee's sealed form (the only place TINs are opened). Foreign payees
 * (W-8) are counted but not listed: they get no 1099.
 */
export function build1099Export(input: { year: number; totals: AnnualPayoutTotal[]; profiles: TaxProfileWithSealed[]; sealer: TaxSealer }): { csv: string; summary: ExportSummary } {
  const byUser = new Map<string, TaxProfileWithSealed[]>();
  for (const p of input.profiles) (byUser.get(p.userId) ?? byUser.set(p.userId, []).get(p.userId)!).push(p);
  const threshold = reportingThresholdUsd(input.year);
  const summary: ExportSummary = { year: input.year, rows: 0, usPayees: 0, missingForms: 0, foreignPayees: 0, over600: 0, meetsThreshold: 0, unsealable: 0 };
  const lines = [EXPORT_COLUMNS.join(",")];
  for (const t of [...input.totals].sort((a, b) => a.accountId.localeCompare(b.accountId))) {
    if (!t.accountId.startsWith("acct-") || t.payouts <= 0) continue;
    const userId = t.accountId.slice(5);
    const profile = profileForYear(byUser.get(userId) ?? [], input.year);
    if (profile && !profile.usPerson) {
      summary.foreignPayees += 1;
      continue;
    }
    let details: SealedTaxDetails | null = null;
    if (profile) {
      details = input.sealer.open(profile.sealedDetails, { profileId: profile.profileId, userId: profile.userId });
      if (!details) summary.unsealable += 1;
    }
    const usd = roundUsd(t.usd);
    const status = !profile ? "missing_form" : !details ? "form_unreadable" : "w9";
    if (status === "w9") summary.usPayees += 1;
    else summary.missingForms += 1;
    if (usd >= OWNER_FLAG_THRESHOLD_USD) summary.over600 += 1;
    if (usd >= threshold) summary.meetsThreshold += 1;
    const a = details?.address;
    const row = [
      input.year,
      t.accountId,
      status,
      profile ? TAX_FORM_LABELS[profile.formType] : "",
      profile?.formVersion ?? "",
      profile ? new Date(profile.signedAtMs).toISOString() : "",
      profile?.entityType ?? "",
      details?.legalName ?? "",
      details?.businessName ?? "",
      details ? details.tinKind.toUpperCase() : "",
      details && details.tin ? formatTin(details.tinKind, details.tin) : "",
      a?.line1 ?? "",
      a?.line2 ?? "",
      a?.city ?? "",
      a?.region ?? "",
      a?.postalCode ?? "",
      a?.country ?? "",
      t.payouts,
      t.sats,
      usd.toFixed(2),
      t.unpricedPayouts,
      usd >= OWNER_FLAG_THRESHOLD_USD ? "yes" : "no",
      threshold,
      usd >= threshold ? "yes" : "no",
      profile?.accountDeletedAtMs ? "yes" : "no"
    ];
    lines.push(row.map(csvCell).join(","));
    summary.rows += 1;
  }
  return { csv: `${lines.join("\r\n")}\r\n`, summary };
}
