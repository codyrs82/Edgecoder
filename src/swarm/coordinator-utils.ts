// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

export { safeTokenEqual } from "../common/crypto-utils.js";
import { carriesProxyHeaders } from "../common/proxy-headers.js";
import { edgeClient, edgeTrustFromEnv, type EdgeTrust } from "../common/client-ip.js";

export function normalizeIpCandidate(raw: string): string | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  if (value.toLowerCase() === "unknown") return undefined;
  if (value.startsWith("::ffff:")) return value.slice(7);
  if (value.startsWith("[") && value.includes("]")) return value.slice(1, value.indexOf("]"));
  const colonCount = (value.match(/:/g) ?? []).length;
  if (colonCount === 1 && /^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(value)) {
    return value.split(":")[0];
  }
  return value;
}

export function readHeaderValue(headers: Record<string, unknown>, key: string): string | undefined {
  const raw = headers[key];
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    const first = raw.find((item) => typeof item === "string");
    return typeof first === "string" ? first : undefined;
  }
  return undefined;
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const value = normalizeIpCandidate(address);
  return value === "::1" || (value !== undefined && /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value));
}

/**
 * Which forwarded-IP headers the coordinator may believe. Any client can send these headers, so
 * by default none are trusted and the client IP is the TCP peer address.
 * - COORDINATOR_TRUST_PROXY: comma-separated addresses of reverse proxies in front of this
 *   coordinator. Only a request whose TCP peer is one of them has its X-Forwarded-For /
 *   X-Real-IP / CF-Connecting-IP / True-Client-IP read.
 * - On Fly (FLY_APP_NAME set by the Fly runtime) the edge proxy sets Fly-Client-IP, and that one
 *   header is read; the others are ignored, with one exception: when Fly-Client-IP is a Cloudflare
 *   address (the coordinator is behind Cloudflare, docs/security/cloudflare.md) the client is
 *   CF-Connecting-IP. From any other peer CF-Connecting-IP is ignored (src/common/client-ip.ts).
 * The result is for display, geolocation and audit only. It never grants trust: the loopback
 * self-registration exemption is decided from the socket (see isLoopbackSocket), and proxy
 * headers can only take loopback status away.
 */
export interface ClientIpTrust {
  trustedProxies: string[];
  onFly: boolean;
  /** Cloudflare's ranges, for CF-Connecting-IP on Fly. Unset: CF-Connecting-IP is never read on Fly. */
  edge?: EdgeTrust;
}

export function clientIpTrustFromEnv(env: NodeJS.ProcessEnv = process.env): ClientIpTrust {
  const trustedProxies = (env.COORDINATOR_TRUST_PROXY ?? "")
    .split(",")
    .map((item) => normalizeIpCandidate(item))
    .filter((item): item is string => Boolean(item));
  const edge = edgeTrustFromEnv(env);
  return { trustedProxies, onFly: edge.onFly, edge };
}

const NO_PROXY_TRUST: ClientIpTrust = { trustedProxies: [], onFly: false };

/** The TCP peer address of a Fastify request (never a header). */
export function socketRemoteAddress(req: { socket?: { remoteAddress?: string }; raw?: { socket?: { remoteAddress?: string } } }): string | undefined {
  const raw = req.socket?.remoteAddress ?? req.raw?.socket?.remoteAddress;
  return typeof raw === "string" ? normalizeIpCandidate(raw) : undefined;
}

/**
 * True when the TCP peer is this machine, is not a configured reverse proxy, and the request
 * carries no proxy headers (X-Forwarded-For, Forwarded, X-Real-IP, Via, ...): a same-host proxy
 * connects from 127.0.0.1 for every internet caller, so a relayed request is never "self", with
 * or without COORDINATOR_TRUST_PROXY. Headers can only take loopback status away, never grant it.
 */
export function isLoopbackSocket(
  socketIp: string | undefined,
  trust: ClientIpTrust = NO_PROXY_TRUST,
  headers?: Record<string, unknown>
): boolean {
  if (!isLoopbackAddress(socketIp)) return false;
  if (carriesProxyHeaders(headers)) return false;
  const normalized = normalizeIpCandidate(socketIp!);
  return !trust.trustedProxies.includes(normalized ?? "");
}

/**
 * True for a loopback request that relays an outside caller while COORDINATOR_TRUST_PROXY is
 * unset: the coordinator sits behind a same-host proxy it was not told about (worth a warning).
 */
