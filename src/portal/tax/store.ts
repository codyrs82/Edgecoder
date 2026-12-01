// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * portal_tax_profiles (docs/host-tax-info.md, docs/database-migrations.md): one row per tax form a
 * host submitted. A new submission supersedes the previous one; superseded rows are kept (they are
 * the signed record for the years they covered). Plaintext columns are only what payout gating and
 * the export need to pick rows (form, US person, entity type, country, TIN kind and last 4); the
 * names, address and full TINs are in `sealed_details` (src/portal/tax/seal.ts, TAX_INFO_KEY).
 *
 * Retention: IRS records are kept 7 years. A row is kept while the account is open and its form
 * is current; a superseded row, and every row of a deleted account, gets `retain_until_ms` 7 years
 * on and is removed by sweepExpiredTaxProfiles. Account deletion (PortalStore.deleteUserAccount)
 * does not delete these rows: it marks them (account_deleted_at_ms) and the portal_users row with
 * the email goes, so what is left is the sealed form under the random user id, which the payout
 * ledger keeps too (acct-<userId>).
 */

import type { Pool } from "pg";
import type { TaxFormType, TaxSubmission, TinKind } from "./validation.js";

type Queryable = Pick<Pool, "query">;

export const TAX_RETENTION_YEARS = 7;

/** `atMs` plus 7 calendar years (UTC). */
export function retainUntilMs(atMs: number): number {
  const d = new Date(atMs);
  d.setUTCFullYear(d.getUTCFullYear() + TAX_RETENTION_YEARS);
  return d.getTime();
}

export const TAX_PROFILES_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS portal_tax_profiles (
     profile_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, form_type TEXT NOT NULL, form_version TEXT NOT NULL,
     us_person BOOLEAN NOT NULL, entity_type TEXT NOT NULL, tax_country TEXT NOT NULL, tin_kind TEXT NOT NULL,
     tin_last4 TEXT, sealed_details TEXT NOT NULL, signed_at_ms BIGINT NOT NULL, signature_ip_hash TEXT NOT NULL,
     expires_at_ms BIGINT, superseded_at_ms BIGINT, account_deleted_at_ms BIGINT, retain_until_ms BIGINT,
     created_at_ms BIGINT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS portal_tax_profiles_user_idx ON portal_tax_profiles (user_id, created_at_ms DESC)`
];

/** The statement PortalStore.deleteUserAccount runs inside its transaction ($1 user id, $2 now, $3 retain until). */
export const TAX_PROFILES_DETACH_SQL = `UPDATE portal_tax_profiles SET account_deleted_at_ms = $2, retain_until_ms = GREATEST(COALESCE(retain_until_ms, 0), $3) WHERE user_id = $1 AND account_deleted_at_ms IS NULL`;

export async function migrateTaxProfiles(pool: Queryable): Promise<void> {
  for (const sql of TAX_PROFILES_SCHEMA_SQL) await pool.query(sql);
}

/** A stored form without its sealed details. */
export interface TaxProfileRow {
  profileId: string;
  userId: string;
  formType: TaxFormType;
  formVersion: string;
  usPerson: boolean;
  entityType: string;
  taxCountry: string;
  tinKind: TinKind;
  tinLast4: string | null;
  signedAtMs: number;
  expiresAtMs: number | null;
  supersededAtMs: number | null;
  accountDeletedAtMs: number | null;
  retainUntilMs: number | null;
  createdAtMs: number;
}

export type TaxProfileWithSealed = TaxProfileRow & { sealedDetails: string };

const COLS = `profile_id, user_id, form_type, form_version, us_person, entity_type, tax_country, tin_kind, tin_last4, signed_at_ms, expires_at_ms, superseded_at_ms, account_deleted_at_ms, retain_until_ms, created_at_ms`;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

function fromRow(r: Record<string, unknown>): TaxProfileRow {
  return {
    profileId: String(r.profile_id),
    userId: String(r.user_id),
    formType: String(r.form_type) as TaxFormType,
    formVersion: String(r.form_version),
    usPerson: Boolean(r.us_person),
    entityType: String(r.entity_type),
    taxCountry: String(r.tax_country),
    tinKind: String(r.tin_kind) as TinKind,
    tinLast4: r.tin_last4 === null || r.tin_last4 === undefined ? null : String(r.tin_last4),
    signedAtMs: Number(r.signed_at_ms),
    expiresAtMs: num(r.expires_at_ms),
    supersededAtMs: num(r.superseded_at_ms),
    accountDeletedAtMs: num(r.account_deleted_at_ms),
    retainUntilMs: num(r.retain_until_ms),
    createdAtMs: Number(r.created_at_ms)
  };
}

export interface TaxProfileStore {
  insertProfile(input: { profileId: string; userId: string; submission: TaxSubmission; sealedDetails: string; signedAtMs: number; signatureIpHash: string; expiresAtMs: number | null }): Promise<void>;
  currentProfile(userId: string): Promise<TaxProfileWithSealed | null>;
  /** Every row (including superseded and deleted accounts' rows), with sealed details, for the export. */
  listAllProfiles(): Promise<TaxProfileWithSealed[]>;
  sweepExpired(nowMs: number): Promise<number>;
}

export class PgTaxProfileStore implements TaxProfileStore {
  constructor(private readonly pool: Queryable) {}

  async insertProfile(input: Parameters<TaxProfileStore["insertProfile"]>[0]): Promise<void> {
    const now = input.signedAtMs;
    // The previous form stays as the signed record for the period it covered, for 7 years.
    await this.pool.query(`UPDATE portal_tax_profiles SET superseded_at_ms = $2, retain_until_ms = GREATEST(COALESCE(retain_until_ms, 0), $3) WHERE user_id = $1 AND superseded_at_ms IS NULL`, [
      input.userId,
      now,
      retainUntilMs(now)
    ]);
    const s = input.submission;
    await this.pool.query(
      `INSERT INTO portal_tax_profiles (profile_id, user_id, form_type, form_version, us_person, entity_type, tax_country, tin_kind, tin_last4, sealed_details, signed_at_ms, signature_ip_hash, expires_at_ms, created_at_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [input.profileId, input.userId, s.formType, s.formVersion, s.usPerson, s.entityType, s.taxCountry, s.tinKind, s.tinLast4, input.sealedDetails, now, input.signatureIpHash, input.expiresAtMs, now]
    );
  }

  async currentProfile(userId: string): Promise<TaxProfileWithSealed | null> {
    const r = await this.pool.query(
      `SELECT ${COLS}, sealed_details FROM portal_tax_profiles WHERE user_id = $1 AND superseded_at_ms IS NULL AND account_deleted_at_ms IS NULL ORDER BY created_at_ms DESC LIMIT 1`,
      [userId]
    );
    const row = r.rows[0] as Record<string, unknown> | undefined;
    return row ? { ...fromRow(row), sealedDetails: String(row.sealed_details) } : null;
  }

  async listAllProfiles(): Promise<TaxProfileWithSealed[]> {
    const r = await this.pool.query(`SELECT ${COLS}, sealed_details FROM portal_tax_profiles ORDER BY user_id, created_at_ms`);
    return (r.rows as Array<Record<string, unknown>>).map((row) => ({ ...fromRow(row), sealedDetails: String(row.sealed_details) }));
  }

  async sweepExpired(nowMs: number): Promise<number> {
    const r = await this.pool.query(`DELETE FROM portal_tax_profiles WHERE retain_until_ms IS NOT NULL AND retain_until_ms < $1`, [nowMs]);
    return Number(r.rowCount ?? 0);
  }
}

