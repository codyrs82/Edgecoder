// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Request authentication helpers: mesh token, portal service token, signed agent requests
 * and the admin token.
 */
import type { KeyObject } from "node:crypto";
import {
  readHeaderValue,
  extractClientIp,
  isLoopbackSocket,
  submitterAccountDecision
} from "../coordinator-utils.js";
import { pgStore } from "../../db/store.js";
import { checkTokenSet } from "../../common/env-guard.js";
import { legacyPortalTokenAccepted, portalSignatureAtGate, portalSignaturesChecked, portalSignatureOutcome, verifyPortalInFull } from "./portal-credentials.js";
import { hasPortalRequestSignature, SERVICE_REQUEST_MAX_SKEW_MS } from "../../security/service-request-signing.js";
import { acceptedTokens, matchesTokenSet } from "../../common/token-rotation.js";
import { portalAuthStats, type PortalAuthStats } from "./portal-auth-stats.js";
import { adminOriginDecision, socketAddressOf } from "../../common/admin-origin.js";
import { PORTAL_ACTION_HEADER, verifyPortalAction, type PortalAction } from "../../security/portal-action.js";
import { unsignedRequestDecision } from "../result-integrity.js";
import { rawBodyOf, verifySignedRequest, type SignedHeaders } from "../../security/request-signing.js";
import { verifyNonce } from "../../security/nonce-verifier.js";
import { AgentRateLimitedError } from "../../security/agent-rate-limiter.js";
import type { SecurityEventType } from "../../audit/security-events.js";
import {
  MESH_AUTH_TOKENS,
  IS_PROD,
  PORTAL_SERVICE_TOKENS,
  PORTAL_COORDINATOR_TOKEN,
  PORTAL_INBOUND_SIGNATURES,
  PORTAL_SERVICE_TOKEN_INBOUND,
  ADMIN_API_TOKENS,
  ADMIN_ORIGIN_POLICY,
  portalActionKeys,
  REQUIRE_PORTAL_ACTION_SIGNATURE,
  CLIENT_IP_TRUST,
  requestOrigin,
  preAuthFailures,
  securityLog,
  identity,
  SECURITY_MAX_SKEW_MS,
  agentRateLimiter,
  agentChunkRateLimiter,
  agentLeaseRateLimiter,
  agentPullRateLimiter,
  nonceStore,
  SECURITY_NONCE_TTL_MS,
  CC
} from "./context.js";
import { REQUIRE_SIGNED_AGENT_REQUESTS, agentCapabilities, behaviorTracker } from "./agent-state.js";
import { isLeaseTraffic, isPullTraffic } from "../../security/agent-rate-limiter.js";

// #5: an empty token means "open" only outside production; in production it is 503/denied.
export function requireMeshToken(req: { headers: Record<string, unknown> }, reply: { code: (n: number) => any }) {
  const result = checkTokenSet(MESH_AUTH_TOKENS, req.headers["x-mesh-token"], IS_PROD);
  if (result === "ok") return true;
  reply.code(result === "not_configured" ? 503 : 401);
  return false;
}

export function hasMeshToken(headers: Record<string, unknown>): boolean {
  return checkTokenSet(MESH_AUTH_TOKENS, headers["x-mesh-token"], IS_PROD) === "ok";
}

/*
 * The portal, inbound (src/security/service-request-signing.ts). A request is the portal's when:
 * - it carries a portal signature that verified in full (checkPortalRequest, preValidation: key,
 *   audience = this coordinator, fresh, body hash, single-use nonce). The account it acts for
 *   (x-edgecoder-account, or named in the path or body) is covered by that signature; or
 * - during the migration (PORTAL_SERVICE_TOKEN_INBOUND, default on), it carries the portal's
 *   service token and no portal signature. A signature that is present and fails is refused even
 *   with a valid token (checkPortalRequest). Turn the flag off once
 *   GET /admin/security/portal-auth shows tokenOnly at zero (docs/security/rotation.md).
 * The shared outside-coordinator token (PORTAL_COORDINATOR_TOKEN) is never taken as the portal.
 */
