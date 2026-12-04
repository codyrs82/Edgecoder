import { afterEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { ORIGIN_LOCK_HEADER, clientIp, edgeModeFrom, flyClientIpEnabled, registerPortalSecurity, rateLimitFor } from "../../src/portal/security.js";
import { clearCookies, cookieName, encodeCookie, readCookie } from "../../src/portal/portal-utils.js";
import { registerMetrics } from "../../src/common/metrics.js";

// #10: security headers, CSRF origin check, rate limits and cookie hardening.
async function buildApp() {
  const app = Fastify({ trustProxy: false });
  await registerPortalSecurity(app, {
    publicOrigin: "https://edgecoder.io",
    trustedOrigins: ["tauri://localhost"],
  });
  app.get("/", async (_req, reply) => reply.type("text/html").send("<html></html>"));
  app.post("/auth/login", async () => ({ ok: true }));
  app.post("/wallet/send/mfa/start", async () => ({ ok: true }));
  app.post("/me/theme", async () => ({ ok: true }));
  app.post("/auth/oauth/apple/callback", async () => ({ ok: true }));
  app.post("/auth/oauth/:provider/callback", async () => ({ ok: true }));
  app.get("/wallet/send/requests", async () => ({ requests: [] }));
  await app.ready();
  return app;
}

describe("portal security headers (#10)", () => {
  it("sets CSP (report-only), HSTS, frame and nosniff headers", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/" });
    const csp = res.headers["content-security-policy-report-only"] ?? res.headers["content-security-policy"];
    expect(String(csp)).toContain("frame-ancestors 'none'");
    expect(String(csp)).toContain("script-src 'self'");
    expect(res.headers["strict-transport-security"]).toContain("max-age=31536000");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("authenticated JSON is no-store; public JSON and HTML are left alone", async () => {
    const app = await buildApp();
    const authed = await app.inject({ method: "GET", url: "/wallet/send/requests", headers: { cookie: "__Host-edgecoder_portal_session=abc" } });
    expect(authed.headers["cache-control"]).toBe("no-store");
    const bearer = await app.inject({ method: "GET", url: "/wallet/send/requests", headers: { authorization: "Bearer eck_x" } });
    expect(bearer.headers["cache-control"]).toBe("no-store");
    expect((await app.inject({ method: "GET", url: "/wallet/send/requests" })).headers["cache-control"]).toBeUndefined();
    expect((await app.inject({ method: "GET", url: "/", headers: { cookie: "edgecoder_portal_session=abc" } })).headers["cache-control"]).toBeUndefined();
  });
});

describe("portal rate limits (#10)", () => {
  it("maps auth and wallet routes to limits", () => {
    expect(rateLimitFor("/auth/login")?.max).toBe(10);
    expect(rateLimitFor("/auth/passkey/login/verify")?.max).toBe(10);
    expect(rateLimitFor("/auth/oauth/:provider/callback")?.max).toBe(10);
    expect(rateLimitFor("/wallet/send/mfa/confirm")?.max).toBe(5);
    expect(rateLimitFor("/wallet/send/mfa/start")?.max).toBe(5);
    expect(rateLimitFor("/wallet/send/requests", "GET")).toBeUndefined();
    expect(rateLimitFor("/wallet/send/mfa/start", "GET")).toBeUndefined();
    expect(rateLimitFor("/me/theme")).toBeUndefined();
  });

  it("11th /auth/login in a minute from one IP gets 429; another IP is unaffected", async () => {
    const app = await buildApp();
    const hit = (ip: string) => app.inject({ method: "POST", url: "/auth/login", remoteAddress: ip, payload: {} });
    for (let i = 0; i < 10; i++) expect((await hit("10.0.0.1")).statusCode).toBe(200);
    expect((await hit("10.0.0.1")).statusCode).toBe(429);
    expect((await hit("10.0.0.2")).statusCode).toBe(200);
  });

  it("GET /wallet/send/requests is not rate-limited", async () => {
    const app = await buildApp();
    for (let i = 0; i < 12; i++) {
      expect((await app.inject({ method: "GET", url: "/wallet/send/requests", remoteAddress: "10.0.0.4" })).statusCode).toBe(200);
    }
  });

  it("6th wallet send/MFA request gets 429", async () => {
    const app = await buildApp();
    const hit = () => app.inject({ method: "POST", url: "/wallet/send/mfa/start", remoteAddress: "10.0.0.3", payload: {} });
    for (let i = 0; i < 5; i++) expect((await hit()).statusCode).toBe(200);
    expect((await hit()).statusCode).toBe(429);
  });
});

describe("portal CSRF origin check (#10)", () => {
  it("rejects a cross-site POST", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/me/theme", headers: { origin: "https://evil.example" }, payload: {} });
    expect(res.statusCode).toBe(403);
    const sfs = await app.inject({ method: "POST", url: "/me/theme", headers: { "sec-fetch-site": "cross-site" }, payload: {} });
    expect(sfs.statusCode).toBe(403);
  });

  it("allows the portal origin, the desktop origin, same-host and server-to-server POSTs", async () => {
    const app = await buildApp();
    for (const headers of [
      { origin: "https://edgecoder.io" },
      { origin: "tauri://localhost" },
      { origin: "https://edgecoder-portal.fly.dev", host: "edgecoder-portal.fly.dev" },
      {},
    ]) {
      expect((await app.inject({ method: "POST", url: "/me/theme", headers, payload: {} })).statusCode).toBe(200);
    }
  });

  it("does NOT exempt the generic OAuth callback (login CSRF)", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/auth/oauth/google/callback", headers: { origin: "https://evil.example" }, payload: {} });
    expect(res.statusCode).toBe(403);
  });

  it("uses Fly-Client-IP only with PORTAL_TRUST_FLY_CLIENT_IP=true on Fly", () => {
    const req = { ip: "172.19.0.1", headers: { "fly-client-ip": "203.0.113.7" } };
    expect(clientIp(req, {})).toBe("172.19.0.1");
    expect(clientIp(req, { PORTAL_TRUST_FLY_CLIENT_IP: "true" })).toBe("172.19.0.1"); // not on Fly
    expect(clientIp(req, { FLY_APP_NAME: "edgecoder-portal" })).toBe("172.19.0.1"); // flag unset
    const on = { PORTAL_TRUST_FLY_CLIENT_IP: "true", FLY_APP_NAME: "edgecoder-portal" };
    expect(flyClientIpEnabled(on)).toBe(true);
    expect(clientIp(req, on)).toBe("203.0.113.7");
    expect(clientIp({ ip: "172.19.0.1", headers: { "fly-client-ip": "not-an-ip" } }, on)).toBe("172.19.0.1");
    expect(clientIp({ ip: "172.19.0.1", headers: {} }, on)).toBe("172.19.0.1");
  });

  it("ignores X-Forwarded-For for rate limits", async () => {
    const app = await buildApp();
    const hit = (xff: string) => app.inject({ method: "POST", url: "/auth/login", remoteAddress: "10.0.0.9", headers: { "x-forwarded-for": xff }, payload: {} });
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await hit(`198.51.100.${i}`)).statusCode;
    expect(last).toBe(429); // rotating XFF doesn't buy a fresh bucket
  });

  it("exempts the Apple form_post OAuth callback", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/auth/oauth/apple/callback", headers: { origin: "https://appleid.apple.com" }, payload: {} });
    expect(res.statusCode).toBe(200);
  });
});

