// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { z } from "zod";
import { alertingEnv } from "../alerting/config.js";
import { socialEnv } from "../social/config.js";
import { growthEnv } from "../growth/config.js";
import { envEnum, envEnumCi, envFlag, envInt, envNumber, envUrl } from "../common/config.js";
import { agentStepsEnv, computeClassEnv, discoveryEnv, reservesEnv, observabilityEnv, onchainEnv, postgresPoolEnv, promptCacheKeyEnv, rotationEnv, serviceUrlsEnv, webReplyEnv, edgeEnv } from "../config/shared.js";
import { parseSigningKey, parseVerifyKeys } from "../security/portal-action.js";
import { DEFAULT_WORKSPACE_IMAGE, WORKSPACE_IMAGE_RE } from "./cloud-workspaces/logic.js";
import { parseTaxInfoKey } from "./tax/seal.js";

/*
 * #15: portal (port 4310) configuration, validated once at startup. Field-level checks
 * (integers, URLs, enums) fail the process on import with every problem listed. Production-only
 * requirements are in portalProductionProblems(), run from validatePortalSecurityConfig() at
 * listen time. Documented in site-docs/reference/environment-variables.md.
 *
 * The lower block is validate-only: those variables are read by portal modules that take `env`
 * as a parameter (discovery, registry, DNS, OAuth state), which keep their own defaults.
 */

const optStr = z.string().optional();
const ttl = (def: number) => envInt(def, { min: 1_000, max: 31 * 24 * 60 * 60 * 1000 });