const portalSignedRequests = new WeakSet<object>();

/** The legacy service-token check alone (honours PORTAL_SERVICE_TOKEN_INBOUND). */
export function hasLegacyPortalToken(headers: Record<string, unknown>, acceptToken = PORTAL_SERVICE_TOKEN_INBOUND): boolean {
  return legacyPortalTokenAccepted(PORTAL_SERVICE_TOKENS, PORTAL_COORDINATOR_TOKEN, headers["x-portal-service-token"], IS_PROD, acceptToken);
}

/**
 * Only a portal signature verified in full (preValidation: checkPortalRequest), never the legacy
 * service token: for money routes that take cSats from an account on the portal's word
 * (POST /ledger/v1/portal-charge).
 */
export function isPortalSignedRequest(headers: Record<string, unknown>): boolean {
  return portalSignedRequests.has(headers);
}

/** Whether this request is the portal's: a verified portal signature, or (migration flag) its token. */
export function hasPortalServiceToken(headers: Record<string, unknown>): boolean {
  if (portalSignedRequests.has(headers)) return true;
  return hasLegacyPortalToken(headers);
}

/**
 * hasPortalServiceToken for routes that must not take an unconfigured development token as the
 * portal: the request presents a credential (a verified signature or the token header).
 */
export function isPortalCaller(headers: Record<string, unknown>): boolean {
  if (portalSignedRequests.has(headers)) return true;
  return headers["x-portal-service-token"] !== undefined && hasLegacyPortalToken(headers);
}

/** Transport gate (onRequest): a portal signature over this method, path and audience; the rest is checked in preValidation. */
export async function portalSignedAtGate(headers: Record<string, unknown>, method: string, url: string): Promise<boolean> {
  return portalSignatureAtGate(headers, method, url, PORTAL_INBOUND_SIGNATURES);
}

/**
 * preValidation, once per request. A portal signature that is present is verified in full. Valid:
 * the request is the portal's. Invalid: refused, whatever token came with it (the portal signs every
 * call, so a bad signature is never a legitimate token fallback); counted and logged
 * (portal_signature_refused, once a minute). Without a signature, a valid service token the
 * migration flag still accepts is counted and logged (portal_token_only_accepted, once a minute):
 * that is the traffic PORTAL_SERVICE_TOKEN_INBOUND=false would refuse. Counts:
 * GET /admin/security/portal-auth. Sends the refusal and returns false.
 */
export async function checkPortalRequest(
  req: { method: string; url: string; headers: Record<string, unknown>; log?: { warn: (o: unknown, m: string) => void } },
  reply: { code: (n: number) => { send: (b: unknown) => unknown } },
  stats: PortalAuthStats = portalAuthStats
): Promise<boolean> {
  const headers = (req.headers ?? {}) as Record<string, unknown>;
  const route = String(req.url ?? "").split("?")[0];
  const tokenPresented = headers["x-portal-service-token"] !== undefined;
  if (!portalSignaturesChecked(PORTAL_INBOUND_SIGNATURES) || !hasPortalRequestSignature(headers)) {
    // No signature to check (or no keys to check it with): the token rules decide, as before.
    if (tokenPresented && hasLegacyPortalToken(headers) && stats.tokenOnly(route)) {
      req.log?.warn({ route, sinceStart: stats.snapshot().tokenOnly }, "portal_token_only_accepted");
    }
    return true;
  }
  const decision = await verifyPortalInFull(headers, req.method, String(req.url ?? ""), rawBodyOf(req), PORTAL_INBOUND_SIGNATURES, async (nonce, issuedAtMs) =>
    (
      await verifyNonce(nonceStore, {
        nonce: `portal-req:${nonce}`,
        sourceId: "portal",
        timestampMs: issuedAtMs,
        maxSkewMs: SERVICE_REQUEST_MAX_SKEW_MS,
        ttlMs: Math.max(SECURITY_NONCE_TTL_MS, 2 * SERVICE_REQUEST_MAX_SKEW_MS)
      })
    ).valid
  );
  if (portalSignatureOutcome(decision) === "signed") {
    portalSignedRequests.add(headers);
    stats.signed();
    return true;
  }
  const reason = decision.ok ? "ok" : decision.error;
  const withToken = tokenPresented && hasLegacyPortalToken(headers);
  if (stats.signatureRefused(reason, withToken)) {
    req.log?.warn({ reason, route, withToken, sinceStart: stats.snapshot().signatureRefused }, "portal_signature_refused");
  }
  reply.code(decision.ok ? 401 : decision.code).send({ error: "portal_unauthorized", reason });
  return false;
}

