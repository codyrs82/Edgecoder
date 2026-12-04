// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { timingSafeEqual } from "node:crypto";
import { edgeClient, isCloudflareAddress, isPublicFlyIngress, type EdgeTrust } from "./client-ip.js";

/*
 * Origin lock (docs/security/cloudflare.md): the Fly origin only serves internet traffic that
 * came through Cloudflare, so `<app>.fly.dev` cannot be used to go around the edge.
 *
 * A Cloudflare Transform Rule sets ORIGIN_LOCK_HEADER to a shared secret on every request it
 * forwards for the zone. The portal has checked it since it moved behind Cloudflare
 * (PORTAL_ORIGIN_LOCK_TOKEN, src/portal/security.ts); this is the same header and the same
 * secret for the coordinators (COORDINATOR_ORIGIN_LOCK_TOKEN).
 *
 * Only requests from Fly's public edge are checked. Health checks and private-network calls
 * (`<app>.internal`, the internal admin listener, Flycast) never pass that edge, carry no
 * Fly-Client-IP, and are let through: see isPublicFlyIngress. Off Fly the lock does nothing.
 */
export const ORIGIN_LOCK_HEADER = "x-edgecoder-origin";

export interface OriginLockPolicy {
  /** Accepted secrets: the current one, and the previous one during a rotation. Empty: lock off. */
  tokens: string[];
  /**
   * Paths (no query string) answered without the secret. The coordinator exempts its
   * unauthenticated health check, which the deploy smoke test reads on <app>.fly.dev.
   */
  exemptPaths?: ReadonlySet<string>;
  /**
   * This service's public hostnames (behind Cloudflare). A refused request naming one of them is
   * a connection from before the move behind the edge: it gets 421 so the client reconnects.
   */
  publicHosts?: readonly string[];
  /** Also require the peer Fly reports to be a Cloudflare address. */
  requireCloudflarePeer: boolean;
  /** Log what would be refused (origin_lock_would_refuse) and serve it: a dry run before enforcing. */
  reportOnly?: boolean;
  trust: EdgeTrust;
}

export type OriginLockDecision =
  | { ok: true; via: "off" | "internal" | "exempt" | "edge"; /** The secret arrived from an address outside Cloudflare's ranges. */ unexpectedPeer?: string }
  | { ok: false; reason: "no_edge_token" | "not_cloudflare_peer" };

