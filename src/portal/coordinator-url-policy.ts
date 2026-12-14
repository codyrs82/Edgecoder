// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { isIP } from "node:net";
import { blockedAddressReason } from "../web-tool/ssrf.js";

/*
 * Which coordinator URLs the portal may call with its credentials (x-portal-service-token).
 *
 * Coordinator URLs reach the portal from the control plane's /network/coordinators list, which
 * peers can influence. Before any credential is attached the URL must pass this policy:
 * - strict (production, or whenever PORTAL_COORDINATOR_HOSTS is set): https only, no userinfo,
 *   no IP-literal or localhost / .local / .internal host in private, loopback or link-local space,
 *   and the hostname must be on the allowlist.
 * - the allowlist is PORTAL_COORDINATOR_HOSTS (comma list of hostnames or URLs) or, when unset,
 *   the hosts of the configured COORDINATOR_DISCOVERY_URLS.
 * - outside production with no PORTAL_COORDINATOR_HOSTS, everything passes (local development).
 */

export interface CoordinatorUrlPolicy {
  strict: boolean;
  allowedHosts: Set<string>;
}

/** A URL's hostname, lower-cased and without a trailing dot; null when it does not parse. */
export function urlHost(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
}

/** A PORTAL_COORDINATOR_HOSTS entry (a bare host or a URL) as a hostname. */
function hostOf(entry: string): string | null {
  const raw = entry.trim();
  return raw ? urlHost(raw.includes("://") ? raw : `https://${raw}`) : null;
}

export function coordinatorUrlPolicyFromEnv(env: NodeJS.ProcessEnv, discoveryUrls: string[]): CoordinatorUrlPolicy {
  const configured = (env.PORTAL_COORDINATOR_HOSTS ?? "").trim();
  const source = configured ? configured.split(",") : discoveryUrls;
  const allowedHosts = new Set(source.map(hostOf).filter((h): h is string => Boolean(h)));
  return { strict: env.NODE_ENV === "production" || configured.length > 0, allowedHosts };
}

function ipv4Private(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

/** True for IP literals and names that point into private, loopback or link-local space. */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  const kind = isIP(h);
  if (kind === 4) return ipv4Private(h) || blockedAddressReason(h) !== null;
  if (kind === 6) {
    if (h === "::" || h === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    if (mapped) return ipv4Private(mapped[1]);
    if (/^f[cd]/.test(h) || /^fe[89ab]/.test(h)) return true;
    // Every other spelling: URL parsing rewrites [::ffff:127.0.0.1] to [::ffff:7f00:1], and NAT64 /
    // 6to4 prefixes carry an IPv4 address too. One address table decides (src/web-tool/ssrf.ts).
    return blockedAddressReason(h) !== null;
  }
  return false;
}

export function coordinatorUrlAllowed(raw: string, policy: CoordinatorUrlPolicy): boolean {
  if (!policy.strict) return true;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (isPrivateHost(host)) return false;
  return policy.allowedHosts.has(host);
}

export function filterCoordinatorUrls(urls: string[], policy: CoordinatorUrlPolicy): string[] {
  return urls.filter((u) => coordinatorUrlAllowed(u, policy));
}