/** GET /admin/security/portal-auth: how portal callers authenticated since this process started. */
export function portalAuthReport(stats: PortalAuthStats = portalAuthStats) {
  return {
    tokenInbound: PORTAL_SERVICE_TOKEN_INBOUND,
    requirePortalActionSignature: REQUIRE_PORTAL_ACTION_SIGNATURE,
    signaturesChecked: portalSignaturesChecked(PORTAL_INBOUND_SIGNATURES),
    previousTokenAccepted: acceptedTokens(PORTAL_SERVICE_TOKENS).length > 1,
    ...stats.snapshot()
  };
}

/*
 * Mesh token scope (docs/security-baseline.md, "Coordinator route authority";
 * docs/security/agent-threat-model.md). MESH_AUTH_TOKEN is held by coordinators and operator
 * tooling only: agents are never given it. An agent passes the global onRequest hook with its own
 * registered Ed25519 key (agentSignatureAtGate), and only on the routes an agent uses
 * (isAgentGateRoute). Routes that act for one agent take the agent from its request signature
 * (requireAgentSelf); operator routes need authorizeAdmin; coordinator-to-coordinator routes
 * verify an allowlisted peer signature.
 */

/** POST routes a signed agent (worker, iOS app, local forwarder) may call without the mesh token. */
const AGENT_POST_ROUTES: ReadonlySet<string> = new Set([
  "/heartbeat",
  "/pull",
  "/result",
  "/benchmark/response",
  "/agent/diagnostics",
  "/credits/ble-sync",
  "/submit",
  "/inference/submit",
  "/inference/stream",
  "/inference/cancel",
  "/inference/chunks",
  "/account/summary",
  "/account/usage",
  "/account/buy",
  "/account/intent",
  "/account/onchain/address",
  "/account/onchain/deposits",
  "/account/reservations",
  "/account/reservations/list",
  "/account/reservations/cancel",
  // The web tool (routes/web-tools.ts): the signer's owner is the account billed.
  "/v1/tools/web/status",
  "/v1/tools/web/search",
  "/v1/tools/web/read",
  "/economy/market/orders",
  "/agent-mesh/connect",
  "/agent-mesh/accept",
  "/agent-mesh/relay",
  "/agent-mesh/close",
  "/agent-mesh/close-ack",
  "/agent-mesh/direct-work/offer",
  "/agent-mesh/direct-work/accept",
  "/agent-mesh/direct-work/result",
  "/agent-mesh/models/request"
]);
const AGENT_POST_PATTERNS: readonly RegExp[] = [
  /^\/orchestration\/agents\/[^/]+\/(status|ack)$/,
  // Remote model control: the agent's own state and command results (routes/model-control.ts).
  /^\/agent-control\/agents\/[^/]+\/report$/,
  // Bots on the web: the agent's bot snapshot and command results (routes/bot-relay.ts).
  /^\/agent-control\/agents\/[^/]+\/bots\/report$/,
  // Code from your phone: the agent's code snapshot and command results (routes/code-relay.ts).
  /^\/agent-control\/agents\/[^/]+\/code\/report$/,
  // Local web on the owner's machine: the agent's answer to a local_web frame (routes/web-tools.ts).
  /^\/agent-control\/agents\/[^/]+\/web\/result$/
];
/** GET routes a signed agent may call; each scopes what it returns to the signer (see the route). */
const AGENT_GET_PATTERNS: readonly RegExp[] = [
  /^\/inference\/models$/,
  // The anonymized world view (routes/network-world.ts): the caller's own machines marked, others masked.
  /^\/network\/world$/,
  /^\/agent-mesh\/peers\/[^/]+$/,
  /^\/tasks\/[^/]+\/subtasks\/[^/]+\/result$/
];

