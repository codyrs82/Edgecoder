// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { BlockList, isIPv4, isIPv6 } from "node:net";

/*
 * The real client address of a request that reached a Fly app, with or without Cloudflare in
 * front (docs/security/cloudflare.md).
 *
 * Fly's edge proxy sets Fly-Client-IP to the address that connected to it and overwrites whatever
 * the client sent. Directly that is the client. Behind Cloudflare it is a Cloudflare edge address,
 * the same few for every visitor, and the client is in CF-Connecting-IP.
 *
 * CF-Connecting-IP is an ordinary header: anyone who connects to the Fly hostname directly can
 * send it. So it is read only when the peer Fly reports (Fly-Client-IP) is inside Cloudflare's
 * published ranges. From any other peer it is ignored and Fly-Client-IP is the client, as before.
 *
 * Off Fly (no FLY_APP_NAME) neither header is believed here; the coordinator's
 * COORDINATOR_TRUST_PROXY and the portal's socket address cover that case.
 */

/** The day the lists below were read from https://www.cloudflare.com/ips-v4 and /ips-v6. */
export const CLOUDFLARE_IP_RANGES_AS_OF = "2026-12-02";

export const CLOUDFLARE_IPV4_RANGES = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22"
] as const;

export const CLOUDFLARE_IPV6_RANGES = [
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32"
] as const;

/** Fly's private network (6PN). Flycast requests carry a Fly-Client-IP from this range. */
const FLY_PRIVATE_RANGE = "fdaa::/16";

/** A bare IPv4/IPv6 address from a header or socket value, or undefined. */
export function normalizeIp(raw: unknown): string | undefined {
  const first = Array.isArray(raw) ? raw.find((v) => typeof v === "string") : raw;
  if (typeof first !== "string") return undefined;
  let v = first.trim();
  if (!v) return undefined;
  if (v.startsWith("[") && v.includes("]")) v = v.slice(1, v.indexOf("]"));
  const zone = v.indexOf("%");
  if (zone > 0) v = v.slice(0, zone);
  if (v.toLowerCase().startsWith("::ffff:") && isIPv4(v.slice(7))) v = v.slice(7);
  return isIPv4(v) || isIPv6(v) ? v : undefined;
}

function addCidr(list: BlockList, cidr: string): void {
  const [addrRaw, prefixRaw] = cidr.trim().split("/");
  const addr = normalizeIp(addrRaw);
  if (!addr) throw new Error(`invalid CIDR "${cidr}"`);
  const family = isIPv4(addr) ? "ipv4" : "ipv6";
  const max = family === "ipv4" ? 32 : 128;
  const prefix = prefixRaw === undefined ? max : Number(prefixRaw);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) throw new Error(`invalid CIDR "${cidr}"`);
  list.addSubnet(addr, prefix, family);
}

function splitList(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

function contains(list: BlockList, ip: string): boolean {
  return list.check(ip, isIPv4(ip) ? "ipv4" : "ipv6");
}

/** Problems with a CLOUDFLARE_EXTRA_IP_RANGES value, or null (config validation). */
export function cloudflareExtraRangesProblem(raw: string | undefined): string | null {
  try {
    const list = new BlockList();
    for (const c of splitList(raw)) addCidr(list, c);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/**
 * Which edges this process believes. `cloudflare` is the embedded list plus
 * CLOUDFLARE_EXTRA_IP_RANGES (for a range Cloudflare adds before the list here is updated).
 */
export interface EdgeTrust {
  /** FLY_APP_NAME is set: Fly's proxy is in front and Fly-Client-IP is its own. */
  onFly: boolean;
  cloudflare: BlockList;
  flyPrivate: BlockList;
}

export function edgeTrustFromEnv(env: NodeJS.ProcessEnv = process.env): EdgeTrust {
  const cloudflare = new BlockList();
  for (const c of [...CLOUDFLARE_IPV4_RANGES, ...CLOUDFLARE_IPV6_RANGES, ...splitList(env.CLOUDFLARE_EXTRA_IP_RANGES)]) addCidr(cloudflare, c);
  const flyPrivate = new BlockList();
  addCidr(flyPrivate, FLY_PRIVATE_RANGE);
  return { onFly: Boolean((env.FLY_APP_NAME ?? "").trim()), cloudflare, flyPrivate };
}

let defaultTrust: { key: string; trust: EdgeTrust } | undefined;
/** edgeTrustFromEnv(process.env), built once per distinct value of the two variables it reads. */
export function defaultEdgeTrust(env: NodeJS.ProcessEnv = process.env): EdgeTrust {
  const key = `${env.FLY_APP_NAME ?? ""}\n${env.CLOUDFLARE_EXTRA_IP_RANGES ?? ""}`;
  if (!defaultTrust || defaultTrust.key !== key) defaultTrust = { key, trust: edgeTrustFromEnv(env) };
  return defaultTrust.trust;
}

export function isCloudflareAddress(ip: string | undefined, trust: EdgeTrust): boolean {
  const v = normalizeIp(ip);
  return Boolean(v) && contains(trust.cloudflare, v!);
}

export type EdgeClient =
  /** Came through Cloudflare: `ip` is CF-Connecting-IP, `edgePeer` the Cloudflare address Fly saw. */
  | { via: "cloudflare"; ip: string; edgePeer: string }
  /** Came straight to Fly's edge (or through Cloudflare without a usable CF-Connecting-IP). */
  | { via: "fly"; ip: string; edgePeer: string }
  /** Fly's private network through Flycast: `ip` is a 6PN address. */
  | { via: "fly-private"; ip: string; edgePeer: string }
  /** No Fly edge header (not on Fly, or a direct private-network / health-check request). */
  | { via: "none"; ip?: undefined; edgePeer?: undefined };

/**
 * The client of a request as the edges in front of this app report it. Only meaningful on Fly;
 * returns `{ via: "none" }` elsewhere, and for requests that did not pass Fly's proxy.
 */
export function edgeClient(headers: Record<string, unknown> | undefined | null, trust: EdgeTrust = defaultEdgeTrust()): EdgeClient {
  if (!trust.onFly || !headers) return { via: "none" };
  const peer = normalizeIp(headers["fly-client-ip"]);
  if (!peer) return { via: "none" };
  if (contains(trust.flyPrivate, peer)) return { via: "fly-private", ip: peer, edgePeer: peer };
  if (contains(trust.cloudflare, peer)) {
    const client = normalizeIp(headers["cf-connecting-ip"]);
    if (client) return { via: "cloudflare", ip: client, edgePeer: peer };
  }
  return { via: "fly", ip: peer, edgePeer: peer };
}

/**
 * True when the request entered from the internet through Fly's public edge. Fly's proxy sets
 * Fly-Client-IP and Fly-Forwarded-Port on every such request; health checks and calls over the
 * private network (`<app>.internal`) reach the machine directly and carry neither. A Flycast
 * request passes the proxy but its Fly-Client-IP is a 6PN address, so it is not public.
 */
export function isPublicFlyIngress(headers: Record<string, unknown> | undefined | null, trust: EdgeTrust = defaultEdgeTrust()): boolean {
  if (!trust.onFly || !headers) return false;
  const raw = headers["fly-client-ip"];
  if (raw === undefined) return headers["fly-forwarded-port"] !== undefined;
  const peer = normalizeIp(raw);
  return !(peer && contains(trust.flyPrivate, peer));
}
