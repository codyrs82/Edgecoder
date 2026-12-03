import { describe, expect, it } from "vitest";
import {
  CLOUDFLARE_IPV4_RANGES,
  CLOUDFLARE_IPV6_RANGES,
  cloudflareExtraRangesProblem,
  edgeClient,
  edgeTrustFromEnv,
  isCloudflareAddress,
  isPublicFlyIngress,
  normalizeIp
} from "../../src/common/client-ip.js";
import { clientIpTrustFromEnv, extractClientIp } from "../../src/swarm/coordinator-utils.js";

const fly = edgeTrustFromEnv({ FLY_APP_NAME: "edgecoder-seed" });
const CF_V4 = "172.64.0.10"; // 172.64.0.0/13
const CF_V6 = "2606:4700:10::6816:1"; // 2606:4700::/32
const CLIENT = "198.51.100.7";

describe("Cloudflare ranges", () => {
  it("embeds the published v4 and v6 lists", () => {
    expect(CLOUDFLARE_IPV4_RANGES).toHaveLength(15);
    expect(CLOUDFLARE_IPV6_RANGES).toHaveLength(7);
    expect(isCloudflareAddress(CF_V4, fly)).toBe(true);
    expect(isCloudflareAddress(CF_V6, fly)).toBe(true);
    expect(isCloudflareAddress("::ffff:104.16.1.1", fly)).toBe(true);
    expect(isCloudflareAddress("172.72.0.1", fly)).toBe(false); // just past 172.64.0.0/13
    expect(isCloudflareAddress("66.241.125.156", fly)).toBe(false);
    expect(isCloudflareAddress("2a09:8280:1::1", fly)).toBe(false);
    expect(isCloudflareAddress("not-an-ip", fly)).toBe(false);
    expect(isCloudflareAddress(undefined, fly)).toBe(false);
  });

  it("CLOUDFLARE_EXTRA_IP_RANGES extends the list and is validated", () => {
    const extended = edgeTrustFromEnv({ FLY_APP_NAME: "a", CLOUDFLARE_EXTRA_IP_RANGES: "203.0.113.0/24, 2001:db8:cf::/48" });
    expect(isCloudflareAddress("203.0.113.9", fly)).toBe(false);
    expect(isCloudflareAddress("203.0.113.9", extended)).toBe(true);
    expect(isCloudflareAddress("2001:db8:cf::1", extended)).toBe(true);
    expect(isCloudflareAddress(CF_V4, extended)).toBe(true);
    expect(cloudflareExtraRangesProblem(undefined)).toBeNull();
    expect(cloudflareExtraRangesProblem("203.0.113.0/24,2001:db8::/32")).toBeNull();
    expect(cloudflareExtraRangesProblem("203.0.113.0/40")).toMatch(/invalid CIDR/);
    expect(cloudflareExtraRangesProblem("cloudflare")).toMatch(/invalid CIDR/);
  });

  it("normalizes addresses", () => {
    expect(normalizeIp(" [2606:4700::1] ")).toBe("2606:4700::1");
    expect(normalizeIp("::ffff:1.2.3.4")).toBe("1.2.3.4");
    expect(normalizeIp(["1.2.3.4", "5.6.7.8"])).toBe("1.2.3.4");
    expect(normalizeIp("1.2.3.4, 5.6.7.8")).toBeUndefined();
    expect(normalizeIp("")).toBeUndefined();
  });
});

