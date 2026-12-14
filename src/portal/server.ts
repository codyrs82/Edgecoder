// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import "../security/pq-tls-init.js"; /* hybrid PQ TLS first (docs/security/post-quantum.md) */ import { DESKTOP_APP_ORIGINS } from "../common/desktop-origins.js"; import { createCoordinatorAdminUrls } from "./coordinator-admin-urls.js";
import { loadConfigOrExit } from "../common/config.js"; import { portalWelcomeGrants } from "./welcome-grant.js";
import { portalConfigSchema, portalProductionProblems } from "./config.js";
import Fastify, { type FastifyRequest } from "fastify";
import { exposeRequestId, serviceLoggerOptions } from "../common/http-logging.js";
import { registerMetrics } from "../common/metrics.js";
import { registerErrorTracking } from "../common/error-tracking.js";
import { controlPlaneAdminUrls, postControlPlaneAdmin } from "./control-plane-admin.js";
import { isRequestValidationError, registerRequestValidationErrors } from "./validation-errors.js";
import { registerPortalPages } from "./pages/index.js";
import { appendSetCookie, assertOauthStateSecret } from "./oauth-state-cookie.js";
import { coordinatorPricingSource } from "./public-pricing.js"; import { coordinatorReservesSource } from "./reserves.js"; import { everyCoordinator } from "./coordinator-fanout.js";
import { registerWellKnownRoutes } from "./routes/well-known.js";
import { startDnsStaleSweep } from "./dns-sweep.js";
import { createPortalMailer } from "./email.js";
import { QUIET_ROUTE, registerInternalRoutes } from "./routes/internal.js";
import { registerAccountApiRoutes, maxAgentsPerAccount } from "./routes/account.js"; import { nodeTransferDeps, registerNodeTransferRoutes } from "./routes/node-transfer.js";
import { registerPasskeyRoutes } from "./routes/passkey.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerCoordinatorOpsRoutes } from "./routes/coordinator-ops.js";
import { registerWalletRoutes } from "./routes/wallet.js";
import { registerPayoutDestinationRoutes } from "./routes/payout-destination.js"; import { setupAccountSecurity } from "./account-security-setup.js";
import { createPayoutCallbackClient, registerPayoutCallbackNotifyRoute, registerPayoutCallbackRoutes } from "./routes/payout-callback.js";
import { portalCoordinatorTransport } from "./routes/compute.js"; import { registerChatApiRoutes } from "./routes/chat.js"; import { createCloudBots } from "./cloud-bots/setup.js"; import { createCloudWorkspaces } from "./cloud-workspaces/setup.js"; import { workspaceActivityLookups } from "./wallet-activity.js"; import { portalCloudInference } from "./cloud-bots/inference.js";
import { registerReviewRoutes } from "./routes/reviews.js";
import { registerMarketRoutes } from "./routes/market.js";
import { createLatestAgentVersion, ownMachineModels, registerMachineRoutes } from "./routes/machines.js";
import { registerNetworkWorldRoutes } from "./routes/network-world.js";
import { registerPayoutRoutes } from "./routes/payouts.js";
import { registerRevenueRoutes } from "./routes/revenue.js";
import { registerNetworkAdminRoutes } from "./routes/network-admin.js"; import { setupPortalAlerting } from "./alerts.js"; import { setupPortalSocial } from "./social.js"; import { setupPortalGrowth } from "./growth.js";
import { registerAdminUserRoutes } from "./routes/admin-users.js"; import { setupTaxInfo, taxCoordinatorClient } from "./tax/setup.js";
import { fetchAccountBalances, startUnverifiedPurge } from "./account-admin.js";
import { registerWalletApiRoutes } from "./routes/wallet-api.js"; import { setupPlans } from "./plans/setup.js";
import { registerConversationRoutes } from "./routes/conversations.js"; import { registerShareInboxRoutes } from "./routes/share-inbox.js";
import { registerLegalRoutes } from "./routes/legal.js";
import { registerEscalationRoutes } from "./routes/escalations.js"; import { registerOnboardingRoutes } from "./routes/onboarding.js";
// Kept for existing importers (tests/portal/download-page.test.ts).
export { detectOS } from "./pages/account.js";
import cors from "@fastify/cors";
import { randomUUID, createHash } from "node:crypto";
import { request } from "undici";
import { z } from "zod";
import { LISTEN_HOST, portalAllowOpenInternal } from "../common/env-guard.js";
import { createInternalAuth } from "./internal-auth.js";
import { configurePortalCoordinatorAuth, coordinatorRequest, serviceTokenHostPolicy } from "./coordinator-request.js";
import { outsideMemberHosts, registryFanoutUrls } from "./registry-coordinators.js";
import { portalCoordinatorCredentials } from "./coordinator-credentials.js";
import { coordinatorUrlAllowed, coordinatorUrlPolicyFromEnv, filterCoordinatorUrls } from "./coordinator-url-policy.js";
import { chatCapacityOptionsFromEnv, createChatCapacityDirectory } from "./chat-capacity.js";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse
} from "@simplewebauthn/server";
import { PortalStore } from "./store.js";
import {
  sha256Hex,
  normalizeEmail,
  parseCookies,
  secureCompare,
  encodeCookie,
  clearCookies,
  readCookie,
  hashPassword,
  verifyPassword,
  decodeJwtPayload,
  claimIsTrue,
  base64UrlFromBuffer,
  bufferFromBase64Url,
  normalizeBase64UrlString,
  generateSixDigitCode,
  deriveIosDeviceIdFromNodeId,
  normalizePasskeyResponsePayload,
  deriveCredentialIdFromVerifyBody
} from "./portal-utils.js";
import { clientIp, parseOriginList, registerPortalSecurity } from "./security.js";
import { createCoordinatorPicker, discoveryConfigured, parseDiscoveryUrls, registerPortalRegistry } from "./coordinator-discovery.js";
import { getCoordinatorHostname, deleteDnsRecord } from "./dns-manager.js";
import { createPlatformCoordinatorPicker, OperatorShareCap, parsePlatformCoordinators } from "./platform-coordinators.js";
import { parseIpIntelligence } from "./ip-intelligence.js";
import { PgRegistryStore } from "./coordinator-registry-store.js";
import { passkeyAssertion } from "./routes/account-security.js"; import { setupAccountDeletion } from "./account-deletion-setup.js"; import type { AccountDeletion } from "./account-deletion.js";
import type { CoordinatorRegistryService } from "./coordinator-registry.js";
import { nativeRedirectMatches } from "./native-app-auth.js";
import { autoRequestHosting, autoRequestHostingSafe, hostApprovalPolicyFromEnv, isApprovedHost, registerHostRequestRoutes } from "./host-requests.js";
import { renderHostFormResult } from "./pages/host.js";
import { registerSecurityResearchForPortal, registerSecurityResearchInternalRoute } from "./security-research.js";
// #13: X-Forwarded-* is not trusted; the rate-limit client IP comes from clientIp() in security.ts
// (Fly-Client-IP behind PORTAL_TRUST_FLY_CLIENT_IP on Fly, else the socket address).
const app = Fastify({ ...serviceLoggerOptions("portal"), trustProxy: false });
exposeRequestId(app);
registerMetrics(app, "portal");
// A malformed request body is a 400, not a 500, and is not reported as a server error.
await registerErrorTracking(app, "portal", { ignore: isRequestValidationError });
registerRequestValidationErrors(app);

const DESKTOP_ORIGINS = [...DESKTOP_APP_ORIGINS];
await app.register(cors, {
  origin: DESKTOP_ORIGINS,
  credentials: true,
});

// #15: validated once at import; invalid values exit with every problem listed.
const C = loadConfigOrExit("portal", portalConfigSchema);
const store = PortalStore.fromEnv();

// #10: helmet (enforced CSP with per-request script nonces), CSRF origin check, rate limits.
// Registered before any route so per-route rate limits attach.
await registerPortalSecurity(app, {
  // Per-user chat limits (security.ts CHAT_RATE_LIMIT).
  rateLimitUserId: async (req) => (await getCurrentUser(req as any))?.userId,
  publicOrigin: (() => {
    try {
      return new URL(C.PORTAL_PUBLIC_URL).origin;
    } catch {
      return "http://127.0.0.1:4310";
    }
  })(),
  trustedOrigins: [...DESKTOP_ORIGINS, ...parseOriginList(C.PORTAL_TRUSTED_ORIGINS)],
  connectOrigins: parseOriginList(C.PORTAL_CONNECT_ORIGINS),
  enforceCsp: C.PORTAL_CSP_ENFORCE,
  // Cloudflare in front (docs/edge-and-redundancy.md): real client IPs + origin lock.
  edge: C.PORTAL_EDGE,
  originLockToken: C.PORTAL_ORIGIN_LOCK_TOKEN,
  serviceToken: C.PORTAL_SERVICE_TOKEN, serviceTokenPrevious: C.PORTAL_SERVICE_TOKEN_PREVIOUS, previousUntil: C.TOKEN_PREVIOUS_UNTIL,
  coordinatorToken: C.PORTAL_COORDINATOR_TOKEN,
  // Shared Postgres rate-limit counters across portal machines (memory store without a database).
  rateLimitPool: store?.pool,
});

