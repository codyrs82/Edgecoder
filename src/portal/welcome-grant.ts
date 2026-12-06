// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Welcome cSats: a new account gets WELCOME_GRANT_CSATS once, when its email address is proven
 * (the verify link, or a sign-in provider that proves it), so a visitor with no machine of their
 * own can try network models before buying sats.
 *
 * - Off unless WELCOME_GRANT_CSATS > 0 (a Fly secret, so it can be turned off at once).
 * - Once per account: the coordinator's plan-grant is idempotent on key `admin:acct-<id>:welcome`.
 * - Written as a plan bonus that lapses after WELCOME_GRANT_EXPIRES_DAYS (default 30): spent before
 *   bought cSats, never withdrawable, counted by the solvency check as plan bonuses.
 * - WELCOME_GRANT_DAILY_CAP (default 25) grants per portal machine per UTC day bounds the cost of
 *   throwaway accounts; past it, the account just doesn't get one.
 * - Placeholder agent accounts get none.
 */
import { request } from "undici";
import { isAgentPlaceholderEmail } from "./store.js";

export interface WelcomeGrantConfig {
  credits: number;
  expiresInDays: number;
  dailyCap: number;
}

export function welcomeGrantConfig(env: Record<string, string | undefined> = process.env): WelcomeGrantConfig {
  const num = (v: string | undefined, d: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : d;
  };
  return {
    credits: Math.min(num(env.WELCOME_GRANT_CSATS, 0), 10_000),
    expiresInDays: Math.min(Math.max(num(env.WELCOME_GRANT_EXPIRES_DAYS, 30), 1), 400),
    dailyCap: num(env.WELCOME_GRANT_DAILY_CAP, 25),
  };
}

export type WelcomeGrantOutcome = "granted" | "already" | "off" | "capped" | "skipped" | "failed";

export function makeWelcomeGrant(deps: {
  config: WelcomeGrantConfig;
  /** POST to the control plane as admin; resolves to the HTTP status and JSON body. */
  post: (path: string, body: unknown) => Promise<{ status: number; body: any }>;
  ensureAccount: (user: { userId: string; email: string }) => Promise<void>;
  isPlaceholderEmail: (email: string) => boolean;
  log?: (msg: string, extra: Record<string, unknown>) => void;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  let day = "";
  let count = 0;
  return async (user: { userId: string; email: string }): Promise<WelcomeGrantOutcome> => {
    const { credits, expiresInDays, dailyCap } = deps.config;
    if (credits <= 0) return "off";
    if (deps.isPlaceholderEmail(user.email)) return "skipped";
    const today = new Date(now()).toISOString().slice(0, 10);
    if (today !== day) { day = today; count = 0; }
    if (count >= dailyCap) {
      deps.log?.("welcome_grant_capped", { userId: user.userId, dailyCap });
      return "capped";
    }
    count += 1;
    try {
      await deps.ensureAccount(user);
      const res = await deps.post(`/credits/${encodeURIComponent(`acct-${user.userId}`)}/plan-grant`, { credits, expiresInDays, key: "welcome" });
      if (res.status < 200 || res.status >= 300) {
        count -= 1;
        deps.log?.("welcome_grant_failed", { userId: user.userId, status: res.status });
        return "failed";
      }
      // A repeat (same key) answers "duplicate" without granting again: it doesn't use up the day's cap.
      const granted = res.body?.status === "granted";
      if (!granted) count -= 1;
      deps.log?.(granted ? "welcome_grant_granted" : "welcome_grant_already", { userId: user.userId, credits });
      return granted ? "granted" : "already";
    } catch (err) {
      count -= 1;
      deps.log?.("welcome_grant_failed", { userId: user.userId, error: String((err as Error)?.message ?? err) });
      return "failed";
    }
  };
}

/**
 * The portal's hook for "this account's address is now proven": settings from the environment,
 * the control plane's admin plan-grant route. It never throws, so it can't fail the sign-in it runs in.
 */
export function portalWelcomeGrant(opts: {
  controlPlaneUrl: string | undefined;
  adminToken: string | undefined;
  ensureAccount: (user: { userId: string; email: string }) => Promise<void>;
  log?: (msg: string, extra: Record<string, unknown>) => void;
}) {
  const grant = makeWelcomeGrant({
    config: welcomeGrantConfig(),
    ensureAccount: opts.ensureAccount,
    isPlaceholderEmail: (email) => isAgentPlaceholderEmail(email),
    ...(opts.log ? { log: opts.log } : {}),
    post: async (path, body) => {
      if (!opts.controlPlaneUrl || !opts.adminToken) return { status: 503, body: null };
      const res = await request(`${opts.controlPlaneUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${opts.adminToken}` },
        body: JSON.stringify(body),
      });
      let json: unknown = null;
      try { json = await res.body.json(); } catch {}
      return { status: res.statusCode, body: json };
    },
  });
  return (user: { userId: string; email: string }): Promise<void> => grant(user).then(() => undefined, () => undefined);
}