/** Comma-separated secrets (current first, previous second while rotating). */
export function parseOriginLockTokens(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

export function headerMatchesToken(value: unknown, tokens: readonly string[]): boolean {
  if (typeof value !== "string" || !value) return false;
  const a = Buffer.from(value);
  let matched = false;
  for (const t of tokens) {
    const b = Buffer.from(t);
    if (a.length === b.length && timingSafeEqual(a, b)) matched = true;
  }
  return matched;
}

export function originLockDecision(headers: Record<string, unknown>, policy: OriginLockPolicy, path?: string): OriginLockDecision {
  if (policy.tokens.length === 0) return { ok: true, via: "off" };
  if (path !== undefined && policy.exemptPaths?.has(path.split("?")[0])) return { ok: true, via: "exempt" };
  if (!isPublicFlyIngress(headers, policy.trust)) return { ok: true, via: policy.trust.onFly ? "internal" : "off" };
  if (!headerMatchesToken(headers[ORIGIN_LOCK_HEADER], policy.tokens)) return { ok: false, reason: "no_edge_token" };
  const client = edgeClient(headers, policy.trust);
  if (isCloudflareAddress(client.edgePeer, policy.trust)) return { ok: true, via: "edge" };
  if (policy.requireCloudflarePeer) return { ok: false, reason: "not_cloudflare_peer" };
  return { ok: true, via: "edge", unexpectedPeer: client.edgePeer ?? "unknown" };
}

/** The Host header without a port, lower case. */
function hostOnly(host: unknown): string {
  return typeof host === "string" ? host.trim().toLowerCase().replace(/:\d+$/, "") : "";
}

/**
 * The status for a request the lock refuses: 421 when it named one of the service's public
 * hostnames (it reached the origin on a connection that predates the move behind Cloudflare and
 * should be retried on a new one), 403 otherwise (the origin's own name, an address, no Host).
 */
export function lockedStatus(host: unknown, publicHosts: readonly string[] = []): 403 | 421 {
  const h = hostOnly(host);
  return h && publicHosts.some((p) => hostOnly(p) === h) ? 421 : 403;
}

/** The hostname of a URL, lower case, or "" (e.g. for publicHosts from COORDINATOR_PUBLIC_URL). */
export function hostOfUrl(url: string | undefined): string {
  try {
    return url ? new URL(url).hostname.toLowerCase() : "";
  } catch {
    return "";
  }
}

interface LockApp {
  addHook(name: "onRequest", fn: (req: any, reply: any) => Promise<unknown>): unknown;
  log: { warn(obj: unknown, msg?: string): void; info(obj: unknown, msg?: string): void };
}

/**
 * Refuse internet requests that did not come through the edge. Register it before any other hook
 * or route so nothing answers a locked-out request. Does nothing when no token is configured.
 */
export function registerOriginLock(app: LockApp, policy: OriginLockPolicy, service: string): void {
  if (policy.tokens.length === 0) return;
  if (!policy.trust.onFly) {
    app.log.warn({ service }, "origin lock token is set but FLY_APP_NAME is not: the lock only applies on Fly and is off");
    return;
  }
  app.log.info(
    { service, requireCloudflarePeer: policy.requireCloudflarePeer, reportOnly: Boolean(policy.reportOnly) },
    policy.reportOnly ? "origin lock in report-only mode: direct requests are logged, not refused" : "origin lock on: internet requests must come through the edge"
  );
  // One line per unexpected peer per hour: the secret arriving from outside Cloudflare means it leaked
  // (or Cloudflare added a range: CLOUDFLARE_EXTRA_IP_RANGES).
  const warnedAt = new Map<string, number>();
  const oncePerHour = (key: string): boolean => {
    const now = Date.now();
    if (now - (warnedAt.get(key) ?? 0) <= 3_600_000) return false;
    if (warnedAt.size > 500) warnedAt.clear();
    warnedAt.set(key, now);
    return true;
  };
  app.addHook("onRequest", async (req, reply) => {
    const d = originLockDecision((req.headers ?? {}) as Record<string, unknown>, policy, req.raw?.url ?? req.url);
    if (!d.ok && policy.reportOnly) {
      const peer = edgeClient((req.headers ?? {}) as Record<string, unknown>, policy.trust).edgePeer ?? "unknown";
      if (oncePerHour(`refuse:${peer}`)) app.log.warn({ service, peer, reason: d.reason }, "origin_lock_would_refuse");
      return;
    }
    if (!d.ok) {
      const status = lockedStatus(req.headers?.host, policy.publicHosts);
      if (oncePerHour(`locked:${status}:${edgeClient((req.headers ?? {}) as Record<string, unknown>, policy.trust).edgePeer ?? "unknown"}`)) {
        app.log.warn({ service, status, host: hostOnly(req.headers?.host), reason: d.reason }, "origin_lock_refused");
      }
      // 421: a connection opened to the public name before it moved behind Cloudflare (HTTP/2
      // clients keep one connection open for as long as they use it, so they never look the name
      // up again). 421 Misdirected Request tells them to retry on a new connection, which
      // resolves the name afresh and goes through the edge. Close this one too.
      if (status === 421) reply.header("connection", "close");
      return reply.code(status).send({ error: "origin_locked", detail: "This service is only reachable through its public domain." });
    }
    if (d.unexpectedPeer && oncePerHour(d.unexpectedPeer)) {
      app.log.warn({ service, peer: d.unexpectedPeer }, "origin_lock_token_from_non_cloudflare_peer");
    }
  });
}