/** Whether `method path` (no query string) is a route a signed agent may reach without the mesh token. */
export function isAgentGateRoute(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (m === "POST") return AGENT_POST_ROUTES.has(path) || AGENT_POST_PATTERNS.some((re) => re.test(path));
  if (m === "GET") return AGENT_GET_PATTERNS.some((re) => re.test(path));
  return false;
}

/**
 * Transport-gate check for agents: the request carries a signature, over this method and path and
 * within the clock-skew window, by the key this coordinator holds for the named agent. Returns the
 * agent id, or null. The body binding, nonce replay check and identity checks stay with the route
 * (verifyAgentRequest / requireAgentSelf), so nothing is consumed or counted here.
 */
export function agentSignatureAtGate(headers: Record<string, unknown>, method: string, path: string): string | null {
  const signed = extractSignedHeaders(headers);
  if (!signed) return null;
  const cap = agentCapabilities.get(signed["x-agent-id"]);
  if (!cap?.publicKeyPem) return null;
  try {
    const result = verifySignedRequest({
      method: method.toUpperCase(),
      path,
      headers: signed,
      publicKeyPem: cap.publicKeyPem,
      maxSkewMs: SECURITY_MAX_SKEW_MS
    });
    return result.valid ? signed["x-agent-id"] : null;
  } catch {
    return null;
  }
}

/**
 * Why a signed agent request was refused at the gate, for the agent's own recovery: a request
 * signed for an agent id this process holds no key for (it restarted, or pruned the agent) gets
 * reason agent_not_registered, which agents answer by registering again at once instead of
 * counting failures into offline mode. Says nothing a /heartbeat does not already say.
 */
export function agentGateRefusalReason(headers: Record<string, unknown>): "agent_not_registered" | null {
  const signed = extractSignedHeaders(headers);
  if (!signed) return null;
  return agentCapabilities.get(signed["x-agent-id"])?.publicKeyPem ? null : "agent_not_registered";
}

/** The account an agent works and pays for: its owner's, or the agent itself before it is linked. */
export async function agentAccount(agentId: string): Promise<string> {
  return (await pgStore?.getAgentOwnership(agentId))?.accountId ?? agentId;
}

/**
 * Agent-self routes: the request must be signed by a registered agent key, and when the route
 * names an agent (`claimedAgentId`, from the body or path) it must be the signer. Sends 401/403
 * and returns null otherwise.
 */
export async function requireAgentSelf(
  req: { headers?: unknown; url?: string; ip?: string },
  reply: { code: (n: number) => { send: (b: unknown) => unknown } },
  claimedAgentId?: string
): Promise<string | null> {
  const routePath = String(req.url ?? "").split("?")[0];
  const verified = await verifyAgentRequest((req.headers ?? {}) as Record<string, unknown>, routePath, req.ip, {
    requireSigned: true,
    rawBody: rawBodyOf(req as any)
  });
  if (!verified || verified === "rejected") {
    reply.code(401).send({ error: "agent_signature_required" });
    return null;
  }
  if (claimedAgentId !== undefined && claimedAgentId !== verified.agentId) {
    reply.code(403).send({ error: "agent_identity_mismatch" });
    return null;
  }
  return verified.agentId;
}

