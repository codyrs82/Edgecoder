// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { ACCOUNT_DELETION_KEY_PREFIX } from "./account-admin.js";
import { moduleLogger } from "../common/logger.js";

const logger = moduleLogger("portal-account-deletion");

/*
 * Self-serve account deletion (Settings > Profile on the web, Account in the Mac app, Settings on
 * the iPhone). docs/account-deletion.md has the user-facing description.
 *
 * 1. Re-authentication: the password, a passkey, or a one-time code emailed to the account address.
 * 2. Schedule: the account's other sessions are signed out, its API keys revoked, and the deletion
 *    runs after a 7-day grace period. An email carries a cancel link; signing in during the grace
 *    period shows a banner with "Cancel deletion".
 * 3. Run (every portal machine ticks; one claims each due account with a lease): wait while a
 *    payout is in flight, then destroy the cloud workspaces, unenroll the machines, take the email
 *    off the credit account on the coordinators, and delete every portal row of the account in one
 *    transaction (USER_DELETE_PLAN, account-admin.ts). The audit entry names the account only by a
 *    hash of its id. Every step is safe to repeat, so a run cut short is simply run again.
 *
 * State: one keyed row per account in portal_onboarding, `acctdel:<userId>` (no schema change),
 * written with the row version as a compare-and-set, so two portal machines cannot both claim a
 * run or both change the schedule. The final transaction deletes the row with the account.
 */

export const DAY_MS = 86_400_000;
export const DELETION_GRACE_MS = 7 * DAY_MS;
export const DELETION_CODE_TTL_MS = 10 * 60_000;
const CODE_RESEND_MS = 60_000;
const MAX_CODE_ATTEMPTS = 5;
/** Password attempts per window on the deletion route (it already needs a signed-in session). */
const MAX_PASSWORD_FAILURES = 5;
const PASSWORD_WINDOW_MS = 15 * 60_000;
/** A claimed run is someone else's for this long. */
export const DELETION_LEASE_MS = 15 * 60_000;
/** A run that waits (payout in flight, coordinators not answering) tries again after this. */
export const DELETION_RETRY_MS = 60 * 60_000;
/**
 * After this long past the grace period, a run waiting on the coordinators goes ahead anyway (and
 * logs an error for the operators): a payout stuck for weeks must not keep an account forever.
 */
export const DELETION_MAX_WAIT_MS = 14 * DAY_MS;
export const DELETION_TICK_MS = 5 * 60_000;

export type ReauthMethod = "password" | "passkey" | "email_code";

export interface DeletionState {
  code?: { hash: string; expiresAtMs: number; attempts: number; sentAtMs: number };
  passwordFailures?: { count: number; sinceMs: number };
  scheduled?: { requestedAtMs: number; executeAfterMs: number; via: ReauthMethod; cancelHash: string };
  run?: { by: string; leaseUntilMs: number; attempts: number; started: boolean; nextTryAtMs?: number; lastError?: string };
}

export interface DeletionRows {
  getKeyedRow(key: string): Promise<{ state: unknown; version: number } | null>;
  compareAndSetKeyedRow(key: string, expectedVersion: number | null, state: unknown, nowMs: number): Promise<number | null>;
  listKeyedRows(prefix: string, limit?: number): Promise<Array<{ key: string; state: unknown; version: number }>>;
  deleteKeyedRow(key: string): Promise<void>;
}

export interface DeletionJob {
  userId: string;
  requestedAtMs: number;
  executeAfterMs: number;
  via: ReauthMethod;
  /** Past DELETION_MAX_WAIT_MS: go ahead even if the coordinators say wait. */
  overdue: boolean;
}

/** done: the account is gone. wait: try again later (nothing destructive happened yet, or it is safe to repeat). */
export type ExecuteResult = { done: true } | { wait: string };

export interface AccountDeletionDeps {
  rows: DeletionRows;
  /** Runs one account's deletion. `markStarted` is called before the first destructive step (cancel is refused after it). */
  execute: (job: DeletionJob, markStarted: () => Promise<boolean>) => Promise<ExecuteResult>;
  /** This portal machine (FLY_MACHINE_ID, hostname): who holds a run's lease. */
  instanceId: string;
  now?: () => number;
  graceMs?: number;
}

