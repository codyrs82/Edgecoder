// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The wallet for a signed-in portal user (web, desktop and iOS all read it):
 *
 * - GET /portal/api/wallet/overview: one read-only view of everything the Wallet screens show:
 *   cSats balance and recent ledger rows, the network (regtest / testnet / signet / bitcoin) so
 *   test sats are never mistaken for real ones, the BTC/USD rate from the rate oracle, both fees
 *   (purchase fee and network fee, in basis points, as the coordinator applies them), prices per
 *   compute class and per model, and the payout balance, policy, limits and pause state.
 * - POST /portal/api/wallet/topup and GET /portal/api/wallet/topup/:intentId: a Lightning invoice
 *   that credits this account, and whether it was paid. The session twin of /v1/account/topup
 *   (hosted.ts, API key); both call the coordinator's existing /account/buy and /account/intent,
 *   which price the purchase (docs/economy-math.md section 2). Nothing here computes money. A
 *   created invoice also carries `qrSvg`, its QR code (invoice-qr.ts).
 * - `launch`: always null. It carried the removed soft-launch caps; the field stays because shipped
 *   clients (iOS 1.0 WalletOverview, older desktop builds) still read it.
 * - GET /portal/api/wallet/onchain and POST /portal/api/wallet/onchain/address: Fund with Bitcoin
 *   (ONCHAIN_ENABLED on the coordinator). The account's deposit address (with `qrSvg` for its
 *   bitcoin: URI) and its deposits with their confirmations; the coordinator credits a deposit
 *   once it has enough confirmations (/account/onchain/*).
 *
 * Every coordinator call goes through portalCoordinatorTransport, which binds the account to the
 * session (acct-<userId>); the client never names an account.
 */

import { enrichActivityItems, type ActivityLookups } from "../wallet-activity.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { computeOverview } from "../../apps/ide/network-inference.js";
import { withAddressQr, withInvoiceQr } from "../invoice-qr.js";
import { accountIdFor, portalCoordinatorTransport, portalNetworkDeps, type ComputeRoutesDeps } from "./compute.js";
import type { AccountSecurity } from "../account-security.js";
import type { SecondFactorGate } from "./account-security.js";

export interface WalletApiDeps extends ComputeRoutesDeps {
  /** The portal's configured network (WALLET_DEFAULT_NETWORK), used only when the coordinator does not say. */
  fallbackNetwork: string;
  /** The user's own chats and cloud workspaces, to name what spent each Activity item (wallet-activity.ts). */
  activity?: ActivityLookups;
  /**
   * E1: setting the direct-payments payout profile is confirmed like a payout destination change:
   * the second factor (with 2FA on), a code emailed to the account, then a cooling-off. Without it
   * (no portal database) a set is refused.
   */
  payoutProfile?: {
    security: AccountSecurity;
    secondFactor: SecondFactorGate;
    emailConfigured: boolean;
    sendCode: (input: { email: string; code: string; ttlMinutes: number; cooldownHours: number }) => Promise<void>;
  };
}

const PROFILE_SWEEP_MS = 60_000;
const profileSet = z.object({
  lightningAddress: z.string().max(200).optional(),
  btcAddress: z.string().max(120).optional(),
  btcXpub: z.string().max(200).optional(),
  zcashAddress: z.string().max(600).optional(),
  zcashViewingKey: z.string().max(600).optional(),
});
const profileBody = z.object({ set: profileSet.optional(), challengeId: z.string().min(10).max(64).optional(), emailCode: z.string().min(6).max(8).optional() });

/** Portal action → coordinator route for the direct payment paths (flag-gated on the coordinator). */
export const DIRECT_PAYMENT_ACTIONS: Record<string, string> = {
  "payout-profile": "/account/payout-profile",
  "nwc-connect": "/account/wallet/nwc/connect",
  "nwc-status": "/account/wallet/nwc/status",
  "nwc-settle": "/account/wallet/nwc/settle",
  "nwc-disconnect": "/account/wallet/nwc/disconnect",
  "reserve-quote": "/account/reservations/direct/quote",
  "reserve-confirm": "/account/reservations/direct/confirm",
  "reserve-list": "/account/reservations/direct/list",
  receipts: "/account/payment-receipts",
};

/** The limits /account/buy enforces (whole sats). */
export const TOPUP_MIN_SATS = 100;
export const TOPUP_MAX_SATS = 1_000_000;

type Json = Record<string, unknown>;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const isExpiry = (v: unknown): v is { atMs: number; credits: number } =>
  typeof v === "object" && v !== null && num((v as Json).atMs) !== null && num((v as Json).credits) !== null;

/** The response of GET /portal/api/wallet/spend: the coordinator's byCategory and the period's totals (null from older coordinators). */
export function walletSpendView(usage: Json) {
  const b = (usage.byCategory ?? null) as Json | null;
  const totals = (usage.totals ?? null) as Json | null;
  return {
    sinceMs: num(b?.sinceMs) ?? num(usage.sinceMs),
    untilMs: num(b?.untilMs),
    totalCSats: num(b?.totalCSats),
    categories: Array.isArray(b?.categories) ? (b!.categories as unknown[]) : null,
    requests: num(totals?.requests),
    promptTokens: num(totals?.promptTokens),
    outputTokens: num(totals?.outputTokens),
  };
}

/** The response of GET /portal/api/wallet/overview (pure, so the shape is tested without a coordinator). */
export function walletOverviewView(input: {
  fallbackNetwork: string;
  overview: { connected: boolean; account?: Json; classes?: unknown; models?: unknown } | null;
  rates: Json | null;
  book: Json | null;
  payouts: Json | null;
  /** The account's items after the portal named them (enrichActivityItems); else the coordinator's as sent. */
  items?: unknown[] | null;
  /** cSats an hour of cloud workspace time costs (CLOUD_WORKSPACES_CSATS_PER_VCPU_MINUTE × vCPUs × 60), when configured. */
  workspaceCSatsPerHour?: number | null;
}) {
  const acct = input.overview?.account ?? null;
  const epoch = (input.rates?.epoch ?? null) as Json | null;
  const policy = (input.payouts?.policy ?? null) as Json | null;
  const coordinatorNetwork = typeof policy?.network === "string" ? policy.network : null;
  return {
    connected: Boolean(input.overview?.connected && acct),
    network: coordinatorNetwork ?? input.fallbackNetwork,
    networkSource: coordinatorNetwork ? ("coordinator" as const) : ("portal" as const),
    accountId: typeof acct?.accountId === "string" ? acct.accountId : null,
    cSats: num(acct?.cSats),
    /** Plans: plan cSats (spent first, lapse at nextPlanExpiry) and bought cSats (never lapse). Null from older coordinators. */
    planCSats: num(acct?.planCSats),
    boughtCSats: num(acct?.boughtCSats),
    nextPlanExpiry: isExpiry(acct?.nextPlanExpiry) ? acct!.nextPlanExpiry : null,
    earnedSats: num(acct?.earnedSats),
    /** Of what was earned, the routing fees of calls the account's coordinators routed (ledger service). */
    routingFeeSats: num(acct?.routingFeeSats),
    recent: Array.isArray(acct?.recent) ? acct!.recent : [],
    /**
     * The Activity list, one item per thing (src/economy/activity-items.ts): a model call's set-aside
     * and its return as one net cost, with what spent it, model, class, where and tokens. Null from
     * older coordinators (the apps then show `recent`).
     */
    items: Array.isArray(input.items) ? input.items : Array.isArray(acct?.items) ? (acct!.items as unknown[]) : null,
    /** For "what your plan cSats cover": an hour of cloud workspace time in cSats (null when unknown). */
    workspaceCSatsPerHour: num(input.workspaceCSatsPerHour ?? null),
    btcUsd: num(epoch?.btcUsd),
    rateAsOfMs: num(epoch?.createdAtMs),
    rateStale: input.rates?.stale === true,
    fees: { purchaseFeeBps: num(input.book?.purchaseFeeBps), networkFeeBps: num(input.book?.networkFeeBps) },
    topup: { minSats: TOPUP_MIN_SATS, maxSats: TOPUP_MAX_SATS },
    // Kept for shipped clients (iOS 1.0, older desktop builds) that decode it; the soft-launch caps are gone.
    launch: null,
    classes: (input.overview?.classes as Json | undefined) ?? {},
    models: Array.isArray(input.overview?.models) ? input.overview!.models : [],
    payouts: input.payouts ? { balance: input.payouts.balance ?? null, policy, payouts: Array.isArray(input.payouts.payouts) ? input.payouts.payouts : [] } : null
  };
}

export function registerWalletApiRoutes(app: FastifyInstance, deps: WalletApiDeps): void {
  const userOf = async (req: unknown, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    if (!deps.store) {
      reply.code(503).send({ error: "portal_database_not_configured" });
      return null;
    }
    const user = await deps.getCurrentUser(req as { headers: Record<string, unknown> });
    if (!user) reply.code(401).send({ error: "not_authenticated" });
    return user;
  };
  const unreachable = { status: 502, json: { error: "coordinator_unreachable" } as Json };

  app.get("/portal/api/wallet/overview", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const accountId = accountIdFor(user.userId);
    const t = portalCoordinatorTransport(deps, accountId);
    const ok = (r: { status: number; json: unknown }) => (r.status === 200 ? (r.json as Json) : null);
    const [overview, rates, book, payouts] = await Promise.all([
      computeOverview(portalNetworkDeps(deps, accountId)).catch(() => null),
      t("GET", "/economy/rates/current").then(ok).catch(() => null),
      t("GET", "/economy/market/book").then(ok).catch(() => null),
      t("GET", `/economy/payouts/${encodeURIComponent(accountId)}`).then(ok).catch(() => null)
    ]);
    const rawItems = (overview as { account?: Json } | null)?.account?.items;
    const items = Array.isArray(rawItems) ? await enrichActivityItems(rawItems, user.userId, { conversations: deps.store ? (uid) => deps.store!.listConversations(uid, 200) : undefined, ...(deps.activity ?? {}) }).catch(() => rawItems) : null;
    const wr = deps.activity?.workspaceRate;
    const workspaceCSatsPerHour = wr && wr.cSatsPerVcpuMinute > 0 ? Math.round(wr.cSatsPerVcpuMinute * wr.vcpus * 60 * 1000) / 1000 : null;
    return reply.send(walletOverviewView({ fallbackNetwork: deps.fallbackNetwork, overview: overview as never, rates, book, payouts, items, workspaceCSatsPerHour }));
  });

  /**
   * GET /portal/api/wallet/spend?sinceMs=…|days=…: where the period's cSats went, by compute class,
   * cloud workspace time and web tools (the Wallet's Usage card). The period starts at `sinceMs`
   * (this month, the plan's period; at most 90 days back), else the last `days` (default 30).
   */
  app.get("/portal/api/wallet/spend", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const q = z.object({ sinceMs: z.coerce.number().int().nonnegative().optional(), days: z.coerce.number().int().min(1).max(90).optional() }).safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "invalid_period" });
    const body = q.data.sinceMs !== undefined ? { sinceMs: q.data.sinceMs } : { days: q.data.days ?? 30 };
    const r = await portalCoordinatorTransport(deps, accountIdFor(user.userId))("POST", "/account/usage", body).catch(() => unreachable);
    if (r.status !== 200) return reply.code(r.status === 0 ? 502 : r.status).send(r.json);
    return reply.send(walletSpendView(r.json as Json));
  });

  // Direct payments (docs/design/noncustodial-payments.md): pass-through to the coordinator's
  // flag-gated routes. Bodies may carry an NWC connection string or a viewing key; nothing here logs them.
  app.get("/portal/api/payments/paths", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const r = await portalCoordinatorTransport(deps, accountIdFor(user.userId))("GET", "/payments/paths").catch(() => unreachable);
    return reply.code(r.status).send(r.status === 404 ? { prepaid: true, directReservations: false, nwc: false } : r.json);
  });
  // E1: a confirmed payout profile is sent to the coordinator once its cooling-off is over: on the
  // account's own reads and by this sweep.
  const guard = deps.payoutProfile;
  const activateProfile = async (userId: string): Promise<void> => {
    if (!guard) return;
    const set = await guard.security.takeDuePayoutProfile(userId);
    if (!set) return;
    const r = await portalCoordinatorTransport(deps, accountIdFor(userId))("POST", "/account/payout-profile", { set }).catch(() => unreachable);
    if (r.status !== 200) await guard.security.restorePayoutProfile(userId, set).catch(() => undefined);
  };
  if (guard) {
    const sweep = setInterval(() => {
      void guard.security
        .listPendingProfileUserIds()
        .then(async (ids) => {
          for (const id of ids) await activateProfile(id).catch(() => undefined);
        })
        .catch(() => undefined);
    }, PROFILE_SWEEP_MS);
    sweep.unref();
    app.addHook("onClose", async () => clearInterval(sweep));
  }
  const pendingProfileView = async (userId: string) => {
    const p = guard ? (await guard.security.load(userId)).payoutProfile : undefined;
    return p ? { confirmed: Boolean(p.confirmedAtMs), first: p.first, confirmExpiresAtMs: p.confirmExpiresAtMs, activatesAtMs: p.activatesAtMs ?? null } : null;
  };
  const hours = (ms: number) => Math.round((ms / 3_600_000) * 100) / 100;

  app.post("/portal/api/payments/payout-profile-cancel", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    if (!guard || !(await guard.security.cancelPayoutProfile(user.userId))) return reply.code(409).send({ error: "no_pending_profile" });
    return reply.send({ ok: true, pendingProfile: null });
  });

  app.post("/portal/api/payments/payout-profile", async (req, reply) => {
    const user = (await userOf(req, reply)) as { userId: string; email?: string; emailVerified?: boolean } | null;
    if (!user) return reply;
    const parsed = profileBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
    const transport = portalCoordinatorTransport(deps, accountIdFor(user.userId));
    const set = parsed.data.set ? (Object.fromEntries(Object.entries(parsed.data.set).map(([k, v]) => [k, typeof v === "string" ? v.trim() : v]).filter(([, v]) => v)) as Record<string, string>) : null;
    if (!set || Object.keys(set).length === 0) {
      await activateProfile(user.userId).catch(() => undefined);
      const r = await transport("POST", "/account/payout-profile", {}).catch(() => unreachable);
      return reply.code(r.status === 0 ? 502 : r.status).send({ ...(r.json as Json), pendingProfile: await pendingProfileView(user.userId) });
    }
    if (!guard) return reply.code(503).send({ error: "payout_profile_confirmation_unavailable", detail: "Payout profile changes are confirmed by email, which this portal can't do." });
    const sec = guard.security;
    const state = await sec.load(user.userId);
    if (state.lock) return reply.code(423).send({ error: "account_locked", detail: "This account is locked: payouts and payout address changes are paused. Contact support to unlock it." });

    if (parsed.data.challengeId && parsed.data.emailCode) {
      const p = await sec.confirmPayoutProfile(user.userId, parsed.data.challengeId, parsed.data.emailCode, set);
      if (!p) return reply.code(400).send({ error: "payout_profile_challenge_invalid", detail: "That code has expired, was already used, is not right, or was for different addresses. Save again to get a new one." });
      req.log.info({ accountId: accountIdFor(user.userId), activatesAtMs: p.activatesAtMs }, "payout_profile_confirmed");
      return reply.send({ ok: true, pendingProfile: await pendingProfileView(user.userId) });
    }

    const check = await guard.secondFactor(req, user);
    if (!check.ok) return reply.code(check.status).send(check.body);
    if (user.emailVerified === false) return reply.code(403).send({ error: "email_not_verified", detail: "Verify your email first: payout addresses are confirmed by email." });
    if (!guard.emailConfigured || !user.email) return reply.code(503).send({ error: "email_mfa_not_configured", detail: "Payout addresses are confirmed by email, and email is not configured on this portal." });
    const current = await transport("POST", "/account/payout-profile", {}).catch(() => unreachable);
    if (current.status !== 200) return reply.code(current.status === 0 ? 502 : current.status).send(current.json);
    const cur = ((current.json as Json).profile ?? {}) as Json;
    const first = !["lightningAddress", "btcAddress", "btcXpubSet", "zcashAddress"].some((k) => Boolean(cur[k]));
    const allowed = await sec.emailCodeAllowed(user.userId, "payout_profile");
    if (!allowed.ok) return reply.code(429).header("retry-after", String(Math.ceil(allowed.retryAfterMs / 1000))).send({ error: "email_code_rate_limited", detail: "A code was sent recently. Use that one, or wait and try again." });
    const request = await sec.requestPayoutProfile(user.userId, set, first);
    const cooldownHours = hours(first ? sec.cfg.firstCooldownMs : sec.cfg.cooldownMs);
    await guard.sendCode({ email: user.email, code: request.code, ttlMinutes: Math.round(sec.cfg.confirmTtlMs / 60000), cooldownHours });
    req.log.info({ accountId: accountIdFor(user.userId), first }, "payout_profile_requested");
    return reply.code(202).send({
      verificationRequired: true,
      challengeId: request.id,
      expiresAtMs: request.expiresAtMs,
      cooldownHours,
      detail: `We emailed a code to ${user.email}. After you enter it, payments go to these addresses in ${cooldownHours} ${cooldownHours === 1 ? "hour" : "hours"}.`,
    });
  });

  app.post<{ Params: { action: string } }>("/portal/api/payments/:action", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const path = DIRECT_PAYMENT_ACTIONS[req.params.action];
    if (!path) return reply.code(404).send({ error: "unknown_action" });
    const body = typeof req.body === "object" && req.body !== null ? (req.body as Json) : {};
    const r = await portalCoordinatorTransport(deps, accountIdFor(user.userId))("POST", path, body).catch(() => unreachable);
    return reply.code(r.status).send(r.json);
  });

  app.post("/portal/api/wallet/topup", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const parsed = z.object({ amountSats: z.number().int().min(TOPUP_MIN_SATS).max(TOPUP_MAX_SATS) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_amount", detail: `amountSats: whole sats, ${TOPUP_MIN_SATS} to ${TOPUP_MAX_SATS.toLocaleString("en-US")}` });
    const r = await portalCoordinatorTransport(deps, accountIdFor(user.userId))("POST", "/account/buy", { amountSats: parsed.data.amountSats }).catch(() => unreachable);
    // qrSvg: the invoice as a QR code (invoice-qr.ts), drawn from the BOLT11 string only.
    return reply.code(r.status === 0 ? 502 : r.status).send(withInvoiceQr(r.status, r.json));
  });

  app.get("/portal/api/wallet/onchain", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const r = await portalCoordinatorTransport(deps, accountIdFor(user.userId))("POST", "/account/onchain/deposits", {}).catch(() => unreachable);
    return reply.code(r.status === 0 ? 502 : r.status).send(withAddressQr(r.status, r.json));
  });

  app.post("/portal/api/wallet/onchain/address", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const r = await portalCoordinatorTransport(deps, accountIdFor(user.userId))("POST", "/account/onchain/address", {}).catch(() => unreachable);
    return reply.code(r.status === 0 ? 502 : r.status).send(withAddressQr(r.status, r.json));
  });

  app.get("/portal/api/wallet/topup/:intentId", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const parsed = z.object({ intentId: z.string().min(1).max(100) }).safeParse(req.params);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_intent" });
    const r = await portalCoordinatorTransport(deps, accountIdFor(user.userId))("POST", "/account/intent", { intentId: parsed.data.intentId }).catch(() => unreachable);
    return reply.code(r.status === 0 ? 502 : r.status).send(r.json);
  });
}