/** Routes the portal proxies for logged-in users (market data and standing orders) accept either token. */
export function requireMeshOrPortalToken(req: { headers: Record<string, unknown> }, reply: { code: (n: number) => { send: (b: unknown) => unknown } }): boolean {
  const headers = ((req as any).headers ?? {}) as Record<string, unknown>;
  if (hasMeshToken(headers) || hasPortalServiceToken(headers)) return true;
  reply.code(401).send({ error: "mesh_unauthorized" });
  return false;
}

/**
 * Account-scoped money routes (withdraw, set payout address, read a user's balance) require the
 * PORTAL service token specifically. The portal binds accountId = acct-<userId> from the session
 * before calling, so it is the only caller allowed to name an arbitrary accountId. Agents must NOT
 * be able to move another account's funds (audit econ#1).
 */
export function requirePortalServiceToken(req: { headers: Record<string, unknown> }, reply: { code: (n: number) => { send: (b: unknown) => unknown } }): boolean {
  const headers = ((req as any).headers ?? {}) as Record<string, unknown>;
  if (hasPortalServiceToken(headers)) return true;
  reply.code(401).send({ error: "portal_service_unauthorized" });
  return false;
}

export function extractSignedHeaders(headers: Record<string, unknown>): SignedHeaders | null {
  const agentId = headers["x-agent-id"];
  const timestampMs = headers["x-timestamp-ms"];
  const nonce = headers["x-nonce"];
  const bodySha256 = headers["x-body-sha256"];
  const signature = headers["x-signature"];
  if (
    typeof agentId !== "string" ||
    typeof timestampMs !== "string" ||
    typeof nonce !== "string" ||
    typeof bodySha256 !== "string" ||
    typeof signature !== "string"
  ) {
    return null;
  }
  return {
    "x-agent-id": agentId,
    "x-timestamp-ms": timestampMs,
    "x-nonce": nonce,
    "x-body-sha256": bodySha256,
    "x-signature": signature,
  };
}

/** agentId -> when its last agent_lease_traffic_rate_limited event was logged. */
const leaseLimitLoggedAt = new Map<string, number>();
const LEASE_LIMIT_LOG_EVERY_MS = 60_000;
function shouldLogLeaseLimit(agentId: string, nowMs = Date.now()): boolean {
  const last = leaseLimitLoggedAt.get(agentId);
  if (last !== undefined && nowMs - last < LEASE_LIMIT_LOG_EVERY_MS) return false;
  if (leaseLimitLoggedAt.size > 10_000) leaseLimitLoggedAt.clear();
  leaseLimitLoggedAt.set(agentId, nowMs);
  return true;
}