const key = (userId: string) => `${ACCOUNT_DELETION_KEY_PREFIX}${userId}`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function eq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function normalize(raw: unknown): DeletionState {
  return raw && typeof raw === "object" ? (raw as DeletionState) : {};
}

export interface DeletionStatus {
  requestedAtMs: number;
  executeAfterMs: number;
  /** The run began destroying things: cancelling is no longer possible. */
  started: boolean;
}

export class AccountDeletion {
  private readonly now: () => number;
  private readonly graceMs: number;
  private ticking = false;

  constructor(private readonly d: AccountDeletionDeps) {
    this.now = d.now ?? Date.now;
    this.graceMs = d.graceMs ?? DELETION_GRACE_MS;
  }

  /** Read-modify-write with the row version; retried on a conflict. `fn` returns whether to write. */
  private async mutate<T>(userId: string, fn: (s: DeletionState, exists: boolean) => { write: boolean; result: T }): Promise<T> {
    for (let i = 0; i < 6; i++) {
      const row = await this.d.rows.getKeyedRow(key(userId));
      const state = structuredClone(normalize(row?.state));
      const { write, result } = fn(state, !!row);
      if (!write) return result;
      if ((await this.d.rows.compareAndSetKeyedRow(key(userId), row ? row.version : null, state, this.now())) !== null) return result;
    }
    throw new Error("account_deletion_conflict");
  }

  async status(userId: string): Promise<DeletionStatus | null> {
    const s = normalize((await this.d.rows.getKeyedRow(key(userId)))?.state);
    return s.scheduled ? { requestedAtMs: s.scheduled.requestedAtMs, executeAfterMs: s.scheduled.executeAfterMs, started: !!s.run?.started } : null;
  }

  // ── Re-authentication: the emailed code, and password attempts ──

  /** A new 6-digit code (the caller emails it). Refused within a minute of the last one. */
  async issueCode(userId: string): Promise<{ ok: true; code: string } | { ok: false; error: "code_recently_sent" }> {
    const now = this.now();
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    return this.mutate<{ ok: true; code: string } | { ok: false; error: "code_recently_sent" }>(userId, (s) => {
      if (s.code && now - s.code.sentAtMs < CODE_RESEND_MS) return { write: false, result: { ok: false as const, error: "code_recently_sent" as const } };
      s.code = { hash: sha(`code:${userId}:${code}`), expiresAtMs: now + DELETION_CODE_TTL_MS, attempts: 0, sentAtMs: now };
      return { write: true, result: { ok: true as const, code } };
    });
  }

  /** Checks (and on success uses up) the emailed code. Five wrong tries end it. */
  async checkCode(userId: string, code: string): Promise<boolean> {
    const now = this.now();
    const h = sha(`code:${userId}:${code.trim()}`);
    return this.mutate(userId, (s) => {
      const c = s.code;
      if (!c || c.expiresAtMs <= now || c.attempts >= MAX_CODE_ATTEMPTS) return { write: false, result: false };
      if (eq(c.hash, h)) {
        delete s.code;
        return { write: true, result: true };
      }
      c.attempts += 1;
      return { write: true, result: false };
    });
  }

  /** Whether another password try is allowed now. */
  async passwordAllowed(userId: string): Promise<boolean> {
    const s = normalize((await this.d.rows.getKeyedRow(key(userId)))?.state);
    const f = s.passwordFailures;
    return !f || this.now() - f.sinceMs > PASSWORD_WINDOW_MS || f.count < MAX_PASSWORD_FAILURES;
  }

  async recordPasswordFailure(userId: string): Promise<void> {
    const now = this.now();
    await this.mutate(userId, (s) => {
      const f = s.passwordFailures;
      s.passwordFailures = !f || now - f.sinceMs > PASSWORD_WINDOW_MS ? { count: 1, sinceMs: now } : { count: f.count + 1, sinceMs: f.sinceMs };
      return { write: true, result: undefined };
    });
  }

  // ── Schedule and cancel ──

