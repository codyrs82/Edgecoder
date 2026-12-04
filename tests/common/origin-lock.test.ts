import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { edgeTrustFromEnv } from "../../src/common/client-ip.js";
import { ORIGIN_LOCK_HEADER, hostOfUrl, lockedStatus, originLockDecision, parseOriginLockTokens, registerOriginLock, type OriginLockPolicy } from "../../src/common/origin-lock.js";

const trust = edgeTrustFromEnv({ FLY_APP_NAME: "edgecoder-seed" });
const CF = "172.64.0.10";
const policy = (over: Partial<OriginLockPolicy> = {}): OriginLockPolicy => ({ tokens: ["s3cret"], requireCloudflarePeer: false, trust, ...over });

describe("originLockDecision", () => {
  it("is off without a token", () => {
    expect(originLockDecision({ "fly-client-ip": "203.0.113.9" }, policy({ tokens: [] }))).toEqual({ ok: true, via: "off" });
    expect(parseOriginLockTokens(undefined)).toEqual([]);
    expect(parseOriginLockTokens(" new , old ,")).toEqual(["new", "old"]);
  });

  it("refuses an internet request without the secret", () => {
    expect(originLockDecision({ "fly-client-ip": "203.0.113.9" }, policy())).toEqual({ ok: false, reason: "no_edge_token" });
    expect(originLockDecision({ "fly-client-ip": "203.0.113.9", [ORIGIN_LOCK_HEADER]: "wrong!" }, policy())).toEqual({ ok: false, reason: "no_edge_token" });
    expect(originLockDecision({ "fly-client-ip": CF, "cf-connecting-ip": "198.51.100.7" }, policy())).toEqual({ ok: false, reason: "no_edge_token" });
    expect(originLockDecision({ "fly-forwarded-port": "443" }, policy())).toEqual({ ok: false, reason: "no_edge_token" });
  });

  it("accepts the secret from Cloudflare, and the previous secret during a rotation", () => {
    expect(originLockDecision({ "fly-client-ip": CF, [ORIGIN_LOCK_HEADER]: "s3cret" }, policy())).toEqual({ ok: true, via: "edge" });
    expect(originLockDecision({ "fly-client-ip": CF, [ORIGIN_LOCK_HEADER]: "old" }, policy({ tokens: ["s3cret", "old"] }))).toEqual({ ok: true, via: "edge" });
  });

  it("lets health checks and private-network calls through", () => {
    expect(originLockDecision({}, policy())).toEqual({ ok: true, via: "internal" });
    expect(originLockDecision({ "fly-client-ip": "fdaa:0:1::3" }, policy())).toEqual({ ok: true, via: "internal" });
    expect(originLockDecision({ "fly-client-ip": "203.0.113.9" }, policy({ exemptPaths: new Set(["/health/runtime"]) }), "/health/runtime?x=1")).toEqual({ ok: true, via: "exempt" });
    expect(originLockDecision({ "fly-client-ip": "203.0.113.9" }, policy({ exemptPaths: new Set(["/health/runtime"]) }), "/health/runtime/x").ok).toBe(false);
  });

  it("flags the secret arriving from outside Cloudflare, and refuses it in strict mode", () => {
    const leaked = { "fly-client-ip": "203.0.113.9", [ORIGIN_LOCK_HEADER]: "s3cret" };
    expect(originLockDecision(leaked, policy())).toEqual({ ok: true, via: "edge", unexpectedPeer: "203.0.113.9" });
    expect(originLockDecision(leaked, policy({ requireCloudflarePeer: true }))).toEqual({ ok: false, reason: "not_cloudflare_peer" });
    expect(originLockDecision({ "fly-client-ip": CF, [ORIGIN_LOCK_HEADER]: "s3cret" }, policy({ requireCloudflarePeer: true }))).toEqual({ ok: true, via: "edge" });
  });

  it("does nothing off Fly", () => {
    expect(originLockDecision({ "fly-client-ip": "203.0.113.9" }, policy({ trust: edgeTrustFromEnv({}) }))).toEqual({ ok: true, via: "off" });
  });
});