describe("edgeClient", () => {
  it("honours CF-Connecting-IP when Fly reports a Cloudflare peer (v4 and v6)", () => {
    expect(edgeClient({ "fly-client-ip": CF_V4, "cf-connecting-ip": CLIENT }, fly)).toEqual({ via: "cloudflare", ip: CLIENT, edgePeer: CF_V4 });
    expect(edgeClient({ "fly-client-ip": CF_V6, "cf-connecting-ip": "2001:db8::42" }, fly)).toEqual({ via: "cloudflare", ip: "2001:db8::42", edgePeer: CF_V6 });
    // an IPv6 client reaching Cloudflare, Cloudflare reaching Fly over IPv4
    expect(edgeClient({ "fly-client-ip": CF_V4, "cf-connecting-ip": "2001:db8::42" }, fly).ip).toBe("2001:db8::42");
  });

  it("ignores CF-Connecting-IP from a peer outside Cloudflare (direct hit on the Fly hostname)", () => {
    expect(edgeClient({ "fly-client-ip": "203.0.113.9", "cf-connecting-ip": CLIENT }, fly)).toEqual({ via: "fly", ip: "203.0.113.9", edgePeer: "203.0.113.9" });
    expect(edgeClient({ "fly-client-ip": "2001:db8::9", "cf-connecting-ip": CLIENT }, fly).ip).toBe("2001:db8::9");
  });

  it("falls back to the Cloudflare peer when CF-Connecting-IP is missing or not an address", () => {
    expect(edgeClient({ "fly-client-ip": CF_V4 }, fly)).toEqual({ via: "fly", ip: CF_V4, edgePeer: CF_V4 });
    expect(edgeClient({ "fly-client-ip": CF_V4, "cf-connecting-ip": "1.2.3.4, 5.6.7.8" }, fly).ip).toBe(CF_V4);
  });

  it("an extra range makes its peers believed", () => {
    const extended = edgeTrustFromEnv({ FLY_APP_NAME: "a", CLOUDFLARE_EXTRA_IP_RANGES: "203.0.113.0/24" });
    expect(edgeClient({ "fly-client-ip": "203.0.113.9", "cf-connecting-ip": CLIENT }, extended).ip).toBe(CLIENT);
  });

  it("believes nothing off Fly, and reports Flycast as private", () => {
    const offFly = edgeTrustFromEnv({});
    expect(edgeClient({ "fly-client-ip": CF_V4, "cf-connecting-ip": CLIENT }, offFly)).toEqual({ via: "none" });
    expect(edgeClient({}, fly)).toEqual({ via: "none" });
    expect(edgeClient({ "fly-client-ip": "fdaa:0:1::3", "cf-connecting-ip": CLIENT }, fly)).toEqual({ via: "fly-private", ip: "fdaa:0:1::3", edgePeer: "fdaa:0:1::3" });
  });
});

describe("isPublicFlyIngress", () => {
  it("is true only for requests that passed Fly's public edge", () => {
    expect(isPublicFlyIngress({ "fly-client-ip": "203.0.113.9" }, fly)).toBe(true);
    expect(isPublicFlyIngress({ "fly-client-ip": CF_V4 }, fly)).toBe(true);
    expect(isPublicFlyIngress({ "fly-forwarded-port": "443" }, fly)).toBe(true);
    expect(isPublicFlyIngress({ "fly-client-ip": "garbage" }, fly)).toBe(true);
    expect(isPublicFlyIngress({}, fly)).toBe(false); // health check, <app>.internal
    expect(isPublicFlyIngress({ "fly-client-ip": "fdaa:0:1::3" }, fly)).toBe(false); // Flycast
    expect(isPublicFlyIngress({ "fly-client-ip": "203.0.113.9" }, edgeTrustFromEnv({}))).toBe(false);
  });
});

describe("coordinator extractClientIp behind Cloudflare", () => {
  const trust = clientIpTrustFromEnv({ FLY_APP_NAME: "edgecoder-seed" });
  it("uses CF-Connecting-IP only from a Cloudflare peer", () => {
    expect(extractClientIp({ "fly-client-ip": CF_V4, "cf-connecting-ip": CLIENT }, "172.19.0.1", trust)).toBe(CLIENT);
    expect(extractClientIp({ "fly-client-ip": CF_V6, "cf-connecting-ip": "2001:db8::42" }, "172.19.0.1", trust)).toBe("2001:db8::42");
    expect(extractClientIp({ "fly-client-ip": "203.0.113.9", "cf-connecting-ip": CLIENT }, "172.19.0.1", trust)).toBe("203.0.113.9");
    expect(extractClientIp({ "fly-client-ip": "203.0.113.9" }, "172.19.0.1", trust)).toBe("203.0.113.9");
    expect(extractClientIp({ "cf-connecting-ip": CLIENT }, "172.19.0.1", trust)).toBe("172.19.0.1");
  });
  it("off Fly, CF-Connecting-IP still needs COORDINATOR_TRUST_PROXY", () => {
    expect(extractClientIp({ "fly-client-ip": CF_V4, "cf-connecting-ip": CLIENT }, "203.0.113.9", clientIpTrustFromEnv({}))).toBe("203.0.113.9");
  });
  it("two agents behind one Cloudflare address keep distinct addresses", () => {
    const a = extractClientIp({ "fly-client-ip": CF_V4, "cf-connecting-ip": "198.51.100.7" }, undefined, trust);
    const b = extractClientIp({ "fly-client-ip": CF_V4, "cf-connecting-ip": "192.0.2.44" }, undefined, trust);
    expect(a).not.toBe(b);
  });
});
