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

import { welcomeGrantConfig, type WelcomeGrantConfig } from "./welcome-grant-config.js";
export { welcomeGrantConfig, type WelcomeGrantConfig };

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

/** When welcome cSats shipped (#829): accounts verified before then never had one to lose. */
export const WELCOME_GRANT_LAUNCH_MS = Date.UTC(2026, 11, 6);

/**
 * A second chance for a verified account whose grant didn't land (the day's cap was reached, or the
 * control plane didn't answer). Called on sign-in and on page loads (/me); fire and forget.
 *
 * - Only accounts verified since WELCOME_GRANT_LAUNCH_MS and within the grant's own lifetime
 *   (expiresInDays), so older accounts get nothing retroactively.
 * - The plan-grant key is idempotent, so a retry for an account that already has it answers
 *   "already" and grants nothing. The daily cap still applies (a retry is just another grant).
 * - One call per account per process once settled; after "failed" or "capped", at most one retry
 *   per retryIntervalMs (default 10 minutes).
 */
export function makeWelcomeGrantRetry(deps: {
  grant: (user: { userId: string; email: string }) => Promise<WelcomeGrantOutcome>;
  config: WelcomeGrantConfig;
  launchedAtMs?: number;
  retryIntervalMs?: number;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const launchedAtMs = deps.launchedAtMs ?? WELCOME_GRANT_LAUNCH_MS;
  const retryIntervalMs = deps.retryIntervalMs ?? 10 * 60_000;
  const settled = new Set<string>();
  const nextTryAt = new Map<string, number>();
  const inFlight = new Set<string>();
  return async (user: { userId: string; email: string; emailVerified: boolean; createdAtMs: number; verifiedAtMs?: number }): Promise<WelcomeGrantOutcome | "ineligible" | "waiting"> => {
    if (deps.config.credits <= 0) return "off";
    if (!user.emailVerified) return "ineligible";
    const t = now();
    const verifiedAt = user.verifiedAtMs ?? user.createdAtMs;
    if (!(verifiedAt >= launchedAtMs) || t - verifiedAt > deps.config.expiresInDays * 86_400_000) return "ineligible";
    if (settled.has(user.userId) || inFlight.has(user.userId)) return "waiting";
    if ((nextTryAt.get(user.userId) ?? 0) > t) return "waiting";
    inFlight.add(user.userId);
    try {
      const outcome = await deps.grant(user);
      if (outcome === "failed" || outcome === "capped") nextTryAt.set(user.userId, t + retryIntervalMs);
      else {
        settled.add(user.userId);
        nextTryAt.delete(user.userId);
      }
      return outcome;
    } catch {
      nextTryAt.set(user.userId, t + retryIntervalMs);
      return "failed";
    } finally {
      inFlight.delete(user.userId);
    }
  };
}

/**
 * The portal's hooks: onEmailVerified for "this account's address is now proven", and
 * retryIfMissing for sign-in and page loads (makeWelcomeGrantRetry). Settings from the environment,
 * the control plane's admin plan-grant route. Neither throws, so they can't fail the request they run in.
 */
export function portalWelcomeGrants(opts: {
  controlPlaneUrl: string | undefined;
  adminToken: string | undefined;
  ensureAccount: (user: { userId: string; email: string }) => Promise<void>;
  log?: (msg: string, extra: Record<string, unknown>) => void;
}) {
  const config = welcomeGrantConfig();
  const grant = makeWelcomeGrant({
    config,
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
  const retry = makeWelcomeGrantRetry({ grant, config });
  return {
    onEmailVerified: (user: { userId: string; email: string }): Promise<void> => grant(user).then(() => undefined, () => undefined),
    retryIfMissing: (user: { userId: string; email: string; emailVerified: boolean; createdAtMs: number; verifiedAtMs?: number }): void => {
      void retry(user).catch(() => undefined);
    },
  };
}

/** The onEmailVerified hook alone (portalWelcomeGrants). */
export function portalWelcomeGrant(opts: Parameters<typeof portalWelcomeGrants>[0]) {
  return portalWelcomeGrants(opts).onEmailVerified;
}