export async function verifyAgentRequest(
  headers: Record<string, unknown>,
  routePath: string,
  sourceIp?: string,
  opts?: { allowUnsigned?: boolean; requireSigned?: boolean; rawBody?: string }
): Promise<{ agentId: string; nonce: string } | "rejected" | null> {
  const signed = extractSignedHeaders(headers);
  // #44: unsigned requests are rejected unless the policy is explicitly relaxed (non-prod),
  // or the route has its own alternative auth for unsigned callers (allowUnsigned).
  // requireSigned: the route acts on behalf of a named agent and has no other auth, so it is
  // signed-only whatever the policy (an unsigned caller could otherwise speak for any agent).
  if (!signed) return unsignedRequestDecision({ requireSignedPolicy: REQUIRE_SIGNED_AGENT_REQUESTS, ...opts });

  // The claimed id is not proven until the signature verifies: nothing before that is counted
  // against the agent (anyone can name it), only against the address the request came from.
  const agentId = signed["x-agent-id"];

  // 1. Skip rate limiting for loopback (embedded worker is trusted)
  const isLoopback = isLoopbackSocket(sourceIp, CLIENT_IP_TRUST, headers);
  const clientIp = extractClientIp(headers, sourceIp, CLIENT_IP_TRUST) ?? "unknown";
  const rejectUnproven = (event: SecurityEventType, reason: string, countFailure = true): "rejected" => {
    if (!isLoopback && countFailure) preAuthFailures.record(clientIp);
    securityLog.log({
      level: securityLog.severity(event),
      event,
      source: { type: "system", id: "unauthenticated", ip: clientIp },
      details: { reason, route: routePath, claimedAgentId: agentId },
      action: "reject_request",
      coordinatorId: identity.peerId,
    });
    return "rejected";
  };

  // 2. An address sending many unverifiable requests is turned away before any checking.
  if (!isLoopback && preAuthFailures.blocked(clientIp)) return rejectUnproven("auth_rate_limit_hit", "too_many_failed_signatures");

  // 3. Look up agent public key (a missing key means the agent needs to re-register, e.g. after a
  //    coordinator restart: not counted as a failure)
  const cap = agentCapabilities.get(agentId);
  if (!cap?.publicKeyPem) return rejectUnproven("invalid_signature", "no_public_key", false);

  // 4. Verify signature
  const sigResult = verifySignedRequest({
    method: "POST",
    path: routePath,
    headers: signed,
    publicKeyPem: cap.publicKeyPem,
    maxSkewMs: SECURITY_MAX_SKEW_MS,
    // Body binding: x-body-sha256 must be the hash of the bytes actually received. Every agent
    // build since signing shipped hashes JSON.stringify(body), the same bytes it sends.
    rawBody: opts?.rawBody ?? "",
  });

  if (!sigResult.valid) {
    // Only a body mismatch comes after the signature checked out (a signed request replayed with a
    // new payload): that one is the agent's key. Skew and bad signatures prove nothing about who sent them.
    if (sigResult.reason !== "body_hash_mismatch") {
      return rejectUnproven(sigResult.reason === "timestamp_skew" ? "replay_attempt" : "invalid_signature", sigResult.reason ?? "invalid_signature");
    }
    securityLog.log({
      level: securityLog.severity("replay_attempt"),
      event: "replay_attempt",
      source: { type: "agent", id: agentId, ip: clientIp },
      details: { reason: sigResult.reason, route: routePath },
      action: "reject_request",
      coordinatorId: identity.peerId,
    });
    behaviorTracker.recordProtocolViolation(agentId, "replay_attempt");
    return "rejected";
  }

  // 5. Per-agent rate limit, now that the request is the agent's own — skip for loopback.
  //    Over the limit is not an authentication failure: the request is refused with 429 and
  //    Retry-After (AgentRateLimitedError, answered by the coordinator's error handler) and is
  //    not recorded as a protocol violation, so it feeds no behaviour rule.
  //    Streamed reply pieces count against their own, larger budget, and a proven agent over its
  //    budget is logged as agent_rate_limited (INFO): auth_rate_limit_hit, which alerts, stays for
  //    addresses turned away before any signature checked out (step 2).
  //    /result and lease-only heartbeats have a budget of their own (agentLeaseRateLimiter), so pulls
  //    cannot starve what keeps a claim alive and returns its work; every budget grows with the
  //    agent's reported model slots. A refused result or lease heartbeat is logged apart
  //    (agent_lease_traffic_rate_limited, WARN, once a minute per agent): its claims may lapse.
  //    /pull and other heartbeats have a budget of their own as well (agentPullRateLimiter, D6):
  //    the agent-mesh connect/relay pings a busy multi-slot host sends on every pass cannot refuse
  //    its pulls. An agent that reports no slots gets each budget's base only.
  const leaseTraffic = isLeaseTraffic(routePath, opts?.rawBody);
  const limiter =
    routePath === "/inference/chunks" ? agentChunkRateLimiter :
    leaseTraffic ? agentLeaseRateLimiter :
    isPullTraffic(routePath, opts?.rawBody) ? agentPullRateLimiter :
    agentRateLimiter;
  if (!isLoopback && !limiter.check(agentId)) {
    const retryAfterMs = limiter.retryAfterMs(agentId);
    if (leaseTraffic && shouldLogLeaseLimit(agentId)) {
      securityLog.log({
        level: securityLog.severity("agent_lease_traffic_rate_limited"),
        event: "agent_lease_traffic_rate_limited",
        source: { type: "agent", id: agentId, ip: clientIp },
        details: { route: routePath, retryAfterMs, limitPerWindow: limiter.limitFor(agentId) },
        action: "reject_request",
        coordinatorId: identity.peerId,
      });
    }
    securityLog.log({
      level: securityLog.severity("agent_rate_limited"),
      event: "agent_rate_limited",
      source: { type: "agent", id: agentId, ip: clientIp },
      details: { route: routePath, retryAfterMs },
      action: "reject_request",
      coordinatorId: identity.peerId,
    });
    throw new AgentRateLimitedError(retryAfterMs);
  }

  // 6. Nonce replay detection
  const nonceResult = await verifyNonce(nonceStore, {
    nonce: sigResult.nonce!,
    sourceId: agentId,
    timestampMs: Number(signed["x-timestamp-ms"]),
    maxSkewMs: SECURITY_MAX_SKEW_MS,
    ttlMs: SECURITY_NONCE_TTL_MS,
  });

  if (!nonceResult.valid) {
    securityLog.log({
      level: securityLog.severity("replay_attempt"),
      event: "replay_attempt",
      source: { type: "agent", id: agentId },
      details: { nonce: sigResult.nonce, reason: nonceResult.reason, route: routePath },
      action: "reject_request",
      coordinatorId: identity.peerId,
    });
    behaviorTracker.recordProtocolViolation(agentId, "replay_attempt");
    return "rejected";
  }

  return { agentId: sigResult.agentId!, nonce: sigResult.nonce! };
}