export function untrustedLocalProxy(socketIp: string | undefined, headers: Record<string, unknown> | undefined, trust: ClientIpTrust): boolean {
  return !trust.onFly && trust.trustedProxies.length === 0 && isLoopbackAddress(socketIp) && carriesProxyHeaders(headers);
}

/**
 * Whether a loopback /register may skip portal validation. Outside production any loopback caller
 * may (development, tests, the desktop app's local coordinator). In production the caller must be
 * the embedded worker this process started (it proves the per-process secret) or the operator must
 * opt in with COORDINATOR_LOOPBACK_SELF_REGISTRATION=true for a separately run agent on the same
 * machine. Everyone else registers with a portal enrollment token like any agent.
 */
export function loopbackSelfRegistrationAllowed(input: {
  loopback: boolean;
  selfAgentProof: boolean;
  production: boolean;
  optIn: boolean;
}): boolean {
  if (!input.loopback) return false;
  return input.selfAgentProof || !input.production || input.optIn;
}

/** Client IP for display, geolocation and audit. See ClientIpTrust for which headers count. */
export function extractClientIp(
  headers: Record<string, unknown>,
  socketIp?: string,
  trust: ClientIpTrust = NO_PROXY_TRUST
): string | undefined {
  const peer = typeof socketIp === "string" ? normalizeIpCandidate(socketIp) : undefined;
  if (trust.onFly) {
    if (trust.edge) {
      const client = edgeClient(headers, trust.edge);
      if (client.via === "cloudflare") return client.ip;
    }
    const fly = readHeaderValue(headers, "fly-client-ip");
    const normalized = fly ? normalizeIpCandidate(fly) : undefined;
    return normalized ?? peer;
  }
  if (peer && trust.trustedProxies.includes(peer)) {
    for (const key of ["cf-connecting-ip", "x-real-ip", "true-client-ip"]) {
      const headerValue = readHeaderValue(headers, key);
      const normalized = headerValue ? normalizeIpCandidate(headerValue) : undefined;
      if (normalized) return normalized;
    }
    const forwarded = readHeaderValue(headers, "x-forwarded-for");
    if (forwarded) {
      // Right to left: each trusted proxy appends the address it saw, so the last entry that is
      // not one of our proxies is the client. Entries left of it are client-supplied.
      const parts = forwarded.split(",").map((part) => normalizeIpCandidate(part)).filter((part): part is string => Boolean(part));
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (!trust.trustedProxies.includes(parts[i])) return parts[i];
      }
    }
  }
  return peer;
}

export function normalizeUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    parsed.pathname = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

export function pairKey(a: string, b: string): string {
  return [a, b].sort().join("::");
}

export function weightedMedian(entries: Array<{ value: number; weight: number }>): number {
  if (entries.length === 0) return 0;
  const sorted = [...entries].sort((a, b) => a.value - b.value);
  const totalWeight = sorted.reduce((sum, item) => sum + Math.max(0, item.weight), 0);
  if (totalWeight <= 0) return sorted[Math.floor(sorted.length / 2)]?.value ?? 0;
  let cumulative = 0;
  for (const item of sorted) {
    cumulative += Math.max(0, item.weight);
    if (cumulative >= totalWeight / 2) return item.value;
  }
  return sorted[sorted.length - 1]?.value ?? 0;
}