const PORTAL_SERVICE_TOKEN = C.PORTAL_SERVICE_TOKEN ?? ""; const coordinatorAdminUrls = createCoordinatorAdminUrls(C.COORDINATOR_ADMIN_URLS, discoverCoordinatorUrlsForPortal); // admin-token calls go to internal URLs
const EXTERNAL_HTTP_TIMEOUT_MS = C.PORTAL_EXTERNAL_HTTP_TIMEOUT_MS;
const RESEND_API_KEY = C.RESEND_API_KEY ?? "";
const RESEND_FROM_EMAIL = C.RESEND_FROM_EMAIL ?? "";
const PORTAL_PUBLIC_URL = C.PORTAL_PUBLIC_URL;
const CONTROL_PLANE_URL = C.CONTROL_PLANE_URL ?? "";
const CONTROL_PLANE_ADMIN_TOKEN = C.CONTROL_PLANE_ADMIN_TOKEN ?? "";
// #35: ordered coordinator list (COORDINATOR_DISCOVERY_URLS, legacy COORDINATOR_DISCOVERY_URL),
// falling back to the EU seed; the first healthy one is cached for 60 s.
const COORDINATOR_DISCOVERY_URLS = parseDiscoveryUrls();
const pickDiscoveryCoordinator = createCoordinatorPicker({
  urls: COORDINATOR_DISCOVERY_URLS,
  probe: async (url) => {
    const res = await request(`${url}/health/runtime`, {
      method: "GET",
      headersTimeout: EXTERNAL_HTTP_TIMEOUT_MS,
      bodyTimeout: EXTERNAL_HTTP_TIMEOUT_MS
    });
    await res.body.dump();
    return res.statusCode >= 200 && res.statusCode < 300;
  }
});
// New agents are pointed only at the platform's own coordinators (src/portal/platform-coordinators.ts):
// PORTAL_PLATFORM_COORDINATOR_URLS, else COORDINATOR_DISCOVERY_URLS, plus verified EdgeCoder members of
// the signed registry once it is configured (set below, where the registry routes are registered).
let portalRegistry: CoordinatorRegistryService | null = null;
const pickPlatformCoordinator = createPlatformCoordinatorPicker({
  coordinators: parsePlatformCoordinators(),
  registry: () => portalRegistry,
  // Outside (community) members get new agents only with REGISTRY_STEER_OUTSIDE_MEMBERS, each operator capped.
  includeOutside: C.REGISTRY_STEER_OUTSIDE_MEMBERS,
  shareCap: new OperatorShareCap(C.REGISTRY_MAX_OPERATOR_SHARE_PCT / 100),
  probe: async (url) => {
    const res = await request(`${url}/health/runtime`, {
      method: "GET",
      headersTimeout: EXTERNAL_HTTP_TIMEOUT_MS,
      bodyTimeout: EXTERNAL_HTTP_TIMEOUT_MS
    });
    await res.body.dump();
    return res.statusCode >= 200 && res.statusCode < 300;
  }
});
const SESSION_TTL_MS = C.PORTAL_SESSION_TTL_MS;
const EMAIL_VERIFY_TTL_MS = C.PORTAL_EMAIL_VERIFY_TTL_MS;
const PASSKEY_CHALLENGE_TTL_MS = C.PASSKEY_CHALLENGE_TTL_MS;
const WALLET_SEND_MFA_TTL_MS = C.WALLET_SEND_MFA_TTL_MS;
const OAUTH_MICROSOFT_PROMPT = C.OAUTH_MICROSOFT_PROMPT;
const DEFAULT_PORTAL_HOST = (() => {
  try {
    return new URL(PORTAL_PUBLIC_URL).hostname || "localhost";
  } catch {
    return "localhost";
  }
})();
const PASSKEY_RP_ID = C.PASSKEY_RP_ID ?? DEFAULT_PORTAL_HOST;
const PASSKEY_RP_NAME = C.PASSKEY_RP_NAME;
const PASSKEY_ORIGIN = C.PASSKEY_ORIGIN ?? (() => {
  try {
    return new URL(PORTAL_PUBLIC_URL).origin;
  } catch {
    return PORTAL_PUBLIC_URL;
  }
})();
const PASSKEY_ALLOWED_ORIGINS = (() => {
  const configured = (C.PASSKEY_ALLOWED_ORIGINS ?? PASSKEY_ORIGIN)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const normalized = new Set<string>();
  for (const value of configured) {
    try {
      normalized.add(new URL(value).origin);
    } catch {
      // ignore malformed origin entries
    }
  }
  try {
    normalized.add(new URL(PORTAL_PUBLIC_URL).origin);
  } catch {
    // ignore malformed portal public URL
  }
  if (normalized.size === 0) normalized.add(PASSKEY_ORIGIN);
  return [...normalized];
})();
// #16 urls.js and #15 config: page modules share GITHUB_REPO_URL/DOCS_SITE_URL from urls.js
// (same env + defaults); C still validates both at startup (DOCS_SITE_URL is required in production).
import { DOCS_SITE_URL, GITHUB_REPO_URL } from "./pages/urls.js";
const WALLET_DEFAULT_NETWORK = C.WALLET_DEFAULT_NETWORK;
const NODE_ENV = C.NODE_ENV;
const COORDINATOR_OPERATIONS_OWNER_EMAILS = new Set(
  (C.COORDINATOR_OPERATIONS_OWNER_EMAILS ?? "")
    .split(",")
    .map((value) => normalizeEmail(value))
    .filter(Boolean)
);
const SYSTEM_ADMIN_EMAILS = new Set(
  (C.SYSTEM_ADMIN_EMAILS ?? "")
    .split(",")
    .map((value) => normalizeEmail(value))
    .filter(Boolean)
);
const COORDINATOR_ADMIN_EMAILS = new Set(
  (C.COORDINATOR_ADMIN_EMAILS ?? "")
    .split(",")
    .map((value) => normalizeEmail(value))
    .filter(Boolean)
);

export type ProviderName = "google" | "microsoft" | "github";
const IOS_OAUTH_CALLBACK_PREFIX = C.IOS_OAUTH_CALLBACK_PREFIX;
const MOBILE_OAUTH_TOKEN_TTL_MS = C.MOBILE_OAUTH_TOKEN_TTL_MS;
const mobileOauthSessionTokens = new Map<string, { userId: string; expiresAtMs: number; appChallenge?: string }>();

type OauthProviderConfig = {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  userinfoUrl?: string;
  scopes: string;
};

const oauthProviders: Record<ProviderName, OauthProviderConfig> = {
  google: {
    clientId: C.OAUTH_GOOGLE_CLIENT_ID ?? "",
    clientSecret: C.OAUTH_GOOGLE_CLIENT_SECRET ?? "",
    authorizeUrl: C.OAUTH_GOOGLE_AUTHORIZE_URL,
    tokenUrl: C.OAUTH_GOOGLE_TOKEN_URL,
    userinfoUrl: C.OAUTH_GOOGLE_USERINFO_URL,
    scopes: "openid email profile"
  },
  microsoft: {
    clientId: C.OAUTH_MICROSOFT_CLIENT_ID ?? "",
    clientSecret: C.OAUTH_MICROSOFT_CLIENT_SECRET ?? "",
    authorizeUrl:
      C.OAUTH_MICROSOFT_AUTHORIZE_URL,
    tokenUrl:
      C.OAUTH_MICROSOFT_TOKEN_URL,
    userinfoUrl: C.OAUTH_MICROSOFT_USERINFO_URL,
    scopes: "openid email profile"
  },
  github: {
    clientId: C.OAUTH_GITHUB_CLIENT_ID ?? "",
    clientSecret: C.OAUTH_GITHUB_CLIENT_SECRET ?? "",
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    userinfoUrl: "https://api.github.com/user",
    scopes: "repo user",
  },
};