/** In-memory store with the same rules, for tests and a portal without Postgres. */
export class MemoryTaxProfileStore implements TaxProfileStore {
  readonly rows: Array<TaxProfileWithSealed & { signatureIpHash: string }> = [];

  async insertProfile(input: Parameters<TaxProfileStore["insertProfile"]>[0]): Promise<void> {
    const now = input.signedAtMs;
    for (const r of this.rows) {
      if (r.userId === input.userId && r.supersededAtMs === null) {
        r.supersededAtMs = now;
        r.retainUntilMs = Math.max(r.retainUntilMs ?? 0, retainUntilMs(now));
      }
    }
    const s = input.submission;
    this.rows.push({
      profileId: input.profileId,
      userId: input.userId,
      formType: s.formType,
      formVersion: s.formVersion,
      usPerson: s.usPerson,
      entityType: s.entityType,
      taxCountry: s.taxCountry,
      tinKind: s.tinKind,
      tinLast4: s.tinLast4,
      signedAtMs: now,
      expiresAtMs: input.expiresAtMs,
      supersededAtMs: null,
      accountDeletedAtMs: null,
      retainUntilMs: null,
      createdAtMs: now,
      sealedDetails: input.sealedDetails,
      signatureIpHash: input.signatureIpHash
    });
  }

  async currentProfile(userId: string): Promise<TaxProfileWithSealed | null> {
    const list = this.rows.filter((r) => r.userId === userId && r.supersededAtMs === null && r.accountDeletedAtMs === null);
    const r = list.sort((a, b) => b.createdAtMs - a.createdAtMs)[0];
    return r ? { ...r } : null;
  }

  async listAllProfiles(): Promise<TaxProfileWithSealed[]> {
    return this.rows.map((r) => ({ ...r }));
  }

  /** Same as TAX_PROFILES_DETACH_SQL. */
  detachForDeletion(userId: string, nowMs: number): number {
    let n = 0;
    for (const r of this.rows) {
      if (r.userId !== userId || r.accountDeletedAtMs !== null) continue;
      r.accountDeletedAtMs = nowMs;
      r.retainUntilMs = Math.max(r.retainUntilMs ?? 0, retainUntilMs(nowMs));
      n++;
    }
    return n;
  }

  async sweepExpired(nowMs: number): Promise<number> {
    const before = this.rows.length;
    const kept = this.rows.filter((r) => !(r.retainUntilMs !== null && r.retainUntilMs < nowMs));
    this.rows.splice(0, this.rows.length, ...kept);
    return before - kept.length;
  }
}
