// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * `edgecoder login`: a terminal signs in to the account with a device code (RFC 8628 style), so a
 * terminal on its own (no desktop app running) relays its Code sessions to the account
 * (src/terminal/account-relay.ts, the same POST /portal/api/app/sync loop the desktop app runs).
 *
 *   terminal  POST /portal/api/cli/login          -> { deviceCode, userCode, verificationPath, expiresIn, interval }
 *   user      opens <portal>/portal/cli signed in, types the user code, approves
 *   terminal  POST /portal/api/cli/login/token     { deviceCode } -> pending | { token, accountId, email }
 *   terminal  POST /portal/api/cli/logout          (Bearer the token) revokes it
 *
 * The token is scoped: it is backed by an ordinary portal_sessions row, but that row's hash is of
 * "cli:" + token, so the general session check (getCurrentUser hashes the bearer as is) never
 * accepts it. Only the routes that ask for it (the app relay's sync and sign-out, cli logout) do.
 * Because it is a session row, "sign out everywhere", a password reset and an account deletion
 * revoke it too (store.deleteSessionsForUser, USER_DELETE_PLAN's portal_sessions step).
 *
 * The pending logins (at most CLI_LOGIN_MAX_PENDING, each for CLI_LOGIN_TTL_MS) live in one keyed
 * row of portal_onboarding (no schema change); codes are kept as hashes.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** portal_onboarding row holding the pending logins (not an account's data: none of it outlives 10 minutes). */
export const CLI_LOGIN_KEY_PREFIX = "clilogin:";
export const CLI_LOGIN_ROW = `${CLI_LOGIN_KEY_PREFIX}pending`;
export const CLI_LOGIN_TTL_MS = 10 * 60_000;
export const CLI_LOGIN_INTERVAL_S = 3;
export const CLI_LOGIN_MAX_PENDING = 500;
/** How long a terminal stays signed in. */
export const CLI_TOKEN_TTL_MS = 180 * 24 * 60 * 60 * 1000;
export const CLI_TOKEN_PREFIX = "ecl_";
/** The user code's alphabet: no 0/O, 1/I/L, 5/S, 2/Z look-alikes. */
const USER_CODE_ALPHABET = "ABCDEFGHJKMNPQRTUVWXY346789";

export interface CliLoginRows {
  getKeyedRow(key: string): Promise<{ state: unknown; version: number } | null>;
  compareAndSetKeyedRow(key: string, expectedVersion: number | null, state: unknown, nowMs: number): Promise<number | null>;
}
export interface CliSessionStore {
  createSession(input: { sessionId: string; userId: string; tokenHash: string; expiresAtMs: number }): Promise<void>;
  getSessionByTokenHash(tokenHash: string): Promise<{ sessionId: string; userId: string; expiresAtMs: number } | null>;
  deleteSessionByTokenHash(tokenHash: string): Promise<void>;
}

interface Pending {
  /** sha256 of the device code (the terminal's secret). */
  device: string;
  /** sha256 of the normalized user code. */
  user: string;
  expiresAtMs: number;
  approvedBy?: string;
  denied?: boolean;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const sameHex = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** "abcd-efgh", "ABCDEFGH", " abcd efgh " -> "ABCDEFGH" (null when it can't be a user code). */
export function normalizeUserCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.toUpperCase().replace(/[\s-]+/g, "");
  return /^[A-Z0-9]{8}$/.test(s) ? s : null;
}

export function newUserCode(rand: (n: number) => Buffer = randomBytes): string {
  const bytes = rand(8);
  let s = "";
  for (let i = 0; i < 8; i++) s += USER_CODE_ALPHABET[bytes[i] % USER_CODE_ALPHABET.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** The hash a CLI token's session row is stored under (never the plain sha256 a browser session uses). */
export function cliTokenHash(token: string): string {
  return sha256(`cli:${token}`);
}

export function isCliToken(token: unknown): token is string {
  return typeof token === "string" && token.startsWith(CLI_TOKEN_PREFIX) && /^ecl_[A-Za-z0-9_-]{40,64}$/.test(token);
}

/** The Bearer token of a request, when it is a CLI token. */
export function cliBearer(headers: Record<string, unknown>): string | null {
  const auth = typeof headers.authorization === "string" ? headers.authorization : "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  return isCliToken(token) ? token : null;
}

export class CliLogin {
  constructor(
    private readonly rows: CliLoginRows,
    private readonly sessions: CliSessionStore,
    private readonly now: () => number = Date.now,
    private readonly rand: (n: number) => Buffer = randomBytes,
  ) {}

  private async update<R>(change: (list: Pending[]) => { next: Pending[] | null; out: R }): Promise<R | null> {
    for (let attempt = 0; attempt < 6; attempt++) {
      const row = await this.rows.getKeyedRow(CLI_LOGIN_ROW);
      const raw = (row?.state as { pending?: unknown } | null)?.pending;
      const t = this.now();
      const list = (Array.isArray(raw) ? (raw as Pending[]) : []).filter((p) => p && typeof p.device === "string" && p.expiresAtMs > t);
      const { next, out } = change(list);
      if (next === null) return out;
      if ((await this.rows.compareAndSetKeyedRow(CLI_LOGIN_ROW, row ? row.version : null, { v: 1, pending: next }, t)) !== null) return out;
    }
    return null;
  }

  /** A terminal asks to sign in. null: too many pending (or the portal is busy). */
  async start(): Promise<{ deviceCode: string; userCode: string; expiresIn: number; interval: number } | null> {
    const deviceCode = this.rand(32).toString("base64url");
    const userCode = newUserCode(this.rand);
    const entry: Pending = { device: sha256(deviceCode), user: sha256(normalizeUserCode(userCode)!), expiresAtMs: this.now() + CLI_LOGIN_TTL_MS };
    const ok = await this.update((list) => {
      if (list.length >= CLI_LOGIN_MAX_PENDING) return { next: null, out: false };
      // A user code is unique among the pending ones (a clash is ~1 in 10^11; just refuse it).
      if (list.some((p) => p.user === entry.user)) return { next: null, out: false };
      return { next: [...list, entry], out: true };
    });
    return ok ? { deviceCode, userCode, expiresIn: CLI_LOGIN_TTL_MS / 1000, interval: CLI_LOGIN_INTERVAL_S } : null;
  }

  /** The signed-in user approves (or denies) the code shown in their terminal. */
  async approve(userId: string, rawCode: unknown, deny = false): Promise<"ok" | "unknown_code" | "busy"> {
    const code = normalizeUserCode(rawCode);
    if (!code) return "unknown_code";
    const h = sha256(code);
    const r = await this.update<"ok" | "unknown_code">((list) => {
      const p = list.find((x) => sameHex(x.user, h));
      if (!p || p.approvedBy || p.denied) return { next: null, out: "unknown_code" };
      if (deny) p.denied = true;
      else p.approvedBy = userId;
      return { next: list, out: "ok" };
    });
    return r ?? "busy";
  }

  /**
   * The terminal polls with its device code. Once approved: a new scoped token (once; the pending
   * login is gone afterwards).
   */
  async token(deviceCode: unknown): Promise<{ status: "pending" | "denied" | "expired" | "busy" } | { status: "ok"; token: string; userId: string }> {
    if (typeof deviceCode !== "string" || deviceCode.length < 20 || deviceCode.length > 100) return { status: "expired" };
    const h = sha256(deviceCode);
    const r = await this.update<{ status: "pending" | "denied" | "expired" } | { status: "approved"; userId: string }>((list) => {
      const p = list.find((x) => sameHex(x.device, h));
      if (!p) return { next: null, out: { status: "expired" } };
      if (p.denied) return { next: list.filter((x) => x !== p), out: { status: "denied" } };
      if (!p.approvedBy) return { next: null, out: { status: "pending" } };
      return { next: list.filter((x) => x !== p), out: { status: "approved", userId: p.approvedBy } };
    });
    if (!r) return { status: "busy" };
    if (r.status !== "approved") return r;
    const token = `${CLI_TOKEN_PREFIX}${this.rand(32).toString("base64url")}`;
    await this.sessions.createSession({ sessionId: `cli-${this.rand(12).toString("hex")}`, userId: r.userId, tokenHash: cliTokenHash(token), expiresAtMs: this.now() + CLI_TOKEN_TTL_MS });
    return { status: "ok", token, userId: r.userId };
  }

  /** The user a CLI token belongs to (null: not a CLI token, revoked or expired). */
  async userOf(token: string | null): Promise<string | null> {
    if (!isCliToken(token)) return null;
    const s = await this.sessions.getSessionByTokenHash(cliTokenHash(token));
    return s?.userId ?? null;
  }

  async revoke(token: string): Promise<void> {
    if (isCliToken(token)) await this.sessions.deleteSessionByTokenHash(cliTokenHash(token));
  }
}

const logins = new WeakMap<object, CliLogin>();
/** The CLI login over the portal store, or null without a database. */
export function cliLoginFor(store: unknown): CliLogin | null {
  const s = store as Partial<CliLoginRows & CliSessionStore> | null | undefined;
  if (!s || typeof s !== "object" || typeof s.getKeyedRow !== "function" || typeof s.compareAndSetKeyedRow !== "function" || typeof s.createSession !== "function" || typeof s.getSessionByTokenHash !== "function" || typeof s.deleteSessionByTokenHash !== "function") return null;
  let l = logins.get(s);
  if (!l) {
    l = new CliLogin(s as CliLoginRows, s as CliSessionStore);
    logins.set(s, l);
  }
  return l;
}