function validatePortalSecurityConfig(): void {
  if (!Number.isFinite(PASSKEY_CHALLENGE_TTL_MS) || PASSKEY_CHALLENGE_TTL_MS <= 0) {
    throw new Error("PASSKEY_CHALLENGE_TTL_MS must be a positive number.");
  }

  if (NODE_ENV !== "production") return;

  const problems = portalProductionProblems(C, discoveryConfigured());
  if (!PASSKEY_RP_ID) problems.push("PASSKEY_RP_ID is required in production.");
  if (!PASSKEY_ORIGIN) problems.push("PASSKEY_ORIGIN is required in production.");
  if (problems.length > 0) throw new Error(problems.join(" "));

  if (PASSKEY_ALLOWED_ORIGINS.some((origin) => !/^https:\/\//i.test(origin))) {
    throw new Error("PASSKEY_ALLOWED_ORIGINS must use https in production.");
  }
  assertOauthStateSecret(); // #88: every instance must share the OAuth state HMAC key
}

function normalizeNativeOauthRedirect(value: string | undefined): string | null {
  if (!value) return null;
  const candidate = value.trim();
  if (!candidate) return null;
  try {
    return nativeRedirectMatches(candidate, IOS_OAUTH_CALLBACK_PREFIX) ? candidate : null;
  } catch {
    return null;
  }
}

async function issueMobileOauthSessionToken(userId: string, appChallenge?: string): Promise<string> { // in Postgres: any instance can redeem it
  const token = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  const expiresAtMs = Date.now() + MOBILE_OAUTH_TOKEN_TTL_MS;
  if (store) await store.issueMobileOauthToken(sha256Hex(token), userId, expiresAtMs, appChallenge);
  else mobileOauthSessionTokens.set(token, { userId, expiresAtMs, ...(appChallenge ? { appChallenge } : {}) });
  return token;
}

async function consumeMobileOauthSessionToken(token: string): Promise<{ userId: string; appChallenge?: string } | null> {
  if (store) return store.consumeMobileOauthToken(sha256Hex(token));
  const record = mobileOauthSessionTokens.get(token);
  mobileOauthSessionTokens.delete(token);
  return record && record.expiresAtMs > Date.now() ? { userId: record.userId, ...(record.appChallenge ? { appChallenge: record.appChallenge } : {}) } : null;
}

function uint8ArrayFromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const buffer = Buffer.from(value, "base64url");
  return new Uint8Array(Array.from(buffer.values())) as Uint8Array<ArrayBuffer>;
}

const { sendMachineMovedEmail, sendPlanReminderEmail, sendOauthLinkConfirmEmail, sendOauthConnectedEmail, sendOauthLinkClaimNoticeEmail, sendHostRequestAdminEmail, sendHostApprovedEmail, sendVerificationEmail, sendWalletSendMfaCodeEmail, sendPasswordResetEmail, sendPasswordResetSsoNoticeEmail, sendPayoutDestinationCodeEmail, sendWithdrawCodeEmail, sendPayoutCallbackChangedEmail, sendPayoutCallbackCodeEmail, sendPayoutDestinationConfirmEmail, sendPayoutDestinationAddedEmail, sendWithdrawalReceiptEmail, sendAccountLockedEmail, sendTwoFactorChangedEmail, sendAccountDeletionCodeEmail, sendAccountDeletionScheduledEmail, sendAccountDeletedEmail, sendSecurityCodeEmail } = createPortalMailer(
  {
    resendApiKey: RESEND_API_KEY,
    resendFromEmail: RESEND_FROM_EMAIL,
    portalPublicUrl: PORTAL_PUBLIC_URL,
    walletSendMfaTtlMs: WALLET_SEND_MFA_TTL_MS
  },
  { warn: (msg) => app.log.warn(msg) }
);

async function getCurrentUser(req: { headers: Record<string, unknown> }) {
  if (!store) return null;
  const cookies = parseCookies(typeof req.headers.cookie === "string" ? req.headers.cookie : undefined);
  let sessionToken = readCookie(cookies, "edgecoder_portal_session");
  // Fall back to Bearer token (for desktop app persistence)
  if (!sessionToken) {
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    if (auth.startsWith("Bearer ")) sessionToken = auth.slice(7);
  }
  if (!sessionToken) return null;
  const session = await store.getSessionByTokenHash(sha256Hex(sessionToken));
  if (!session) return null;
  const user = await store.getUserById(session.userId);
  if (!user) return null;
  return user;
}

const PORTAL_ALLOW_OPEN_INTERNAL = portalAllowOpenInternal();

// #40: empty token -> 503 (open only with PORTAL_ALLOW_OPEN_INTERNAL=1 outside production);
// constant-time compare. Reads accept the service or coordinator token; approval mutations also
// need the control-plane admin credential (src/portal/internal-auth.ts).
// Coordinators sign their /internal calls with their own key; PORTAL_COORDINATOR_TOKEN is deprecated (coordinator-credentials.ts).
const coordinatorCredentials = portalCoordinatorCredentials({ pool: store?.pool ?? null, registryMembers: () => portalRegistry?.members() ?? [], enrollment: async (id) => (store ? store.getNodeEnrollment(id) : null), sha256Hex, log: (msg, extra) => app.log.info(extra, msg) });
const { requireInternalToken, gateInternal, verifyInternalCaller, signedCoordinatorOf, requireControlPlaneAdmin, callerKind } = createInternalAuth({
  serviceToken: PORTAL_SERVICE_TOKEN, coordinatorToken: C.PORTAL_COORDINATOR_TOKEN, acceptCoordinatorToken: C.PORTAL_COORDINATOR_TOKEN_ACCEPTED, coordinatorCredentials, log: app.log,
  adminToken: CONTROL_PLANE_ADMIN_TOKEN,
  allowOpenWhenUnset: PORTAL_ALLOW_OPEN_INTERNAL, serviceTokenPrevious: C.PORTAL_SERVICE_TOKEN_PREVIOUS, adminTokenPrevious: C.CONTROL_PLANE_ADMIN_TOKEN_PREVIOUS, previousUntil: C.TOKEN_PREVIOUS_UNTIL // rotation
});

async function resolveIpIntelligence(sourceIp?: string): Promise<{ countryCode?: string; vpnDetected?: boolean }> {
  const ip = sourceIp?.trim();
  if (!ip) return {};
  const url = `https://api.ipapi.is/?q=${encodeURIComponent(ip)}`;
  try {
    const res = await request(url, { method: "GET" });
    if (res.statusCode < 200 || res.statusCode >= 300) return {};
    // Network run 22: the code may be nested or absent (keyless answer: the country's name only).
    return parseIpIntelligence(await res.body.json());
  } catch {
    return {};
  }
}

// The control plane's credit-account routes: CONTROL_PLANE_URL, else CONTROL_PLANE_ADMIN_URLS (control-plane-admin.ts).
const CREDIT_ADMIN_URLS = controlPlaneAdminUrls(CONTROL_PLANE_URL, { CONTROL_PLANE_ADMIN_URLS: C.CONTROL_PLANE_ADMIN_URLS });
let creditAdminUnsetLogged = false;
async function ensureCreditAccountForUser(user: { userId: string; email: string }) {
  const res = await postControlPlaneAdmin({
    urls: CREDIT_ADMIN_URLS,
    token: CONTROL_PLANE_ADMIN_TOKEN,
    path: "/credits/accounts",
    body: { accountId: `acct-${user.userId}`, displayName: user.email, ownerUserId: user.userId },
    timeoutMs: EXTERNAL_HTTP_TIMEOUT_MS
  });
  if (!res.reason || (res.reason === "not_configured" && creditAdminUnsetLogged)) return;
  if (res.reason === "not_configured") creditAdminUnsetLogged = true;
  app.log.warn({ userId: user.userId, status: res.status, reason: res.reason }, "credit_account_ensure_failed");
}

async function createSessionForUser(userId: string, reply: any): Promise<string> {
  const sessionToken = randomUUID();
  await store?.createSession({
    sessionId: randomUUID(),
    userId,
    tokenHash: sha256Hex(sessionToken),
    expiresAtMs: Date.now() + SESSION_TTL_MS
  });
  // #88: append, so a cookie set earlier in the same response (OAuth state clear) survives.
  appendSetCookie(reply, encodeCookie("edgecoder_portal_session", sessionToken, Math.floor(SESSION_TTL_MS / 1000)));
  return sessionToken;
}

async function loadIosNetworkSummary(): Promise<unknown> {
  if (!CONTROL_PLANE_URL || !CONTROL_PLANE_ADMIN_TOKEN) return null;
  try {
    const res = await request(`${CONTROL_PLANE_URL}/network/summary`, {
      method: "GET",
      headers: controlPlaneHeaders()
    });
    if (res.statusCode < 200 || res.statusCode >= 300) return null;
    return await res.body.json();
  } catch {
    return null;
  }
}