export function parseRecordPayload(record: { payloadJson?: string }): Record<string, unknown> {
  if (!record.payloadJson) return {};
  try {
    return JSON.parse(record.payloadJson) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export interface ContributionStats {
  /** Credits earned by compute (reason compute_contribution). */
  earned: number;
  /** Credits spent on task submission (reason task_submit). */
  spent: number;
  /** Credits bought with sats (reason credit_purchase:<intentId>). */
  purchased: number;
}

export type ContributionPolicyDecision = { ok: true; reason: "burst_balance" | "ratio_ok" | "nothing_spent" } | { ok: false; reason: string };

/**
 * Contribute-first policy for POST /submit. An account may submit when it holds at least
 * `burstCredits`, or when (earned + purchased) / spent >= `minRatio`.
 *
 * Purchased credits count as "earned": someone who pays sats for credits has paid for the
 * compute they consume, so a pure consumer (never contributes compute) can keep submitting
 * as long as purchases keep pace with spend. Before this, only compute_contribution counted,
 * so a buyer below the burst threshold who had ever submitted got contribute_first_required.
 */
export function contributionPolicyDecision(
  stats: ContributionStats,
  balance: number,
  cfg: { burstCredits: number; minRatio: number }
): ContributionPolicyDecision {
  if (balance >= cfg.burstCredits) return { ok: true, reason: "burst_balance" };
  if (stats.spent <= 0) return { ok: true, reason: "nothing_spent" };
  const effectiveEarned = Math.max(0, stats.earned) + Math.max(0, stats.purchased);
  const ratio = effectiveEarned / stats.spent;
  if (ratio < cfg.minRatio) {
    return {
      ok: false,
      reason:
        `contribute_first_policy: earned=${stats.earned.toFixed(3)} purchased=${stats.purchased.toFixed(3)} ` +
        `spent=${stats.spent.toFixed(3)} ratio=${ratio.toFixed(3)} min=${cfg.minRatio}`
    };
  }
  return { ok: true, reason: "ratio_ok" };
}

export function computeIntentFee(amountSats: number, feeBps: number): { feeSats: number; netSats: number } {
  const feeSats = Math.floor((amountSats * feeBps) / 10000);
  const netSats = Math.max(0, amountSats - feeSats);
  return { feeSats, netSats };
}

/**
 * Whose credits a POST /submit spends. The shared mesh token says nothing about the caller's
 * account, so naming one takes the portal service token (the portal binds it from the session),
 * a request signed by a registered agent (it spends its owner's account, linked at registration,
 * or its own id when unowned), or a loopback caller (the desktop app's own coordinator).
 * Anyone else may only submit anonymously.
 */
export function submitterAccountDecision(input: {
  requested: string;
  portalService: boolean;
  signature: { agentId: string } | "rejected" | null;
  ownerAccountId?: string;
  loopback: boolean;
}): { accountId: string } | { status: number; error: string } {
  const { requested } = input;
  if (input.portalService) return { accountId: requested };
  if (input.signature === "rejected") return { status: 401, error: "invalid_signature" };
  if (input.signature) {
    const owner = input.ownerAccountId ?? input.signature.agentId;
    // A remote agent's work is paid for by its owner: "anonymous" (unbilled, and unpaid for the
    // workers that run it) is for the coordinator's own callers (loopback, mesh token) only.
    if (requested === "anonymous") return input.loopback ? { accountId: "anonymous" } : { accountId: owner };
    if (requested !== owner && requested !== input.signature.agentId) {
      return { status: 403, error: "submitter_account_mismatch" };
    }
    return { accountId: owner };
  }
  if (requested === "anonymous" || input.loopback) return { accountId: requested };
  return { status: 403, error: "submitter_signature_required" };
}

/**
 * Failed signed requests per client address in a fixed window. Failures before the signer is
 * proven belong to the address they came from, never to the agent id the request claimed.
 */
export class PreAuthFailureCounter {
  private readonly windows = new Map<string, { startMs: number; count: number }>();
  constructor(private readonly max: number, private readonly windowMs: number, private readonly maxKeys = 50_000) {}

  record(key: string, nowMs = Date.now()): void {
    const w = this.windows.get(key);
    if (w && nowMs - w.startMs < this.windowMs) {
      w.count++;
      return;
    }
    if (!w && this.windows.size >= this.maxKeys) this.prune(nowMs);
    if (!w && this.windows.size >= this.maxKeys) this.windows.delete(this.windows.keys().next().value as string);
    this.windows.set(key, { startMs: nowMs, count: 1 });
  }

  blocked(key: string, nowMs = Date.now()): boolean {
    const w = this.windows.get(key);
    return Boolean(w && nowMs - w.startMs < this.windowMs && w.count >= this.max);
  }

  private prune(nowMs: number): void {
    for (const [k, w] of this.windows) if (nowMs - w.startMs >= this.windowMs) this.windows.delete(k);
  }
}

/**
 * Whether a gossip message may be pushed down a /mesh/ws connection. Task offers carry the task's
 * input, so they go only to connections that proved the bound peer's key (a signed bind).
 */
export function mayRelayOverWs(messageType: string, authenticatedBinding: boolean): boolean {
  return authenticatedBinding || messageType !== "task_offer";
}