  /**
   * Schedules the deletion (re-authentication already checked). Returns the cancel token for the
   * email; an account already scheduled keeps its date and gets no new token.
   */
  async schedule(userId: string, via: ReauthMethod): Promise<{ executeAfterMs: number; cancelToken: string | null; already: boolean }> {
    const now = this.now();
    const secret = randomBytes(24).toString("base64url");
    const cancelToken = `${userId}.${secret}`;
    return this.mutate<{ executeAfterMs: number; cancelToken: string | null; already: boolean }>(userId, (s) => {
      if (s.scheduled) return { write: false, result: { executeAfterMs: s.scheduled.executeAfterMs, cancelToken: null, already: true } };
      s.scheduled = { requestedAtMs: now, executeAfterMs: now + this.graceMs, via, cancelHash: sha(`cancel:${secret}`) };
      delete s.run;
      delete s.passwordFailures;
      return { write: true, result: { executeAfterMs: now + this.graceMs, cancelToken, already: false } };
    });
  }

  /** Cancels a scheduled deletion, unless its run already began destroying things. */
  async cancel(userId: string): Promise<"cancelled" | "not_scheduled" | "in_progress"> {
    const now = this.now();
    return this.mutate(userId, (s) => {
      if (!s.scheduled) return { write: false, result: "not_scheduled" as const };
      if (s.run && (s.run.started || s.run.leaseUntilMs > now)) return { write: false, result: "in_progress" as const };
      delete s.scheduled;
      delete s.run;
      return { write: true, result: "cancelled" as const };
    });
  }

  /** The emailed cancel link (`<userId>.<secret>`). Returns the account, or why not. */
  async cancelByToken(token: string): Promise<{ ok: true; userId: string } | { ok: false; error: "link_invalid" | "in_progress" }> {
    const dot = token.lastIndexOf(".");
    if (dot <= 0) return { ok: false, error: "link_invalid" };
    const userId = token.slice(0, dot);
    const h = sha(`cancel:${token.slice(dot + 1)}`);
    const s = normalize((await this.d.rows.getKeyedRow(key(userId)))?.state);
    if (!s.scheduled || !eq(s.scheduled.cancelHash, h)) return { ok: false, error: "link_invalid" };
    const r = await this.cancel(userId);
    if (r === "in_progress") return { ok: false, error: "in_progress" };
    return r === "cancelled" ? { ok: true, userId } : { ok: false, error: "link_invalid" };
  }

  // ── The run ──