function controlPlaneHeaders(contentType = false): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${CONTROL_PLANE_ADMIN_TOKEN}`
  };
  if (PORTAL_SERVICE_TOKEN) headers["x-portal-service-token"] = PORTAL_SERVICE_TOKEN;
  if (contentType) headers["content-type"] = "application/json";
  return headers;
}

type PortalAccessContext = {
  isSystemAdmin: boolean;
  isCoordinatorAdmin: boolean;
  ownsCoordinatorNode: boolean;
  canViewCoordinatorOps: boolean;
  canManageCoordinatorOps: boolean;
};

async function buildAccessContext(user: { userId: string; email: string; role?: "user" | "admin"; emailVerified?: boolean }): Promise<PortalAccessContext> {
  // Email allowlists apply only to a verified address (an unverified one proves nothing).
  const normalizedEmail = user.emailVerified === true ? normalizeEmail(user.email) : "";
  const dbAdmin = user.role === "admin";
  const isSystemAdmin = dbAdmin || SYSTEM_ADMIN_EMAILS.has(normalizedEmail);
  const isCoordinatorAdmin = isSystemAdmin || COORDINATOR_ADMIN_EMAILS.has(normalizedEmail);
  const nodes = await store?.listNodesByOwner(user.userId);
  const ownsCoordinatorNode = Boolean(nodes?.some((node) => node.nodeKind === "coordinator"));
  const canViewCoordinatorOps =
    isSystemAdmin ||
    isCoordinatorAdmin ||
    ownsCoordinatorNode ||
    COORDINATOR_OPERATIONS_OWNER_EMAILS.has(normalizedEmail);
  const canManageCoordinatorOps = isSystemAdmin || isCoordinatorAdmin;
  return {
    isSystemAdmin,
    isCoordinatorAdmin,
    ownsCoordinatorNode,
    canViewCoordinatorOps,
    canManageCoordinatorOps
  };
}

async function requireCoordinatorOperationsUser(req: any, reply: any) {
  if (!store) {
    reply.code(503).send({ error: "portal_database_not_configured" });
    return null;
  }
  const user = await getCurrentUser(req);
  if (!user) {
    reply.code(401).send({ error: "not_authenticated" });
    return null;
  }
  const access = await buildAccessContext(user);
  if (!access.canViewCoordinatorOps) {
    reply.code(403).send({ error: "coordinator_operations_forbidden" });
    return null;
  }
  return { user, access };
}

async function loadWalletSnapshotForUser(userId: string): Promise<unknown> {
  if (!CONTROL_PLANE_URL || !CONTROL_PLANE_ADMIN_TOKEN) {
    return { credits: null, creditHistory: [], wallets: [], paymentIntents: [] };
  }
  const accountId = `acct-${userId}`;
  const cpTimeout = { headersTimeout: EXTERNAL_HTTP_TIMEOUT_MS, bodyTimeout: EXTERNAL_HTTP_TIMEOUT_MS };
  try {
    const [creditResult, historyResult, walletResult, quoteResult] = await Promise.allSettled([
      request(`${CONTROL_PLANE_URL}/credits/${accountId}/balance`, {
        method: "GET",
        headers: controlPlaneHeaders(),
        ...cpTimeout
      }),
      request(`${CONTROL_PLANE_URL}/credits/${accountId}/history`, {
        method: "GET",
        headers: controlPlaneHeaders(),
        ...cpTimeout
      }),
      request(`${CONTROL_PLANE_URL}/wallets/${accountId}`, {
        method: "GET",
        headers: controlPlaneHeaders(),
        ...cpTimeout
      }),
      request(`${CONTROL_PLANE_URL}/economy/credits/${accountId}/quote`, {
        method: "GET",
        headers: controlPlaneHeaders(),
        ...cpTimeout
      })
    ]);
    const creditRes = creditResult.status === "fulfilled" ? creditResult.value : null;
    const historyRes = historyResult.status === "fulfilled" ? historyResult.value : null;
    const walletRes = walletResult.status === "fulfilled" ? walletResult.value : null;
    const quoteRes = quoteResult.status === "fulfilled" ? quoteResult.value : null;
    const credits = creditRes && creditRes.statusCode >= 200 && creditRes.statusCode < 300 ? await creditRes.body.json() : null;
    const historyPayload = historyRes && historyRes.statusCode >= 200 && historyRes.statusCode < 300
      ? ((await historyRes.body.json()) as { history?: unknown[] })
      : { history: [] };
    const walletPayload = walletRes && walletRes.statusCode >= 200 && walletRes.statusCode < 300
      ? ((await walletRes.body.json()) as { wallets?: unknown[]; paymentIntents?: unknown[] })
      : { wallets: [], paymentIntents: [] };
    const quote = quoteRes && quoteRes.statusCode >= 200 && quoteRes.statusCode < 300 ? await quoteRes.body.json() : null;
    return {
      credits,
      quote,
      creditHistory: historyPayload.history ?? [],
      wallets: walletPayload.wallets ?? [],
      paymentIntents: walletPayload.paymentIntents ?? []
    };
  } catch {
    return { credits: null, quote: null, creditHistory: [], wallets: [], paymentIntents: [] };
  }
}

/**
 * Job counts and runtime state of one of the user's agents, for the iOS app. No earnings, balance or
 * payout figures: the iPhone does not show what hosting earned.
 */
async function loadIosAgentActivity(agentId: string): Promise<{
  contribution: { contributedTaskCount: number };
  runtime: {
    connected: boolean;
    health?: string;
    mode?: string;
    localModelProvider?: string;
    maxConcurrentTasks?: number;
    swarmEnabled?: boolean;
    ideEnabled?: boolean;
  } | null;
  recentTaskIds: string[];
}> {
  const empty = { contribution: { contributedTaskCount: 0 }, runtime: null, recentTaskIds: [] };
  if (!CONTROL_PLANE_URL || !CONTROL_PLANE_ADMIN_TOKEN) return empty;
  try {
    const [historyRes, catalogRes] = await Promise.all([
      request(`${CONTROL_PLANE_URL}/credits/${encodeURIComponent(agentId)}/history`, {
        method: "GET",
        headers: controlPlaneHeaders()
      }),
      request(`${CONTROL_PLANE_URL}/agents/catalog`, {
        method: "GET",
        headers: controlPlaneHeaders()
      })
    ]);
    const historyPayload = historyRes.statusCode >= 200 && historyRes.statusCode < 300
      ? ((await historyRes.body.json()) as { history?: Array<{ reason?: string; relatedTaskId?: string }> })
      : { history: [] };
    const catalog = catalogRes.statusCode >= 200 && catalogRes.statusCode < 300
      ? ((await catalogRes.body.json()) as { agents?: Array<Record<string, unknown>> })
      : { agents: [] };
    const contributedTaskIds = Array.from(
      new Set(
        (historyPayload.history ?? [])
          .filter((tx) => tx?.reason === "compute_contribution" && tx?.relatedTaskId)
          .map((tx) => String(tx.relatedTaskId))
      )
    );
    const runtimeAgent = (catalog.agents ?? []).find((item) => String(item?.agentId ?? "") === agentId) ?? null;
    return {
      contribution: { contributedTaskCount: contributedTaskIds.length },
      runtime: runtimeAgent
        ? {
            connected: true,
            health: typeof runtimeAgent.health === "string" ? runtimeAgent.health : undefined,
            mode: typeof runtimeAgent.mode === "string" ? runtimeAgent.mode : undefined,
            localModelProvider:
              typeof runtimeAgent.localModelProvider === "string" ? runtimeAgent.localModelProvider : undefined,
            maxConcurrentTasks:
              typeof runtimeAgent.maxConcurrentTasks === "number" ? runtimeAgent.maxConcurrentTasks : undefined,
            swarmEnabled: typeof runtimeAgent.swarmEnabled === "boolean" ? runtimeAgent.swarmEnabled : undefined,
            ideEnabled: typeof runtimeAgent.ideEnabled === "boolean" ? runtimeAgent.ideEnabled : undefined
          }
        : { connected: false },
      recentTaskIds: contributedTaskIds.slice(-5).reverse()
    };
  } catch {
    return empty;
  }
}

// Every caller attaches the portal service token to these URLs, so only allowlisted https
// coordinators are returned (src/portal/coordinator-url-policy.ts).
const COORDINATOR_URL_POLICY = coordinatorUrlPolicyFromEnv(process.env, COORDINATOR_DISCOVERY_URLS);

async function discoverCoordinatorUrlsForPortal(): Promise<string[]> {
  return filterCoordinatorUrls(await discoverCoordinatorUrlsUnfiltered(), COORDINATOR_URL_POLICY);
}
const allowlistedCoordinatorUrls = async () => [...COORDINATOR_DISCOVERY_URLS, ...(await controlPlaneCoordinatorUrls())].filter((url) => coordinatorUrlAllowed(url, COORDINATOR_URL_POLICY));
// Lookups of live machines ask every coordinator, the healthy pick first (coordinator-fanout.ts).
const everyCoordinatorUrl = everyCoordinator(discoverCoordinatorUrlsForPortal, allowlistedCoordinatorUrls);
// PORTAL_REGISTRY_COORDINATORS: the registry's active outside members join the machine lookups (registry-coordinators.ts).
const everyCoordinatorUrlWithRegistry = everyCoordinator(discoverCoordinatorUrlsForPortal, async () => [...(await allowlistedCoordinatorUrls()), ...registryFanoutUrls(portalRegistry?.snapshot().coordinators ?? [], { enabled: C.PORTAL_REGISTRY_COORDINATORS })]);
// Portal calls are signed per coordinator; the service token never goes to an outside registry member (coordinator-request.ts).
configurePortalCoordinatorAuth({ tokenAllowed: serviceTokenHostPolicy(COORDINATOR_URL_POLICY, () => outsideMemberHosts(portalRegistry?.members() ?? [])) });

/** The control plane's coordinator list, allowlisted; empty when it is not configured or did not answer. */
async function controlPlaneCoordinatorUrls(): Promise<string[]> {
  if (CONTROL_PLANE_URL) {
    try {
      const res = await request(`${CONTROL_PLANE_URL}/network/coordinators`, {
        method: "GET",
        headers: controlPlaneHeaders(),
        headersTimeout: EXTERNAL_HTTP_TIMEOUT_MS,
        bodyTimeout: EXTERNAL_HTTP_TIMEOUT_MS
      });
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const payload = (await res.body.json()) as {
          coordinators?: Array<{ coordinatorUrl?: string }>;
        };
        const urls = (payload.coordinators ?? [])
          .map((item) => String(item.coordinatorUrl ?? "").trim())
          .filter(Boolean)
          .filter((value, index, arr) => arr.indexOf(value) === index)
          .filter((value) => coordinatorUrlAllowed(value, COORDINATOR_URL_POLICY));
        return urls;
      }
    } catch {
      // fall through
    }
  }
  return [];
}

async function discoverCoordinatorUrlsUnfiltered(): Promise<string[]> {
  // Try control plane API first. None allowlisted: fall back to the configured discovery list below.
  const fromControlPlane = await controlPlaneCoordinatorUrls();
  if (fromControlPlane.length > 0) return fromControlPlane;

  // Fall back to the configured discovery list (#35): first healthy URL, else the first entry.
  const healthy = await pickDiscoveryCoordinator();
  if (healthy) return [healthy];
  return COORDINATOR_DISCOVERY_URLS.slice(0, 1);
}

async function fetchCoordinatorFederatedSummary(input: {
  ownerEmail?: string;
}): Promise<{
  nodes: Array<{
    nodeId: string;
    nodeKind: "agent" | "coordinator";
    ownerEmail?: string;
    emailVerified?: boolean;
    nodeApproved?: boolean;
    active?: boolean;
    sourceIp?: string;
    countryCode?: string;
    vpnDetected?: boolean;
    lastSeenMs?: number;
    updatedAtMs?: number;
  }>;
  checkpointHashes: string[];
  finalityStates: string[];
  anchorTxRefs: string[];
  reachedCoordinators: number;
  stale: boolean;
}> {
  const coordinatorUrls = await discoverCoordinatorUrlsForPortal();
  if (coordinatorUrls.length === 0) {
    return { nodes: [], checkpointHashes: [], finalityStates: [], anchorTxRefs: [], reachedCoordinators: 0, stale: true };
  }
  const headers: Record<string, string> = {};
  if (PORTAL_SERVICE_TOKEN) headers["x-portal-service-token"] = PORTAL_SERVICE_TOKEN;
  const ownerEmailQuery = input.ownerEmail ? `?ownerEmail=${encodeURIComponent(input.ownerEmail)}` : "";
  const responses = await Promise.all(
    coordinatorUrls.map(async (baseUrl) => {
      try {
        const res = await coordinatorRequest(`${baseUrl.replace(/\/$/, "")}/stats/projections/summary${ownerEmailQuery}`, {
          method: "GET",
          headers,
          headersTimeout: EXTERNAL_HTTP_TIMEOUT_MS,
          bodyTimeout: EXTERNAL_HTTP_TIMEOUT_MS
        });
        if (res.statusCode < 200 || res.statusCode >= 300) return null;
        return (await res.body.json()) as {
          latestCheckpoint?: { hash?: string };
          finality?: {
            finalityState?: string;
            anchor?: { txRef?: string };
          };
          nodes?: Array<{
            nodeId: string;
            nodeKind: "agent" | "coordinator";
            ownerEmail?: string;
            emailVerified?: boolean;
            nodeApproved?: boolean;
            active?: boolean;
            sourceIp?: string;
            countryCode?: string;
            vpnDetected?: boolean;
            lastSeenMs?: number;
            updatedAtMs?: number;
          }>;
        };
      } catch {
        return null;
      }
    })
  );
  const reached = responses.filter((r) => Boolean(r));
  const checkpointHashes = reached
    .map((r) => String(r?.latestCheckpoint?.hash ?? "").trim())
    .filter(Boolean)
    .filter((value, index, arr) => arr.indexOf(value) === index);
  const finalityStates = reached
    .map((r) => String(r?.finality?.finalityState ?? "").trim())
    .filter(Boolean)
    .filter((value, index, arr) => arr.indexOf(value) === index);
  const anchorTxRefs = reached
    .map((r) => String(r?.finality?.anchor?.txRef ?? "").trim())
    .filter(Boolean)
    .filter((value, index, arr) => arr.indexOf(value) === index);
  const mergedByNodeId = new Map<
    string,
    {
      nodeId: string;
      nodeKind: "agent" | "coordinator";
      ownerEmail?: string;
      emailVerified?: boolean;
      nodeApproved?: boolean;
      active?: boolean;
      sourceIp?: string;
      countryCode?: string;
      vpnDetected?: boolean;
      lastSeenMs?: number;
      updatedAtMs?: number;
    }
  >();
  for (const result of reached) {
    for (const node of result?.nodes ?? []) {
      const existing = mergedByNodeId.get(node.nodeId);
      if (!existing || Number(node.updatedAtMs ?? 0) >= Number(existing.updatedAtMs ?? 0)) {
        mergedByNodeId.set(node.nodeId, node);
      }
    }
  }
  return {
    nodes: [...mergedByNodeId.values()],
    checkpointHashes,
    finalityStates,
    anchorTxRefs,
    reachedCoordinators: reached.length,
    stale: reached.length === 0 || checkpointHashes.length > 1 || finalityStates.length > 1
  };
}

async function loadNetworkInsightsForUser(): Promise<{
  issuance: { epoch: Record<string, unknown> | null; allocations: Array<Record<string, unknown>> };
  modelMesh: { models: Array<Record<string, unknown>>; generatedAtMs?: number };
}> {
  if (!CONTROL_PLANE_URL || !CONTROL_PLANE_ADMIN_TOKEN) {
    return { issuance: { epoch: null, allocations: [] }, modelMesh: { models: [] } };
  }
  try {
    const [issuanceRes, modelsRes] = await Promise.all([
      request(`${CONTROL_PLANE_URL}/economy/issuance/current`, {
        method: "GET",
        headers: controlPlaneHeaders()
      }),
      request(`${CONTROL_PLANE_URL}/agent-mesh/models/available`, {
        method: "GET",
        headers: controlPlaneHeaders()
      })
    ]);
    const issuancePayload =
      issuanceRes.statusCode >= 200 && issuanceRes.statusCode < 300
        ? ((await issuanceRes.body.json()) as { epoch?: Record<string, unknown> | null; allocations?: Array<Record<string, unknown>> })
        : { epoch: null, allocations: [] };
    const modelsPayload =
      modelsRes.statusCode >= 200 && modelsRes.statusCode < 300
        ? ((await modelsRes.body.json()) as { models?: Array<Record<string, unknown>>; generatedAtMs?: number })
        : { models: [] };
    return {
      issuance: {
        epoch: issuancePayload.epoch ?? null,
        allocations: issuancePayload.allocations ?? []
      },
      modelMesh: {
        models: modelsPayload.models ?? [],
        generatedAtMs: modelsPayload.generatedAtMs
      }
    };
  } catch {
    return { issuance: { epoch: null, allocations: [] }, modelMesh: { models: [] } };
  }
}

app.get("/health", QUIET_ROUTE /* no request lines, only warnings and errors */, async () => ({ ok: true, portalDb: Boolean(store) }));

// Apple App Site Association for passkey webcredentials (iOS app ↔ domain link)
registerWellKnownRoutes(app);
const passkeyStepUpDeps = { rpId: PASSKEY_RP_ID, allowedOrigins: PASSKEY_ALLOWED_ORIGINS, challengeTtlMs: PASSKEY_CHALLENGE_TTL_MS, generateAuthenticationOptions, verifyAuthenticationResponse, uint8ArrayFromBase64Url, normalizePasskeyResponsePayload, deriveCredentialIdFromVerifyBody };
const { accountSecurity, secondFactor, factorEnrolGate, payoutRegistrar, codeStepUp, githubTokenStepUp } = /* 2FA, payout destination cooling-off, receipts, lock */ setupAccountSecurity(app, { store, config: C, getCurrentUser, buildAccessContext, registrar: { controlPlaneUrl: CONTROL_PLANE_URL, controlPlaneAdminToken: CONTROL_PLANE_ADMIN_TOKEN, portalServiceToken: PORTAL_SERVICE_TOKEN, timeoutMs: EXTERNAL_HTTP_TIMEOUT_MS, discoverCoordinatorUrls: discoverCoordinatorUrlsForPortal }, passkey: passkeyStepUpDeps, mail: { sendDestinationAdded: sendPayoutDestinationAddedEmail, sendAccountLocked: sendAccountLockedEmail, sendTwoFactorChanged: sendTwoFactorChangedEmail, sendSecurityCode: sendSecurityCodeEmail }, verifyPassword });

const portalGrowth = setupPortalGrowth(app, { pool: store?.pool ?? null, portalUrl: PORTAL_PUBLIC_URL, getCurrentUser, buildAccessContext }); // Growth signals (src/portal/growth.ts): campaign visit counts, sign-up alerts, the daily digest
const welcomeGrants = portalWelcomeGrants({ controlPlaneUrl: CONTROL_PLANE_URL, adminToken: CONTROL_PLANE_ADMIN_TOKEN, ensureAccount: ensureCreditAccountForUser, log: (msg, extra) => app.log.info(extra, msg) }); /* welcome cSats (welcome-grant.ts); a missed grant is retried on sign-in and /me */ const authRouteDeps = { onSignup: portalGrowth.onSignup, onEmailVerified: welcomeGrants.onEmailVerified, onSignedIn: welcomeGrants.retryIfMissing, EMAIL_VERIFY_TTL_MS, OAUTH_MICROSOFT_PROMPT, PASSKEY_ALLOWED_ORIGINS, PASSKEY_RP_ID, PORTAL_PUBLIC_URL, claimIsTrue, clearCookies, consumeMobileOauthSessionToken, createSessionForUser, encodeCookie, secureCompare, decodeJwtPayload, ensureCreditAccountForUser, getCurrentUser, hashPassword, issueMobileOauthSessionToken, normalizeEmail, normalizeNativeOauthRedirect, oauthProviders, parseCookies, readCookie, sendPasswordResetEmail, sendPasswordResetSsoNoticeEmail, sendVerificationEmail, sendOauthLinkConfirmEmail, sendOauthConnectedEmail, sendOauthLinkClaimNoticeEmail, sha256Hex, store, verifyPassword, githubTokenStepUp, signInSecurity: accountSecurity, clientIp: (req: FastifyRequest) => clientIp(req, { ...process.env, edge: C.PORTAL_EDGE, originLockToken: C.PORTAL_ORIGIN_LOCK_TOKEN }) };
export type AuthRoutesDeps = typeof authRouteDeps;
registerAuthRoutes(app, authRouteDeps);

const passkeyRouteDeps = { PASSKEY_ALLOWED_ORIGINS, PASSKEY_CHALLENGE_TTL_MS, PASSKEY_RP_ID, PASSKEY_RP_NAME, base64UrlFromBuffer, createSessionForUser, deriveCredentialIdFromVerifyBody, generateAuthenticationOptions, generateRegistrationOptions, getCurrentUser, normalizeEmail, normalizePasskeyResponsePayload, factorEnrolGate, store, uint8ArrayFromBase64Url, verifyAuthenticationResponse, verifyRegistrationResponse };
export type PasskeyRoutesDeps = typeof passkeyRouteDeps;
registerPasskeyRoutes(app, passkeyRouteDeps);
const walletRouteDeps = { PASSKEY_ALLOWED_ORIGINS, PASSKEY_RP_ID, RESEND_API_KEY, RESEND_FROM_EMAIL, WALLET_DEFAULT_NETWORK, WALLET_SEND_MFA_TTL_MS, generateAuthenticationOptions, generateSixDigitCode, getCurrentUser, secureCompare, sendWalletSendMfaCodeEmail, sha256Hex, store, uint8ArrayFromBase64Url, verifyAuthenticationResponse };
export type WalletRoutesDeps = typeof walletRouteDeps;
registerWalletRoutes(app, walletRouteDeps);
// Lightning callback pinning (routes/payout-callback.ts): banner state, emailed-code confirm, owner notice.
const payoutCallbackClient = createPayoutCallbackClient({ portalServiceToken: PORTAL_SERVICE_TOKEN, timeoutMs: EXTERNAL_HTTP_TIMEOUT_MS, discoverCoordinatorUrls: discoverCoordinatorUrlsForPortal });
registerPayoutCallbackRoutes(app, {
  store, getCurrentUser, client: payoutCallbackClient, codeTtlMs: WALLET_SEND_MFA_TTL_MS, emailConfigured: Boolean(RESEND_API_KEY && RESEND_FROM_EMAIL),
  sendCode: sendPayoutCallbackCodeEmail, generateSixDigitCode, sha256Hex, secureCompare, security: accountSecurity, secondFactor
});
registerPayoutDestinationRoutes(app, {
  store, getCurrentUser, network: WALLET_DEFAULT_NETWORK, onchainEnabled: C.ONCHAIN_ENABLED, emailConfigured: Boolean(RESEND_API_KEY && RESEND_FROM_EMAIL), register: payoutRegistrar,
  security: accountSecurity, secondFactor, sendConfirm: sendPayoutDestinationConfirmEmail, sendAdded: sendPayoutDestinationAddedEmail, callbackChange: (a, dest) => payoutCallbackClient.pendingChange(a, dest)
});
/**
 * Network run 22: the caller's country for /nodes/discover-coordinator when neither the enrolment nor
 * the request headers place it (its address as clientIp() reads it; a private address is not looked up).
 */
async function lookupCallerCountry(req: FastifyRequest): Promise<string | undefined> {
  const ip = clientIp(req, { ...process.env, edge: C.PORTAL_EDGE, originLockToken: C.PORTAL_ORIGIN_LOCK_TOKEN });
  if (!ip || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|fc|fd|fe80)/i.test(ip)) return undefined;
  return (await resolveIpIntelligence(ip)).countryCode;
}
let accountDeletion: AccountDeletion | null = null; /* set below (setupAccountDeletion); /me reports a scheduled deletion */ const accountRouteDeps = { retryWelcomeGrant: welcomeGrants.retryIfMissing, deletionStatus: (userId: string) => (accountDeletion ? accountDeletion.status(userId) : Promise.resolve(null)), lookupCallerCountry, discoverCoordinatorUrlsForPortal, everyCoordinatorUrl, fetchCoordinatorFederatedSummary, CONTROL_PLANE_ADMIN_TOKEN, CONTROL_PLANE_URL, EXTERNAL_HTTP_TIMEOUT_MS, buildAccessContext, controlPlaneHeaders, deleteDnsRecord, deriveIosDeviceIdFromNodeId, ensureCreditAccountForUser, getCoordinatorHostname, getCurrentUser, pickPlatformCoordinator, loadIosAgentActivity, loadIosNetworkSummary, loadNetworkInsightsForUser, loadWalletSnapshotForUser, sha256Hex, store };
export type AccountApiRoutesDeps = typeof accountRouteDeps;
registerAccountApiRoutes(app, accountRouteDeps); registerNodeTransferRoutes(app, nodeTransferDeps({ store, getCurrentUser, maxAgents: () => maxAgentsPerAccount(), CONTROL_PLANE_URL, CONTROL_PLANE_ADMIN_TOKEN, controlPlaneHeaders, ensureCreditAccountForUser, PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal, EXTERNAL_HTTP_TIMEOUT_MS, sendMachineMovedEmail })); // a computer's agent follows the account signed in on it (POST /nodes/claim)
function autoRequestHost(node: Parameters<typeof autoRequestHosting>[1]) { return autoRequestHostingSafe({ store, policy: HOST_APPROVAL_POLICY, log: app.log }, node); }
const coordinatorOpsRouteDeps = { autoRequestHost, coordinatorAdminUrls: (() => coordinatorAdminUrls()) as (() => Promise<string[]>) | undefined, COORDINATOR_ADMIN_TOKEN: C.COORDINATOR_ADMIN_TOKEN ?? "", CONTROL_PLANE_ADMIN_TOKEN, CONTROL_PLANE_URL, EXTERNAL_HTTP_TIMEOUT_MS, PORTAL_SERVICE_TOKEN, controlPlaneHeaders, discoverCoordinatorUrlsForPortal, fetchCoordinatorFederatedSummary, requireCoordinatorOperationsUser, store };
export type CoordinatorOpsRoutesDeps = typeof coordinatorOpsRouteDeps; registerCoordinatorOpsRoutes(app, coordinatorOpsRouteDeps);

// Chat API — conversations CRUD + streaming chat
registerConversationRoutes(app, { store, getCurrentUser }); registerShareInboxRoutes(app, { store, getCurrentUser }); // iOS share sheet inbox (share-inbox.ts)
registerLegalRoutes(app, { store, getCurrentUser });

// #39: a chat goes to a coordinator that reports capacity for it (src/portal/chat-capacity.ts):
// the configured list in order, then the control plane's, each URL through the policy above.
const chatCapacity = createChatCapacityDirectory({
  candidates: async () => [...COORDINATOR_DISCOVERY_URLS, ...(await controlPlaneCoordinatorUrls())],
  allowed: (url) => coordinatorUrlAllowed(url, COORDINATOR_URL_POLICY),
  serviceToken: PORTAL_SERVICE_TOKEN,
  ...chatCapacityOptionsFromEnv(),
  // Run 10: a coordinator_choice line per network call (each coordinator, its free hosts, the rule).
  log: app.log,
});
const chatRouteDeps = { PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal, everyCoordinatorUrl, getCurrentUser, store, chatCapacity, ownMachineModels: (userId: string) => ownMachineModels({ PORTAL_SERVICE_TOKEN, EXTERNAL_HTTP_TIMEOUT_MS, discoverCoordinatorUrlsForPortal: everyCoordinatorUrl, store }, userId) };
export type ChatApiRoutesDeps = typeof chatRouteDeps;
registerChatApiRoutes(app, chatRouteDeps);

// Reviews API — Cloud Review Diff UI for handshake escalations
const reviewsRouteDeps = { EXTERNAL_HTTP_TIMEOUT_MS, PORTAL_SERVICE_TOKEN, buildAccessContext, discoverCoordinatorUrlsForPortal, getCurrentUser, store };
export type ReviewRoutesDeps = typeof reviewsRouteDeps;
registerReviewRoutes(app, reviewsRouteDeps);

const marketRouteDeps = { EXTERNAL_HTTP_TIMEOUT_MS, PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal, everyCoordinatorUrl, getCurrentUser, store, ensureCreditAccountForUser, chatCapacity, secondFactor };
export type MarketRoutesDeps = typeof marketRouteDeps;
registerMarketRoutes(app, marketRouteDeps); const planPerks = setupPlans(app, { enabled: C.PLANS_ENABLED === "on", zcashEnabled: C.ZCASH_PAYMENTS_ENABLED === "on", rows: store ?? null, getCurrentUser, transport: (accountId) => portalCoordinatorTransport({ PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal }, accountId), emailOf: async (userId) => (store ? ((await store.getUserById(userId))?.email ?? null) : null), sendEmail: async (input) => { await sendPlanReminderEmail(input); }, log: app.log }); // Plans (src/portal/plans/, docs/plans-design.md): the account's plan in a keyed row, money through the seeds, perks for cloud workspaces and Bits below
const { service: cloudBots, runner: cloudBotRunner, failover: cloudFailover, localSteps: cloudBitSteps } = createCloudBots({ pool: store?.pool ?? null, PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal, capacity: chatCapacity, ownMachineModels: chatRouteDeps.ownMachineModels, log: app.log, rows: store ?? null, githubToken: async (userId) => (store ? ((await store.getGitHubToken(userId))?.accessToken ?? null) : null), ...(planPerks ? { bitsLimitFor: async (userId: string) => (await planPerks(userId))?.bits ?? null } : {}) }); // Cloud bots (docs/cloud-bots.md): run here, with no machine
const cloudWorkspaces = createCloudWorkspaces({ store: store ?? null, rows: store ?? null, inference: portalCloudInference({ PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal, capacity: chatCapacity, ownMachineModels: chatRouteDeps.ownMachineModels }), githubToken: async (userId) => (store ? ((await store.getGitHubToken(userId))?.accessToken ?? null) : null), balance: async (userId) => { const b = await fetchAccountBalances(accountBalanceDeps, userId); return b.complete || b.cSats > 0 ? b.cSats : null; }, charge: (accountId, path, body) => portalCoordinatorTransport({ PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal }, accountId)("POST", path, body), log: app.log, ...(planPerks ? { perks: planPerks } : {}) }); registerMachineRoutes(app, { PORTAL_SERVICE_TOKEN, EXTERNAL_HTTP_TIMEOUT_MS, discoverCoordinatorUrlsForPortal: everyCoordinatorUrlWithRegistry, getCurrentUser, store, cloud: cloudBots, failover: cloudFailover, codeFailover: cloudWorkspaces?.codeFailover ?? null, localSteps: cloudBitSteps, codeStepUp, githubToken: async (userId) => (store ? ((await store.getGitHubToken(userId))?.accessToken ?? null) : null), latestAgentVersion: createLatestAgentVersion() }); // Cloud workspaces: Code sessions continue in the cloud while their Mac is away (docs/cloud-workspaces.md, Phase 2). Settings > Nodes > Machines (remote model control, routes/machines.ts; with the machines' bots and cloud bots, routes/bots.ts) and Settings > Network (the world view, routes/network-world.ts).
registerNetworkWorldRoutes(app, { PORTAL_SERVICE_TOKEN, EXTERNAL_HTTP_TIMEOUT_MS, discoverCoordinatorUrlsForPortal: everyCoordinatorUrl, getCurrentUser }); // every coordinator, the healthy pick first
// The Wallet screens (web, desktop, iOS): one read-only overview, and a session-bound Lightning top-up.
registerWalletApiRoutes(app, { ...marketRouteDeps, fallbackNetwork: WALLET_DEFAULT_NETWORK, ...(store ? { activity: workspaceActivityLookups(store.pool) } : {}), ...(accountSecurity ? { payoutProfile: { security: accountSecurity, secondFactor, emailConfigured: Boolean(RESEND_API_KEY && RESEND_FROM_EMAIL), sendCode: (m: { email: string; code: string }) => sendPayoutDestinationCodeEmail({ email: m.email, code: m.code, destination: "your direct-payments payout profile" }) } } : {}) }); // E1: payout profile confirmed like a payout destination
const taxInfo = setupTaxInfo({ app, pool: store?.pool ?? null, config: C, getCurrentUser, buildAccessContext, secondFactor, appendAdminAudit: store ? (e) => store.appendAdminAudit(e) : null, clientIp: (req) => clientIp(req, { ...process.env, edge: C.PORTAL_EDGE, originLockToken: C.PORTAL_ORIGIN_LOCK_TOKEN }), coordinator: taxCoordinatorClient({ serviceToken: PORTAL_SERVICE_TOKEN, timeoutMs: EXTERNAL_HTTP_TIMEOUT_MS, coordinatorUrls: discoverCoordinatorUrlsForPortal }) }); // Host tax info (src/portal/tax/, docs/host-tax-info.md): W-9 / W-8 sealed with TAX_INFO_KEY, the payout gate, statements, admin 1099 export
registerPayoutRoutes(app, marketRouteDeps, { taxHold: taxInfo.payoutTaxHold,
  store, emailConfigured: Boolean(RESEND_API_KEY && RESEND_FROM_EMAIL), codeTtlMs: WALLET_SEND_MFA_TTL_MS, dailyCapSats: C.PORTAL_WITHDRAW_DAILY_CAP_SATS,
  sendCode: sendWithdrawCodeEmail, generateSixDigitCode, sha256Hex, secureCompare, security: accountSecurity, secondFactor, sendReceipt: sendWithdrawalReceiptEmail });
// EdgeCoder's revenue (the network fee pool) for system admins: report and withdraw, through the coordinator's admin routes.
registerRevenueRoutes(
  app,
  { coordinatorAdminToken: C.COORDINATOR_ADMIN_TOKEN ?? "", EXTERNAL_HTTP_TIMEOUT_MS, discoverCoordinatorUrlsForPortal: () => coordinatorAdminUrls(), getCurrentUser, buildAccessContext },
  { store, emailConfigured: Boolean(RESEND_API_KEY && RESEND_FROM_EMAIL), codeTtlMs: WALLET_SEND_MFA_TTL_MS, sendCode: sendWithdrawCodeEmail, generateSixDigitCode, sha256Hex, secureCompare, security: accountSecurity, sendReceipt: sendWithdrawalReceiptEmail, dailyCapSats: C.PORTAL_REVENUE_WITHDRAW_DAILY_CAP_SATS, audit: store ? (e) => store.appendAdminAudit(e) : undefined }
);

// Hosting by request (src/portal/host-requests.ts): the public "Request to host" form, Settings >
// Admin > Host requests, and the host approval the coordinators check (HOST_APPROVAL_REQUIRED).
const HOST_APPROVAL_POLICY = hostApprovalPolicyFromEnv();
await registerHostRequestRoutes(app, {
  store,
  policy: HOST_APPROVAL_POLICY,
  getCurrentUser,
  buildAccessContext,
  clientIp: (req) => clientIp(req, { ...process.env, edge: C.PORTAL_EDGE, originLockToken: C.PORTAL_ORIGIN_LOCK_TOKEN }),
  notifyAdmins: (record) => sendHostRequestAdminEmail([...SYSTEM_ADMIN_EMAILS], record),
  notifyApproved: sendHostApprovedEmail,
  renderFormResult: renderHostFormResult,
  log: app.log
});
const hostApprovedFor = (email: string | null | undefined) => isApprovedHost(email, HOST_APPROVAL_POLICY, store);
// Settings > Admin > Security research access (src/portal/security-research.ts).
registerSecurityResearchForPortal(app, { store, getCurrentUser, buildAccessContext, serviceToken: PORTAL_SERVICE_TOKEN,
  coordinatorUrls: async () => [...new Set([...COORDINATOR_DISCOVERY_URLS, ...(await controlPlaneCoordinatorUrls())])].filter((url) => coordinatorUrlAllowed(url, COORDINATOR_URL_POLICY)) });

// Settings > Network for system admins: every coordinator's GET /admin/network, merged, agents joined to accounts.
const networkAdminDeps = {
  coordinatorAdminToken: C.COORDINATOR_ADMIN_TOKEN ?? "",
  EXTERNAL_HTTP_TIMEOUT_MS,
  coordinatorUrls: () => coordinatorAdminUrls(async () => [...COORDINATOR_DISCOVERY_URLS, ...(await controlPlaneCoordinatorUrls())].filter((url) => coordinatorUrlAllowed(url, COORDINATOR_URL_POLICY))),
  getCurrentUser,
  buildAccessContext,
  lookupOwners: async (agentIds: string[], userIds: string[]) => {
    const [nodes, users] = store ? await Promise.all([store.listNodeOwnersByIds(agentIds), store.listUserEmailsByIds(userIds)]) : [[], []];
    return { nodeOwners: new Map(nodes.map((n) => [n.nodeId, { userId: n.ownerUserId, email: n.ownerEmail }])), userEmails: new Map(users.map((u) => [u.userId, u.email])) };
  }
};
registerNetworkAdminRoutes(app, networkAdminDeps);
const portalAlerting = setupPortalAlerting(app, { ...networkAdminDeps, portalUrl: PORTAL_PUBLIC_URL, pool: store?.pool ?? null, serviceToken: PORTAL_SERVICE_TOKEN }); // Production alerting (src/portal/alerts.ts): Settings > Network's Alerts and the checks
const portalSocial = setupPortalSocial(app, { ...networkAdminDeps, pool: store?.pool ?? null }); // Brand-account posting (src/portal/social.ts): Settings > Social posts and its drafting job

// Settings > Admin > Users: the account list, deleting accounts and the cleanup of abandoned sign-ups
// (src/portal/account-admin.ts). Balances come from every allowlisted coordinator, with the service token.
const accountBalanceDeps = { coordinatorUrls: allowlistedCoordinatorUrls, serviceToken: PORTAL_SERVICE_TOKEN, timeoutMs: EXTERNAL_HTTP_TIMEOUT_MS };
registerAdminUserRoutes(app, { store, getCurrentUser, buildAccessContext, balances: accountBalanceDeps }); registerOnboardingRoutes(app, { store, getCurrentUser, balances: accountBalanceDeps, hostApproved: hostApprovedFor }); // Getting started (/portal/welcome, the desktop wizard)
// PORTAL_PURGE_UNVERIFIED_AFTER_DAYS (unset = off): the daily cleanup, under the same checks.
startUnverifiedPurge(
  store
    ? {
        store,
        balances: (userId) => fetchAccountBalances(accountBalanceDeps, userId),
        // The job never deletes an admin; the allowlist is checked by email here.
        isAdmin: (u) => u.role === "admin" || (u.emailVerified && SYSTEM_ADMIN_EMAILS.has(normalizeEmail(u.email)))
      }
    : null,
  C.PORTAL_PURGE_UNVERIFIED_AFTER_DAYS
);
accountDeletion = setupAccountDeletion(app, { store, getCurrentUser, verifyPassword, isAdmin: async (u) => u.role === "admin" || (await buildAccessContext(u)).isSystemAdmin, passkey: store ? passkeyAssertion(passkeyStepUpDeps, store) : null, balances: (userId) => fetchAccountBalances(accountBalanceDeps, userId), destroyWorkspaces: cloudWorkspaces ? (userId) => cloudWorkspaces.manager.destroyAllForUser(userId) : null, deleteDnsRecord, controlPlane: { url: CONTROL_PLANE_URL, adminToken: CONTROL_PLANE_ADMIN_TOKEN, timeoutMs: EXTERNAL_HTTP_TIMEOUT_MS }, mail: { configured: Boolean(RESEND_API_KEY && RESEND_FROM_EMAIL), sendCode: sendAccountDeletionCodeEmail, sendScheduled: sendAccountDeletionScheduledEmail, sendDeleted: sendAccountDeletedEmail } }); // Self-serve account deletion: re-auth, 7-day grace with cancel, then the run on any portal machine (account-deletion.ts).

// #16: HTML pages live in src/portal/pages/; the home page shows live sats pricing (public-pricing.ts).
registerPortalPages(app, { getPricing: coordinatorPricingSource({ EXTERNAL_HTTP_TIMEOUT_MS, PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal: everyCoordinatorUrl }), getReserves: coordinatorReservesSource({ EXTERNAL_HTTP_TIMEOUT_MS, PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal: everyCoordinatorUrl }) }); // the first that answers

// #40: every /internal/* route lives in this plugin, so new internal routes inherit the token check.
const internalRouteDeps = { autoRequestHost, callerKind, deleteDnsRecord, deriveIosDeviceIdFromNodeId, hostApprovedFor, requireControlPlaneAdmin, requireInternalToken, gateInternal, verifyInternalCaller, signedCoordinatorOf, credentialStore: coordinatorCredentials.store, resolveIpIntelligence, secureCompare, sha256Hex, store };
export type InternalRoutesDeps = typeof internalRouteDeps;
await app.register(async (internal) => {
  registerInternalRoutes(internal, internalRouteDeps);
  registerPayoutCallbackNotifyRoute(internal, { store, client: payoutCallbackClient, sendNotice: sendPayoutCallbackChangedEmail });
  registerSecurityResearchInternalRoute(internal, { store }); portalAlerting.registerInternal(internal); taxInfo.registerInternal(internal); // + POST /internal/alerts/backup-report, /internal/payouts/tax-status (yes/no only)
}); // end /internal plugin (#40)

registerEscalationRoutes(app, { getCurrentUser, buildAccessContext }); portalRegistry = registerPortalRegistry(app, {
  // Signed coordinator registry: members and audit in the portal Postgres; approvals need the owner's passkey.
  requireOpsUser: requireCoordinatorOperationsUser,
  currentUser: getCurrentUser,
  store: store ? new PgRegistryStore(store.pool) : undefined,
  operatorAccount: async (userId) => {
    const user = store ? await store.getUserById(userId) : null;
    if (!user || !store) return { exists: false, emailVerified: false, passkeys: 0 };
    return { exists: true, emailVerified: user.emailVerified, passkeys: (await store.listPasskeysByUserId(userId)).length };
  },
  passkey: store ? passkeyAssertion(passkeyStepUpDeps, store) : null
});

// DNS staleness sweep (src/portal/dns-sweep.ts).
startDnsStaleSweep(store);

if (import.meta.url === `file://${process.argv[1]}`) {
  Promise.resolve()
    .then(async () => {
      validatePortalSecurityConfig();
      if (!store) throw new Error("PORTAL_DATABASE_URL is required for portal service.");
      await store.migrate();
    })
    .then(() => app.listen({ port: 4310, host: LISTEN_HOST }).then(async () => (await import("./shutdown.js")).installGracefulShutdown(app))) // a deploy drains streamed calls
    .then(() => { if (process.env.CLOUD_BOTS_WORKER !== "off") cloudBotRunner?.start(); cloudWorkspaces?.codeFailover.start(); portalSocial.start(); portalGrowth.start(); taxInfo.startRetentionSweep(); return portalAlerting.start(); }) // alerting checks and the cloud bots' worker, scheduler and GitHub poller start once the portal listens
    .catch((error) => {
      app.log.error(error);
      process.exit(1);
    });
}

export { app as portalServer };