export const portalConfigSchema = z.object({
  ...webReplyEnv,
  ...agentStepsEnv,
  ...alertingEnv,
  ...socialEnv,
  ...growthEnv,
  ...observabilityEnv,
  ...serviceUrlsEnv,
  ...discoveryEnv,
  ...computeClassEnv,
  ...reservesEnv,
  ...promptCacheKeyEnv,
  NODE_ENV: z.string().default("development"),
  PORTAL_PUBLIC_URL: envUrl("http://127.0.0.1:4310"),
  PORTAL_SERVICE_TOKEN: optStr,
  /** Read/validate-only token coordinators present to /internal/* (src/portal/internal-auth.ts). */
  PORTAL_COORDINATOR_TOKEN: optStr,
  /**
   * Deprecated-token migration flag (default on): PORTAL_COORDINATOR_TOKEN is still accepted on
   * /internal (logged as portal_coordinator_token_deprecated). Turn it off once every outside
   * coordinator signs its calls with its own key (src/portal/coordinator-credentials.ts).
   */
  PORTAL_COORDINATOR_TOKEN_ACCEPTED: envFlag({ off: ["0", "false"] }),
  /**
   * Off by default. On: the signed registry's active outside members join the coordinators the
   * portal asks about a user's machines (machine, bot and code routes). They get only signed requests,
   * never PORTAL_SERVICE_TOKEN (src/portal/coordinator-request.ts).
   */
  PORTAL_REGISTRY_COORDINATORS: envFlag({ on: ["1", "true"] }),
  /** Hosts the portal may send credentials to (src/portal/coordinator-url-policy.ts); default: COORDINATOR_DISCOVERY_URLS hosts. */
  PORTAL_COORDINATOR_HOSTS: optStr,
  PORTAL_EXTERNAL_HTTP_TIMEOUT_MS: envInt(7000, { min: 100, max: 120_000 }),
  RESEND_API_KEY: optStr,
  RESEND_FROM_EMAIL: optStr,
  CONTROL_PLANE_URL: envUrl(),
  CONTROL_PLANE_ADMIN_TOKEN: optStr,
  /**
   * Comma list of internal control-plane URLs for the portal's credit-account calls (opening an
   * account's credit account, welcome cSats), tried in order: e.g.
   * http://edgecoder-seed.internal:4313 (the seeds' CONTROL_PLANE_ADMIN_LISTEN_PORT). Used when
   * CONTROL_PLANE_URL is unset; the seeds share one database, so any of them will do.
   */
  CONTROL_PLANE_ADMIN_URLS: optStr,
  /**
   * The coordinators' ADMIN_API_TOKEN, for the system-admin revenue page (routes/revenue.ts: the fee
   * pool report and withdrawing it). Sent only server-side, only to allowlisted coordinators.
   * Unset: the page says it is not configured.
   */
  COORDINATOR_ADMIN_TOKEN: optStr,
  /**
   * Where the portal sends admin-token calls (revenue, network, alerts, node dismiss/remove):
   * comma-separated internal coordinator URLs, e.g. http://edgecoder-seed.internal:4311. The
   * coordinators refuse admin calls that arrive through the public edge (src/common/admin-origin.ts).
   * Unset: the discovered (public) coordinator URLs, as before.
   */
  COORDINATOR_ADMIN_URLS: optStr,
  /**
   * Ed25519 private key the portal signs withdraw / payout-destination requests with
   * (src/security/portal-action.ts); the coordinators hold the public key (PORTAL_ACTION_VERIFY_KEYS).
   */
  /** Previous portal action public key(s), published in the signed registry while a rotation overlaps. */
  PORTAL_ACTION_PREVIOUS_VERIFY_KEYS: z
    .string()
    .optional()
    .superRefine((v, ctx) => {
      try {
        parseVerifyKeys(v);
      } catch (e) {
        ctx.addIssue({ code: "custom", message: e instanceof Error ? e.message : String(e) });
      }
    }),
  PORTAL_ACTION_SIGNING_KEY: z
    .string()
    .optional()
    .superRefine((v, ctx) => {
      if (!v?.trim()) return;
      try {
        parseSigningKey(v);
      } catch (e) {
        ctx.addIssue({ code: "custom", message: e instanceof Error ? e.message : String(e) });
      }
    }),
  /** Rotation (docs/security/rotation.md): accepted next to the current value until TOKEN_PREVIOUS_UNTIL. */
  PORTAL_SERVICE_TOKEN_PREVIOUS: optStr,
  CONTROL_PLANE_ADMIN_TOKEN_PREVIOUS: optStr,
  ...rotationEnv,
  ...edgeEnv,
  PORTAL_SESSION_TTL_MS: ttl(1000 * 60 * 60 * 24 * 7),
  PORTAL_EMAIL_VERIFY_TTL_MS: ttl(1000 * 60 * 60 * 24),
  PASSKEY_CHALLENGE_TTL_MS: ttl(300_000),
  WALLET_SEND_MFA_TTL_MS: ttl(600_000),
  /** Most sats one account can withdraw to invoices per rolling 24 h through the portal; 0 = no portal cap. */
  PORTAL_WITHDRAW_DAILY_CAP_SATS: envInt(500_000, { min: 0, max: 2_100_000_000_000_000 }),
  /** Most sats of EdgeCoder revenue (the fee pool) all system admins together can withdraw per rolling 24 h; 0 = no portal cap. */
  PORTAL_REVENUE_WITHDRAW_DAILY_CAP_SATS: envInt(1_000_000, { min: 0, max: 2_100_000_000_000_000 }),
  MOBILE_OAUTH_TOKEN_TTL_MS: ttl(300_000),
  // ---- account security (src/portal/account-security.ts, docs/security/account-security.md) ----
  /** Cooling-off after a payout destination change is confirmed, before payouts go to it. */
  PAYOUT_DEST_COOLDOWN_HOURS: envNumber(24, { min: 0, max: 720 }),
  /** Cooling-off for an account's first payout destination. */
  PAYOUT_DEST_FIRST_COOLDOWN_HOURS: envNumber(1, { min: 0, max: 720 }),
  /** How long the emailed payout destination confirmation link (and code) works. */
  PAYOUT_DEST_CONFIRM_TTL_MINUTES: envInt(30, { min: 5, max: 1440 }),
  /** System admins without 2FA can make admin changes for this many days (from first seen), then must enable it. */
  ADMIN_2FA_GRACE_DAYS: envNumber(7, { min: 0, max: 365 }),
  /** After a second factor is given, protected actions in that session need no new code for this long. */
  TWO_FACTOR_STEP_UP_MINUTES: envInt(10, { min: 1, max: 60 }),
  /** 32 bytes (64 hex or base64): encrypts TOTP secrets at rest. Unset: a key derived from OAUTH_STATE_SECRET. */
  PORTAL_2FA_KEY: optStr,
  /**
   * Daily deletion of unverified accounts older than this many days with no machines, API keys,
   * balance, pending payouts or activity (src/portal/account-admin.ts). Unset: off.
   */
  PORTAL_PURGE_UNVERIFIED_AFTER_DAYS: envInt(undefined, { min: 1, max: 3650 }),
  // Cloud bots (docs/cloud-bots.md). The key seals their GitHub tokens (AES-256-GCM); unset: GitHub off for them.
  PORTAL_BOT_SECRETS_KEY: optStr,
  // Web chat at rest (src/portal/chat-crypto.ts): AES-256-GCM key for message content and titles; unset: plaintext, with a warning.
  PORTAL_CHAT_KEY: optStr,
  // Host tax info (docs/host-tax-info.md). Its own AES-256-GCM key for W-9/W-8 details and TINs; must differ from the other keys.
  TAX_INFO_KEY: optStr,
  /** Off by default. On: payouts of an account with earnings need a valid W-9 / W-8 on file. */
  HOST_TAX_INFO_REQUIRED: envFlag({ on: ["1", "true", "on"] }),
  /** With HOST_TAX_INFO_REQUIRED on: the end of the notice period (ISO date). Before it hosts see a banner and are still paid. */
  HOST_TAX_INFO_ENFORCE_FROM: z
    .string()
    .optional()
    .refine((v) => !v || Number.isFinite(Date.parse(v)), "must be an ISO date such as 2027-01-15"),
  CLOUD_BOTS_WORKER: envEnum(["on", "off"]).default("on"),
  CLOUD_BOTS_MAX_PER_ACCOUNT: envInt(20, { min: 1, max: 1000 }),
  CLOUD_BOTS_MAX_CONCURRENT_PER_ACCOUNT: envInt(2, { min: 1, max: 20 }),
  CLOUD_BOTS_WORKER_CONCURRENCY: envInt(4, { min: 1, max: 50 }),
  CLOUD_BOTS_MAX_TOKENS_PER_CALL: envInt(4_096, { min: 256, max: 32_768 }),
  CLOUD_BOTS_MAX_OUTPUT_TOKENS_PER_RUN: envInt(32_000, { min: 1_000, max: 500_000 }),
  CLOUD_BOTS_RUN_TIMEOUT_MS: envInt(600_000, { min: 30_000, max: 3_600_000 }),
  CLOUD_BOTS_GITHUB_POLL_MS: envInt(180_000, { min: 60_000, max: 3_600_000 }),
  // Cloud failover (src/portal/cloud-failover/service.ts, docs/cloud-workspaces.md): desktop bits continue in the cloud while their Mac is away.
  CLOUD_FAILOVER_ENABLED: envEnum(["on", "off"]).default("off"),
  CLOUD_FAILOVER_GRACE_MINUTES: envInt(10, { min: 1, max: 1_440 }),
  CLOUD_FAILOVER_MESSAGE_GRACE_MINUTES: envInt(2, { min: 1, max: 1_440 }),
  // Cloud workspaces (src/portal/cloud-workspaces/, docs/cloud-workspaces.md Phase 2): Code sessions continue on a Fly Machine.
  CLOUD_WORKSPACES_ENABLED: envEnum(["on", "off"]).default("off"),
  /** End-to-end encrypted Code sessions started in the cloud, and web turns for them (docs/chat-e2e.md). */
  CODE_E2E_ANYWHERE: envEnum(["on", "off"]).default("off"),
  CLOUD_WORKSPACES_APP: z.string().regex(/^[a-z0-9-]{1,63}$/, { message: "must be a Fly app name" }).default("edgecoder-workspaces"),
  /** A Fly deploy token for the workspaces app only (fly tokens create deploy -a edgecoder-workspaces). */
  FLY_WORKSPACES_TOKEN: optStr,
  /** The image workspace machines are made from; pin it (a digest or the git-<sha> tag deploy-workspaces.yml pushes). */
  CLOUD_WORKSPACES_IMAGE: z.string().trim().regex(WORKSPACE_IMAGE_RE, { message: "must be an image reference (registry/repo:tag or @sha256:digest)" }).default(DEFAULT_WORKSPACE_IMAGE),
  /** Where the portal reaches the executors (default https://<CLOUD_WORKSPACES_APP>.fly.dev, Fly's proxy). */
  CLOUD_WORKSPACES_EXECUTOR_URL: optStr,
  CLOUD_WORKSPACES_REGION: z.string().regex(/^[a-z]{3}$/, { message: "must be a Fly region code" }).default("ord"),
  CLOUD_WORKSPACES_MAX_TOTAL: envInt(20, { min: 0, max: 10_000 }),
  CLOUD_WORKSPACES_MAX_PER_ACCOUNT: envInt(2, { min: 1, max: 20 }),
  CLOUD_WORKSPACES_SESSION_CSATS_PER_DAY: envInt(100, { min: 1, max: 1_000_000 }),
  CLOUD_WORKSPACES_ACCOUNT_CSATS_PER_DAY: envInt(500, { min: 1, max: 10_000_000 }),
  /** Workspace time, cSats per vCPU-minute of running machine, charged to the wallet (Fly shared-cpu-2x/2 GB plus a margin; owner-approved 0.4; see the docs). */
  CLOUD_WORKSPACES_CSATS_PER_VCPU_MINUTE: envNumber(0.4, { min: 0, max: 1_000 }),
  /** Phase 2b: the sandboxed shell (bubblewrap) and package installs through the registry allowlist. */
  CLOUD_WORKSPACES_SHELL: envEnum(["on", "off"]).default("off"),
  /** After a fix, a failed command re-runs once in Auto (docs/failure-digest.md). */
  CLOUD_WORKSPACES_FIX_RERUN: envEnum(["on", "off"]).default("on"),
  /** The least balance (cSats) an account needs for a workspace. */
  CLOUD_WORKSPACES_MIN_BALANCE_CSATS: envInt(100, { min: 0, max: 10_000_000 }),
  // Plans (src/portal/plans/, docs/plans-design.md): monthly and annual cSat tiers bought with Lightning.
  PLANS_ENABLED: envEnum(["on", "off"]).default("off"),
  /** JSON replacing the default plan catalog (src/portal/plans/logic.ts DEFAULT_PLAN_CATALOG); invalid: the default, with a warning. */
  PLANS_CATALOG_JSON: optStr,
  // Zcash plans and top-ups (src/portal/zcash/; docs/plans-design.md "Built: step 4"); set it with the seeds' ZCASH_PAYMENTS_ENABLED.
  ZCASH_PAYMENTS_ENABLED: envEnum(["on", "off"]).default("off"),
  // #39: read by chatCapacityOptionsFromEnv (src/portal/chat-capacity.ts); declared here so a bad value stops startup.
  PORTAL_CHAT_CAPACITY_TIMEOUT_MS: envInt(2_000, { min: 100, max: 30_000 }),
  PORTAL_CHAT_CAPACITY_TTL_MS: envInt(15_000, { min: 0, max: 600_000 }),
  // Hosted /v1 non-streamed keepalive; read by wholeKeepaliveFromEnv (src/inference-api/routes.ts).
  PORTAL_NONSTREAM_KEEPALIVE_AFTER_MS: envInt(20_000, { min: 0, max: 600_000 }),
  PORTAL_NONSTREAM_KEEPALIVE_MS: envInt(15_000, { min: 1_000, max: 90_000 }),
  // Latency-aware coordinator choice; read by latencyPolicyFromEnv (src/portal/coordinator-latency.ts).
  PORTAL_COORD_LATENCY_ROUTING: z.enum(["on", "off", "true", "false", "1", "0"], { message: "must be on or off" }).default("on"),
  PORTAL_COORD_LATENCY_MARGIN_MS: envInt(30, { min: 0, max: 10_000 }),
  PORTAL_COORD_LATENCY_MARGIN_PCT: envInt(15, { min: 0, max: 100 }),
  /** #526 locality rule margin in km (0 = off). */
  PORTAL_COORD_LOCALITY_MARGIN_KM: envInt(700, { min: 0, max: 20_000 }),
  /** Run 7: a host's measured speed this fresh (ms) tells it from another of its class; 0 = never. */
  PORTAL_COORD_SPEED_FRESH_MS: envInt(300_000, { min: 0, max: 3_600_000 }),
  /** Agents one account may enrol (read by maxAgentsPerAccount in routes/account.ts). */
  PORTAL_MAX_AGENTS_PER_ACCOUNT: envInt(25, { min: 1 }),
  OAUTH_MICROSOFT_PROMPT: z.string().default("select_account"),
  PASSKEY_RP_ID: optStr,
  PASSKEY_RP_NAME: z.string().default("EdgeCoder Portal"),
  PASSKEY_ORIGIN: envUrl(),
  PASSKEY_ALLOWED_ORIGINS: optStr,
  GITHUB_REPO_URL: envUrl("https://github.com/codyrs82/Edgecoder"),
  /** Required in production (no localhost fallback there). */
  DOCS_SITE_URL: envUrl(),
  WALLET_DEFAULT_NETWORK: z.enum(["bitcoin", "testnet", "signet", "regtest"], { message: "must be bitcoin, testnet, signet or regtest" }).default("signet"),
  /** Bitcoin on-chain payout addresses can be saved (set it with the coordinator's ONCHAIN_ENABLED). */
  ONCHAIN_ENABLED: onchainEnv.ONCHAIN_ENABLED,
  // Unused since the server stopped generating wallet seeds; still accepted so old env files parse.
  WALLET_SECRET_PEPPER: optStr,
  COORDINATOR_OPERATIONS_OWNER_EMAILS: optStr,
  SYSTEM_ADMIN_EMAILS: optStr,
  /**
   * Hosting by request (src/portal/host-requests.ts; read by hostApprovalPolicyFromEnv). On unless
   * 0 or false: only approved hosts' machines take other accounts' work.
   */
  HOST_APPROVAL_REQUIRED: envFlag({ off: ["0", "false"] }),
  /** Comma-separated emails always treated as approved hosts (besides SYSTEM_ADMIN_EMAILS). */
  HOST_APPROVED_EMAILS: optStr,
  COORDINATOR_ADMIN_EMAILS: optStr,
  IOS_OAUTH_CALLBACK_PREFIX: z.string().default("edgecoder://oauth-callback"),
  /** Welcome cSats once a new account's email is proven (src/portal/welcome-grant.ts); 0 or unset = off. */
  WELCOME_GRANT_CSATS: optStr,
  WELCOME_GRANT_EXPIRES_DAYS: optStr,
  WELCOME_GRANT_DAILY_CAP: optStr,
  OAUTH_GOOGLE_CLIENT_ID: optStr,
  OAUTH_GOOGLE_CLIENT_SECRET: optStr,
  OAUTH_GOOGLE_AUTHORIZE_URL: envUrl("https://accounts.google.com/o/oauth2/v2/auth"),
  OAUTH_GOOGLE_TOKEN_URL: envUrl("https://oauth2.googleapis.com/token"),
  OAUTH_GOOGLE_USERINFO_URL: envUrl("https://openidconnect.googleapis.com/v1/userinfo"),
  OAUTH_MICROSOFT_CLIENT_ID: optStr,
  OAUTH_MICROSOFT_CLIENT_SECRET: optStr,
  OAUTH_MICROSOFT_AUTHORIZE_URL: envUrl("https://login.microsoftonline.com/common/oauth2/v2.0/authorize"),
  OAUTH_MICROSOFT_TOKEN_URL: envUrl("https://login.microsoftonline.com/common/oauth2/v2.0/token"),
  OAUTH_MICROSOFT_USERINFO_URL: envUrl("https://graph.microsoft.com/oidc/userinfo"),
  OAUTH_GITHUB_CLIENT_ID: optStr,
  OAUTH_GITHUB_CLIENT_SECRET: optStr,

  // ---- request security (src/portal/security.ts) ----
  /** Comma-separated extra origins allowed to make state-changing requests / to appear in the CSP connect-src. */
  PORTAL_TRUSTED_ORIGINS: optStr,
  PORTAL_CONNECT_ORIGINS: optStr,
  /** 0 or false switches the CSP to report-only. */
  PORTAL_CSP_ENFORCE: envFlag({ off: ["0", "false"] }),
  PORTAL_EDGE: envEnum(["cloudflare", "none"]).default("none"),
  PORTAL_ORIGIN_LOCK_TOKEN: optStr,
  PORTAL_COOKIE_SECURE: envFlag({ on: ["1"] }),
  PORTAL_TRUST_FLY_CLIENT_IP: envFlag({ on: ["true"] }),
  /** Development only (ignored in production): serve /internal/* without a service token. */
  PORTAL_ALLOW_OPEN_INTERNAL: envFlag({ on: ["1"] }),
  /** Code step-up (src/portal/code-step-up.ts, A1): on unless 0/false/off; remote approvals and switches to Auto need the step-up too. */
  CODE_STEP_UP_STRICT: optStr,
  /** Hours a new passkey or authenticator app waits before it passes the Code step-up (default 24; 0 turns the wait off). */
  CODE_STEP_UP_MIN_FACTOR_AGE_HOURS: optStr,
  /** 1: an account with an authenticator app or passkey gives it at sign-in too (routes/auth.ts, C1). Off by default. */
  PORTAL_SIGNIN_REQUIRE_2FA: optStr,
  /** HMAC key for the OAuth state cookie; required in production (assertOauthStateSecret). */
  OAUTH_STATE_SECRET: optStr,
  PORTAL_DATABASE_URL: optStr,
  ...postgresPoolEnv,
  AGENT_SIGNUPS_PER_HOUR: envNumber(undefined, { min: 0 }),
  SUPPORT_EMAIL: optStr,
  IOS_APP_TEAM_ID: optStr,
  IOS_APP_BUNDLE_ID: optStr,

  // ---- coordinator picker and registry (coordinator-discovery.ts, coordinator-registry.ts) ----
  PORTAL_DISCOVERY: envEnumCi(["selector", "ordered"]),
  PORTAL_DISCOVERY_SOURCES: optStr,
  /** Coordinators /nodes/discover-coordinator may hand new agents (src/portal/platform-coordinators.ts). */
  PORTAL_PLATFORM_COORDINATOR_URLS: optStr,
  REGISTRY_TTL_MS: envNumber(undefined, { min: 0 }),
  REGISTRY_HEALTH_INTERVAL_MS: envNumber(undefined, { min: 0 }),
  REGISTRY_FALLBACK_URLS: optStr,
  REGISTRY_SEEDS: optStr,
  REGISTRY_SIGNING_KEY_PEM: optStr,
  /** Clean UTC days a new community coordinator serves on probation (coordinator-registry.ts). */
  REGISTRY_PROBATION_DAYS: envInt(undefined, { min: 1, max: 365 }),
  REGISTRY_MAX_MEMBERS_PER_OPERATOR: envInt(undefined, { min: 1, max: 100 }),
  REGISTRY_IDENTITY_SUSPEND_AFTER_MS: envInt(undefined, { min: 0 }),
  /** Hand new agents to active community members too (off until outside billing exists). */
  REGISTRY_STEER_OUTSIDE_MEMBERS: envFlag({ on: ["1", "true"] }),
  REGISTRY_MAX_OPERATOR_SHARE_PCT: envNumber(25, { min: 1, max: 100 }),

  // ---- coordinator DNS records (dns-manager.ts) ----
  GODADDY_API_KEY: optStr,
  GODADDY_API_SECRET: optStr,
  GODADDY_API_BASE: envUrl(),
  DNS_BASE_DOMAIN: optStr,
  DNS_COORDINATOR_PREFIX: optStr,
  DNS_RECORD_TTL: envInt(undefined, { min: 0 })
});