describe("session cookie hardening (#10)", () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env.NODE_ENV = env.NODE_ENV;
    if (env.PORTAL_COOKIE_SECURE === undefined) delete process.env.PORTAL_COOKIE_SECURE;
    else process.env.PORTAL_COOKIE_SECURE = env.PORTAL_COOKIE_SECURE;
  });

  it("in production uses __Host- prefix, Secure, HttpOnly, SameSite=Lax", () => {
    process.env.NODE_ENV = "production";
    const c = encodeCookie("edgecoder_portal_session", "tok", 60);
    expect(c.startsWith("__Host-edgecoder_portal_session=tok;")).toBe(true);
    for (const attr of ["Secure", "HttpOnly", "SameSite=Lax", "Path=/"]) expect(c).toContain(attr);
    expect(c).not.toMatch(/Domain=/i);
  });

  it("PORTAL_COOKIE_SECURE=1 turns it on outside production", () => {
    process.env.NODE_ENV = "development";
    process.env.PORTAL_COOKIE_SECURE = "1";
    expect(cookieName("x")).toBe("__Host-x");
  });

  it("dev keeps the plain name; production reads only __Host- (a subdomain-set plain cookie is ignored); logout clears both", () => {
    process.env.NODE_ENV = "development";
    delete process.env.PORTAL_COOKIE_SECURE;
    expect(encodeCookie("s", "v", 1).startsWith("s=v;")).toBe(true);
    expect(readCookie({ s: "dev" }, "s")).toBe("dev");
    process.env.NODE_ENV = "production";
    expect(readCookie({ "__Host-s": "new" }, "s")).toBe("new");
    expect(readCookie({ s: "planted" }, "s")).toBeUndefined();
    expect(readCookie({ s: "planted", "__Host-s": "new" }, "s")).toBe("new");
    const cleared = clearCookies("s");
    expect(cleared).toHaveLength(2);
    expect(cleared[0]).toMatch(/^__Host-s=;/);
    expect(cleared[1]).toMatch(/^s=;/);
  });
});