/** Whose credits a submitted task spends: see submitterAccountDecision. */
export async function resolveSubmitterAccount(
  req: { headers: Record<string, unknown>; ip: string },
  requested: string,
  routePath = "/submit"
): Promise<{ accountId: string } | { status: number; error: string }> {
  const headers = (req.headers ?? {}) as Record<string, unknown>;
  const portalService = hasPortalServiceToken(headers);
  const verified = portalService
    ? null
    : await verifyAgentRequest(headers, routePath, req.ip, { allowUnsigned: true, rawBody: rawBodyOf(req as any) });
  const signer = verified && verified !== "rejected" ? verified.agentId : null;
  return submitterAccountDecision({
    requested,
    portalService,
    signature: verified === "rejected" ? "rejected" : signer ? { agentId: signer } : null,
    ownerAccountId: signer ? (await pgStore?.getAgentOwnership(signer))?.accountId : undefined,
    // Same rule as registration: the socket is this machine and no proxy relayed the request.
    loopback: requestOrigin(req).loopback
  });
}

/**
 * Whose account an /account/* call is for: the portal (service token) names it; otherwise the
 * signing agent's owner (or the agent itself when it has no owner yet).
 */
/** Who called an account route: the portal (service token, naming the account) or a signed agent (billed to its owner). */
export type CallerAccount = { accountId: string; via: "portal" } | { accountId: string; via: "agent"; agentId: string; ownerAccountId: string | null };

export async function callerAccount(req: any, routePath: string, requested?: string): Promise<CallerAccount | { status: number; error: string }> {
  const headers = (req.headers ?? {}) as Record<string, unknown>;
  // The portal path needs the header itself: with no token configured (development) every request
  // would otherwise count as the portal's.
  if (isPortalCaller(headers)) return requested ? { accountId: requested, via: "portal" } : { status: 400, error: "account_required" };
  const verified = await verifyAgentRequest(headers, routePath, req.ip, { requireSigned: true, rawBody: rawBodyOf(req) });
  if (!verified || verified === "rejected") return { status: 401, error: "signature_invalid" };
  const ownerAccountId = (await pgStore?.getAgentOwnership(verified.agentId))?.accountId ?? null;
  return { accountId: ownerAccountId ?? verified.agentId, via: "agent", agentId: verified.agentId, ownerAccountId };
}