export type PortalConfig = z.infer<typeof portalConfigSchema>;

/** Production-only requirements; returns the problems (empty when fine). */
export function portalProductionProblems(c: PortalConfig, discoveryConfigured: boolean): string[] {
  if (c.NODE_ENV !== "production") return [];
  const missing: string[] = [];
  if (!c.PORTAL_SERVICE_TOKEN) missing.push("PORTAL_SERVICE_TOKEN");
  if (!c.RESEND_API_KEY) missing.push("RESEND_API_KEY");
  if (!c.CONTROL_PLANE_URL && !discoveryConfigured) missing.push("CONTROL_PLANE_URL or COORDINATOR_DISCOVERY_URLS");
  if (c.CONTROL_PLANE_URL && !c.CONTROL_PLANE_ADMIN_TOKEN) missing.push("CONTROL_PLANE_ADMIN_TOKEN");
  if (!c.DOCS_SITE_URL) missing.push("DOCS_SITE_URL");
  const problems = missing.length ? [`Missing required production environment variables: ${missing.join(", ")}`] : [];
  if (!/^https:\/\//i.test(c.PORTAL_PUBLIC_URL)) problems.push("PORTAL_PUBLIC_URL must use https in production.");
  if (c.DOCS_SITE_URL && !/^https:\/\//i.test(c.DOCS_SITE_URL)) problems.push("DOCS_SITE_URL must use https in production.");
  if (c.HOST_TAX_INFO_REQUIRED && !("key" in parseTaxInfoKey({ TAX_INFO_KEY: c.TAX_INFO_KEY, PORTAL_BOT_SECRETS_KEY: c.PORTAL_BOT_SECRETS_KEY, PORTAL_CHAT_KEY: c.PORTAL_CHAT_KEY, PORTAL_2FA_KEY: c.PORTAL_2FA_KEY }))) problems.push("HOST_TAX_INFO_REQUIRED needs TAX_INFO_KEY (32 bytes, distinct from the other portal keys).");
  return problems;
}