describe("registerOriginLock", () => {
  const apps: Array<{ close(): Promise<unknown> }> = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  async function build(p: OriginLockPolicy) {
    const app = Fastify();
    apps.push(app);
    registerOriginLock(app, p, "test");
    app.get("/status", async () => ({ ok: true }));
    app.get("/health/runtime", async () => ({ ok: true }));
    await app.ready();
    return app;
  }
  const exempt = new Set(["/health/runtime"]);

  it("403s a direct internet request, serves the edge, internal callers and the health check", async () => {
    const app = await build(policy({ exemptPaths: exempt }));
    const direct = await app.inject({ method: "GET", url: "/status", headers: { "fly-client-ip": "203.0.113.9" } });
    expect(direct.statusCode).toBe(403);
    expect(direct.json()).toMatchObject({ error: "origin_locked" });
    expect((await app.inject({ method: "GET", url: "/status", headers: { "fly-client-ip": CF, [ORIGIN_LOCK_HEADER]: "s3cret" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/status" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/health/runtime", headers: { "fly-client-ip": "203.0.113.9" } })).statusCode).toBe(200);
  });

  it("421s a stale connection to a public name (retry on a new connection), 403s the origin name", async () => {
    const app = await build(policy({ exemptPaths: exempt, publicHosts: ["coordinator-eu.edgecoder.io"] }));
    // A client that connected to coordinator-eu.edgecoder.io before it moved behind Cloudflare.
    const stale = await app.inject({ method: "GET", url: "/status", headers: { host: "coordinator-eu.edgecoder.io", "fly-client-ip": "203.0.113.9" } });
    expect(stale.statusCode).toBe(421);
    expect(stale.headers.connection).toBe("close");
    expect(stale.json()).toMatchObject({ error: "origin_locked" });
    const direct = await app.inject({ method: "GET", url: "/status", headers: { host: "edgecoder-seed-eu.fly.dev", "fly-client-ip": "203.0.113.9" } });
    expect(direct.statusCode).toBe(403);
    // The same public name through the edge is served.
    expect((await app.inject({ method: "GET", url: "/status", headers: { host: "coordinator-eu.edgecoder.io", "fly-client-ip": CF, [ORIGIN_LOCK_HEADER]: "s3cret" } })).statusCode).toBe(200);
  });

  it("lockedStatus: 421 only for the service's own public hostnames, 403 otherwise", () => {
    const pub = ["coordinator.edgecoder.io"];
    for (const h of [undefined, "", "localhost", "edgecoder-seed.fly.dev", "edgecoder-seed.internal", "66.241.125.156", "[2a09:8280:1::1dd:8e47:0]", "other.example.com"]) expect(lockedStatus(h, pub), String(h)).toBe(403);
    for (const h of ["coordinator.edgecoder.io", "coordinator.edgecoder.io:443", "Coordinator.EdgeCoder.io"]) expect(lockedStatus(h, pub), h).toBe(421);
    expect(lockedStatus("coordinator.edgecoder.io")).toBe(403);
    expect(hostOfUrl("https://Coordinator-EU.edgecoder.io/")).toBe("coordinator-eu.edgecoder.io");
    expect(hostOfUrl("not a url")).toBe("");
  });

  it("report-only serves what it would refuse", async () => {
    const app = await build(policy({ reportOnly: true }));
    expect((await app.inject({ method: "GET", url: "/status", headers: { "fly-client-ip": "203.0.113.9" } })).statusCode).toBe(200);
  });

  it("is off when no token is set", async () => {
    const app = await build(policy({ tokens: [] }));
    expect((await app.inject({ method: "GET", url: "/status", headers: { "fly-client-ip": "203.0.113.9" } })).statusCode).toBe(200);
  });
});