/* ── Admin dashboard (token-gated) ── */
export const ADMIN_API_TOKEN = ADMIN_API_TOKENS.current;

/**
 * Operator routes: the request must come from inside (loopback, Fly's private network, or
 * ADMIN_ALLOWED_CIDRS, decided from the socket; never through the public edge proxy) and carry the
 * admin token (current, or the previous one during a rotation). See src/common/admin-origin.ts.
 */
export function authorizeAdmin(req: any, reply: any): boolean {
  if (!ADMIN_API_TOKENS.current) {
    reply.code(503).send({ error: "admin_dashboard_not_configured" });
    return false;
  }
  const origin = adminOriginDecision(socketAddressOf(req), (req.headers ?? {}) as Record<string, unknown>, ADMIN_ORIGIN_POLICY);
  if (!origin.ok) {
    reply.code(403).send({ error: "admin_internal_only", reason: origin.reason });
    return false;
  }
  const headerToken = readHeaderValue(req.headers ?? {}, "x-admin-token");
  if (!headerToken || !matchesTokenSet(headerToken, ADMIN_API_TOKENS)) {
    reply.code(401).send({ error: "invalid_admin_token" });
    return false;
  }
  return true;
}

/** authorizeAdmin without a reply: true only for an internal request with a valid admin token. */
export function isAdminRequest(req: any): boolean {
  if (!ADMIN_API_TOKENS.current) return false;
  if (!adminOriginDecision(socketAddressOf(req), (req.headers ?? {}) as Record<string, unknown>, ADMIN_ORIGIN_POLICY).ok) return false;
  return matchesTokenSet(readHeaderValue(req.headers ?? {}, "x-admin-token"), ADMIN_API_TOKENS);
}

/**
 * Money routes the portal calls for a logged-in user (withdraw, payout destinations, callback
 * confirmation). The service token is required; on top of it, a portal action assertion
 * (src/security/portal-action.ts) binds the request to the account, the action and its
 * parameters. An assertion that is present is always checked. Without one the request is refused
 * when REQUIRE_PORTAL_ACTION_SIGNATURE is on, and accepted (logged) during the transition.
 * Sends the refusal and returns false.
 */
export async function requirePortalMoneyAction(
  req: any,
  reply: any,
  expected: { accountId: string; action: PortalAction; body: Record<string, unknown> },
  opts: { require?: boolean; keys?: readonly KeyObject[] } = {}
): Promise<boolean> {
  const required = opts.require ?? REQUIRE_PORTAL_ACTION_SIGNATURE;
  const keys = opts.keys ?? portalActionKeys();
  const header = readHeaderValue(req.headers ?? {}, PORTAL_ACTION_HEADER);
  const log = (req as { log?: { warn: (o: unknown, m: string) => void; info: (o: unknown, m: string) => void } }).log;
  if (!header) {
    if (!required) {
      log?.info({ action: expected.action, accountId: expected.accountId }, "portal_action_unsigned_accepted");
      return true;
    }
    reply.code(401).send({ ok: false, error: "portal_action_signature_required" });
    return false;
  }
  if (keys.length === 0) {
    reply.code(503).send({ ok: false, error: "portal_action_keys_not_configured" });
    return false;
  }
  const result = await verifyPortalAction(header, expected, {
    keys,
    nonceOnce: async (nonce, expiresAtMs) => {
      if (nonceStore.insertIfAbsent) return nonceStore.insertIfAbsent(nonce, "portal", expiresAtMs);
      if (await nonceStore.exists(nonce)) return false;
      await nonceStore.insert(nonce, "portal", expiresAtMs);
      return true;
    }
  });
  if (!result.ok) {
    log?.warn({ action: expected.action, accountId: expected.accountId, reason: result.reason }, "portal_action_refused");
    reply.code(401).send({ ok: false, error: "portal_action_invalid", reason: result.reason });
    return false;
  }
  return true;
}