  /** Accounts whose grace period is over and that no live lease holds. */
  async due(limit = 200): Promise<string[]> {
    const now = this.now();
    const out: string[] = [];
    for (const r of await this.d.rows.listKeyedRows(ACCOUNT_DELETION_KEY_PREFIX, 5000)) {
      const s = normalize(r.state);
      if (!s.scheduled || s.scheduled.executeAfterMs > now) continue;
      if (s.run && s.run.leaseUntilMs > now) continue;
      if (s.run?.nextTryAtMs && s.run.nextTryAtMs > now) continue;
      out.push(r.key.slice(ACCOUNT_DELETION_KEY_PREFIX.length));
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Takes the run's lease for this machine. Only one machine wins (compare-and-set on the row). */
  private async claim(userId: string): Promise<DeletionJob | null> {
    const now = this.now();
    return this.mutate(userId, (s) => {
      const sch = s.scheduled;
      if (!sch || sch.executeAfterMs > now) return { write: false, result: null };
      if (s.run && s.run.leaseUntilMs > now) return { write: false, result: null };
      if (s.run?.nextTryAtMs && s.run.nextTryAtMs > now) return { write: false, result: null };
      s.run = { by: this.d.instanceId, leaseUntilMs: now + DELETION_LEASE_MS, attempts: (s.run?.attempts ?? 0) + 1, started: !!s.run?.started };
      return { write: true, result: { userId, requestedAtMs: sch.requestedAtMs, executeAfterMs: sch.executeAfterMs, via: sch.via, overdue: now - sch.executeAfterMs > DELETION_MAX_WAIT_MS } };
    });
  }

  private async markStarted(userId: string): Promise<boolean> {
    return this.mutate(userId, (s) => {
      if (!s.scheduled || !s.run || s.run.by !== this.d.instanceId) return { write: false, result: false };
      if (s.run.started) return { write: false, result: true };
      s.run.started = true;
      return { write: true, result: true };
    });
  }

  private async release(userId: string, why: string): Promise<void> {
    const now = this.now();
    await this.mutate(userId, (s) => {
      if (!s.run || s.run.by !== this.d.instanceId) return { write: false, result: undefined };
      s.run = { ...s.run, leaseUntilMs: 0, nextTryAtMs: now + DELETION_RETRY_MS, lastError: why.slice(0, 200) };
      return { write: true, result: undefined };
    }).catch(() => undefined);
  }

  /** Runs one account if it is due and this machine wins its lease. */
  async runOne(userId: string): Promise<"deleted" | "waiting" | "failed" | "skipped"> {
    const job = await this.claim(userId);
    if (!job) return "skipped";
    try {
      const r = await this.d.execute(job, () => this.markStarted(userId));
      if ("done" in r) {
        // The transaction deleted the row with the account; this catches an account an admin deleted first.
        await this.d.rows.deleteKeyedRow(key(userId)).catch(() => undefined);
        return "deleted";
      }
      logger.info({ wait: r.wait, attempt: job.overdue ? "overdue" : "in_window" }, "account deletion waiting");
      await this.release(userId, r.wait);
      return "waiting";
    } catch (err) {
      logger.error({ err }, "account deletion run failed");
      await this.release(userId, err instanceof Error ? err.message : String(err));
      return "failed";
    }
  }

  /** One tick: every due account, one at a time. */
  async runDue(): Promise<Record<"deleted" | "waiting" | "failed" | "skipped", number>> {
    const counts = { deleted: 0, waiting: 0, failed: 0, skipped: 0 };
    if (this.ticking) return counts;
    this.ticking = true;
    try {
      for (const userId of await this.due()) counts[await this.runOne(userId)]++;
    } finally {
      this.ticking = false;
    }
    if (counts.deleted || counts.failed) logger.info(counts, "account deletion tick");
    return counts;
  }

  start(intervalMs = DELETION_TICK_MS): void {
    setInterval(() => void this.runDue().catch((err) => logger.error({ err }, "account deletion tick failed")), intervalMs).unref?.();
  }
}

// ── What one run does (wired to the real services in setup) ──

export interface DeletionExecutorDeps {
  /** The coordinators' view: payouts in flight and whether every coordinator answered. */
  payouts: (userId: string) => Promise<{ complete: boolean; pendingPayouts: number; pendingMsat: number; cSats: number }>;
  /** The account's email and kind, or null when the account is already gone. */
  account: (userId: string) => Promise<{ email: string; accountKind: string; isAdmin: boolean } | null>;
  destroyWorkspaces: (userId: string) => Promise<number>;
  unenrollMachines: (userId: string) => Promise<number>;
  /** Takes the email off the account's credit account on the coordinators (the ledger stays). */
  detachLedger: (userId: string) => Promise<void>;
  deleteRows: (input: { userId: string; email: string; accountKind: string; job: DeletionJob; balances: { cSats: number; pendingMsat: number; complete: boolean } }) => Promise<{ deleted: true } | { deleted: false; error: string }>;
  notifyDeleted?: (email: string) => Promise<unknown>;
}

export function createDeletionExecutor(d: DeletionExecutorDeps) {
  return async (job: DeletionJob, markStarted: () => Promise<boolean>): Promise<ExecuteResult> => {
    const account = await d.account(job.userId);
    if (!account) return { done: true };
    if (account.isAdmin) return { wait: "admin_account" };
    const p = await d.payouts(job.userId).catch(() => ({ complete: false, pendingPayouts: 0, pendingMsat: 0, cSats: 0 }));
    const why = p.pendingPayouts > 0 || p.pendingMsat > 0 ? "pending_payouts" : !p.complete ? "balance_unknown" : null;
    if (why && !job.overdue) return { wait: why };
    if (why) logger.error({ why }, "account deletion going ahead past the wait limit");
    if (!(await markStarted())) return { wait: "lease_lost" };
    await d.destroyWorkspaces(job.userId);
    await d.unenrollMachines(job.userId);
    await d.detachLedger(job.userId);
    const r = await d.deleteRows({ userId: job.userId, email: account.email, accountKind: account.accountKind, job, balances: { cSats: p.cSats, pendingMsat: p.pendingMsat, complete: p.complete } });
    if (!r.deleted) {
      if (r.error === "user_not_found") return { done: true };
      return { wait: r.error };
    }
    await d.notifyDeleted?.(account.email).catch(() => undefined);
    return { done: true };
  };
}