describe("Cloudflare edge: client IP and origin lock", () => {
  async function edgeApp(lock?: string) {
    const app = Fastify({ trustProxy: 1 });
    await registerPortalSecurity(app, {
      publicOrigin: "https://edgecoder.io",
      trustedOrigins: [],
      edge: "cloudflare",
      originLockToken: lock,
      serviceToken: "svc-token",
    });
    app.get("/health", async () => ({ ok: true }));
    app.get("/portal", async () => "ok");
    app.post("/auth/login", async () => ({ ok: true }));
    await app.ready();
    return app;
  }

  it("parses the edge mode", () => {
    expect(edgeModeFrom(undefined)).toBe("none");
    expect(edgeModeFrom("cloudflare")).toBe("cloudflare");
    expect(edgeModeFrom("akamai")).toBe("none");
  });

  it("uses cf-connecting-ip only when the request provably came through the edge", () => {
    const base = { ip: "203.0.113.9" };
    expect(clientIp({ ...base, headers: { "cf-connecting-ip": "198.51.100.7" } }, { edge: "none" })).toBe("203.0.113.9");
    // Without a configured origin-lock token, cf-connecting-ip is spoofable, so it is NOT trusted.
    expect(clientIp({ ...base, headers: { "cf-connecting-ip": "198.51.100.7" } }, { edge: "cloudflare" })).toBe("203.0.113.9");
    // Lock token configured but the request did not carry it -> direct hit, fall back to req.ip.
    expect(clientIp({ ...base, headers: { "cf-connecting-ip": "198.51.100.7" } }, { edge: "cloudflare", originLockToken: "t" })).toBe("203.0.113.9");
    // Lock token configured and present -> provably via Cloudflare, trust cf-connecting-ip.
    expect(clientIp({ ...base, headers: { "cf-connecting-ip": "198.51.100.7", [ORIGIN_LOCK_HEADER]: "t" } }, { edge: "cloudflare", originLockToken: "t" })).toBe("198.51.100.7");
  });

  it("on Fly, a Cloudflare peer proves the edge without the lock token; any other peer does not", () => {
    const req = (peer: string) => ({ ip: "172.19.0.1", headers: { "fly-client-ip": peer, "cf-connecting-ip": "198.51.100.7" } });
    const onFly = { edge: "cloudflare" as const, FLY_APP_NAME: "edgecoder-portal" };
    expect(clientIp(req("172.64.0.10"), onFly)).toBe("198.51.100.7");
    expect(clientIp(req("2606:4700:10::1"), onFly)).toBe("198.51.100.7");
    expect(clientIp(req("203.0.113.9"), onFly)).toBe("172.19.0.1");
    // Not on Fly, or the edge is not Cloudflare: Fly-Client-IP is anyone's header.
    expect(clientIp(req("172.64.0.10"), { edge: "cloudflare" })).toBe("172.19.0.1");
    expect(clientIp(req("172.64.0.10"), { edge: "none", FLY_APP_NAME: "edgecoder-portal" })).toBe("172.19.0.1");
  });

  it("with a lock token: refuses direct requests, allows the edge header, the service token and /health", async () => {
    const app = await edgeApp("lock-123");
    expect((await app.inject({ method: "GET", url: "/portal" })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/portal", headers: { [ORIGIN_LOCK_HEADER]: "wrong" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/portal", headers: { [ORIGIN_LOCK_HEADER]: "lock-123" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/portal", headers: { "x-portal-service-token": "svc-token" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/health?x=1" })).statusCode).toBe(200);
  });

  it("the deprecated coordinator token does not pass the origin lock (only the platform service token does)", async () => {
    const app = Fastify({ trustProxy: 1 });
    await registerPortalSecurity(app, { publicOrigin: "https://edgecoder.io", trustedOrigins: [], edge: "cloudflare", originLockToken: "lock-123", serviceToken: "svc-token", coordinatorToken: "coord-token" });
    app.get("/internal/stats/counts", async () => ({ ok: true }));
    await app.ready();
    expect((await app.inject({ method: "GET", url: "/internal/stats/counts", headers: { "x-portal-service-token": "coord-token" } })).statusCode).toBe(403);
    // Through the edge it still reaches the route (whose own auth then decides).
    expect((await app.inject({ method: "GET", url: "/internal/stats/counts", headers: { "x-portal-service-token": "coord-token", [ORIGIN_LOCK_HEADER]: "lock-123" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/internal/stats/counts", headers: { "x-portal-service-token": "svc-token" } })).statusCode).toBe(200);
  });

  it("#14: /metrics is exempt from the origin lock and keeps its own guard", async () => {
    const build = async (env: NodeJS.ProcessEnv) => {
      const app = Fastify({ trustProxy: 1 });
      registerMetrics(app, "portal", { env });
      await registerPortalSecurity(app, { publicOrigin: "https://edgecoder.io", trustedOrigins: [], edge: "cloudflare", originLockToken: "lock-123" });
      app.get("/portal", async () => "ok");
      await app.ready();
      return app;
    };
    const direct = { method: "GET" as const, url: "/metrics", remoteAddress: "203.0.113.5" };
    const open = await build({});
    // Hidden, not "origin_locked": the route's own guard answers.
    expect((await open.inject(direct)).statusCode).toBe(404);
    // Through the edge it is just as hidden: the origin-lock header is not a metrics credential.
    expect((await open.inject({ ...direct, headers: { [ORIGIN_LOCK_HEADER]: "lock-123", "cf-connecting-ip": "198.51.100.7" } })).statusCode).toBe(404);
    expect((await open.inject({ ...direct, url: "/portal" })).statusCode).toBe(403);

    const tokened = await build({ METRICS_TOKEN: "m".repeat(32) });
    expect((await tokened.inject(direct)).statusCode).toBe(401);
    expect((await tokened.inject({ ...direct, headers: { authorization: "Bearer wrong" } })).statusCode).toBe(401);
    const ok = await tokened.inject({ ...direct, headers: { authorization: `Bearer ${"m".repeat(32)}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain("edgecoder_http_requests_total");
  });

  it("without a lock token nothing is refused", async () => {
    const app = await edgeApp(undefined);
    expect((await app.inject({ method: "GET", url: "/portal" })).statusCode).toBe(200);
  });

  it("rate limits key on the Cloudflare client IP, not the shared edge address", async () => {
    const app = await edgeApp("lock-123");
    const hit = (cfIp: string) =>
      app.inject({ method: "POST", url: "/auth/login", remoteAddress: "172.64.0.1", headers: { [ORIGIN_LOCK_HEADER]: "lock-123", "cf-connecting-ip": cfIp }, payload: {} });
    for (let i = 0; i < 10; i++) expect((await hit("198.51.100.1")).statusCode).toBe(200);
    expect((await hit("198.51.100.1")).statusCode).toBe(429);
    expect((await hit("198.51.100.2")).statusCode).toBe(200);
  });
});
