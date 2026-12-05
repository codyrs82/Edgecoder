// #10: portal security headers (helmet), CSRF origin checks and per-route rate limits.
// Kept separate from server.ts so it can be tested with a small Fastify app.
import { matchesTokenSet, tokenSet } from "../common/token-rotation.js";
import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ServerResponse } from "node:http";
import { X_PIXEL_CONNECT_ORIGINS, X_PIXEL_SCRIPT_ORIGINS } from "./assets.js";
import { chartLibStyleHashes } from "./chart-lib.js";
import { applyCspNonce, newCspNonce } from "./csp-nonce.js";
import { edgeClient, edgeTrustFromEnv, type EdgeTrust } from "../common/client-ip.js";
import { createPgRateLimitStore, type PgRateLimitStoreOptions, type RateLimitPool } from "./rate-limit-store.js";

/**
 * Edge in front of the portal. With "cloudflare" the client IP for rate limiting is taken from
 * `cf-connecting-ip` (Fly's proxy would otherwise report Cloudflare's edge IP for everyone).
 * That header is only trusted when the request provably came through Cloudflare: it carries the
 * configured origin-lock token, or (on Fly) the peer Fly's proxy reports in Fly-Client-IP is inside
 * Cloudflare's published ranges (src/common/client-ip.ts, shared with the coordinator).
 */
export type EdgeMode = "none" | "cloudflare";
export function edgeModeFrom(raw: string | undefined): EdgeMode {
  return raw === "cloudflare" ? "cloudflare" : "none";
}

/**
 * Origin lock: a Cloudflare Transform Rule sets this header to PORTAL_ORIGIN_LOCK_TOKEN on every
 * request it forwards. When the token is configured the portal refuses requests without it, so the
 * Fly hostname cannot be used to go around the WAF and rate limits. Exempt: /health (Fly's checks
 * reach the machine directly), /metrics (#14: scrapers also reach the machine directly, and the
 * route has its own loopback-or-METRICS_TOKEN guard) and callers that present the portal service
 * token (coordinators).
 */
export const ORIGIN_LOCK_HEADER = "x-edgecoder-origin";
const ORIGIN_LOCK_EXEMPT_PATHS = new Set(["/health", "/metrics"]);

function headerEquals(value: unknown, expected: string): boolean {
  if (typeof value !== "string" || !expected) return false;
  const a = Buffer.from(value);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** True when the request carries the origin-lock header (so it was forwarded by the edge). */
export function cameThroughEdge(req: Pick<FastifyRequest, "headers">, originLockToken: string | undefined): boolean {
  return Boolean(originLockToken) && headerEquals(req.headers[ORIGIN_LOCK_HEADER], originLockToken as string);
}

const edgeTrustCache = new Map<string, EdgeTrust>();
function portalEdgeTrust(env: NodeJS.ProcessEnv): EdgeTrust {
  const key = `${env.FLY_APP_NAME ?? ""}\n${env.CLOUDFLARE_EXTRA_IP_RANGES ?? ""}`;
  let t = edgeTrustCache.get(key);
  if (!t) {
    if (edgeTrustCache.size > 16) edgeTrustCache.clear();
    t = edgeTrustFromEnv(env);
    edgeTrustCache.set(key, t);
  }
  return t;
}

/** The address rate limits key on: cf-connecting-ip behind a locked Cloudflare edge, else req.ip. */
export function clientIp(
  req: Pick<FastifyRequest, "headers" | "ip">,
  opts: { edge?: EdgeMode; originLockToken?: string } & NodeJS.ProcessEnv = {}
): string {
  // Cloudflare: trust cf-connecting-ip only when the request provably came through Cloudflare (the
  // origin-lock token, or a Cloudflare peer address reported by Fly). Otherwise the header is
  // attacker-spoofable on the Fly origin, so fall back to req.ip rather than let it forge the
  // rate-limit key (audit auth#4).
  if (opts.edge === "cloudflare") {
    const cf = req.headers["cf-connecting-ip"];
    if (opts.originLockToken && typeof cf === "string" && cf && cameThroughEdge(req, opts.originLockToken)) return cf;
    // Second proof, independent of the token: Fly reports a Cloudflare address as the peer.
    const client = edgeClient(req.headers as Record<string, unknown>, portalEdgeTrust(opts));
    if (client.via === "cloudflare") return client.ip;
  }
  // Fly: trust fly-client-ip only when PORTAL_TRUST_FLY_CLIENT_IP=true and running on Fly.
  if (flyClientIpEnabled(opts)) {
    const raw = req.headers[FLY_CLIENT_IP_HEADER];
    const v = (Array.isArray(raw) ? raw[0] : raw) as unknown;
    if (typeof v === "string" && isIP(v.trim())) return v.trim();
  }
  return req.ip;
}

/** Login/signup/verification/passkey/OAuth: 10 requests per minute per client IP. */
export const AUTH_RATE_LIMIT = { max: 10, timeWindow: "1 minute" } as const;
/** Forgot/reset password: 5 requests per 15 minutes per client IP (the forgot route also caps links per email). */
export const PASSWORD_RESET_RATE_LIMIT = { max: 5, timeWindow: "15 minutes" } as const;
/** Wallet send + MFA, payout destination change and withdraw: 5 requests per minute per client IP. */
export const WALLET_RATE_LIMIT = { max: 5, timeWindow: "1 minute" } as const;

const AUTH_ROUTES: RegExp[] = [
  /^\/auth\/signup$/,
  /^\/auth\/login$/,
  /^\/auth\/resend-verification$/,
  /^\/auth\/verify-email$/,
  /^\/auth\/passkey\//,
  /^\/auth\/oauth\/[^/]+\/(start|callback|connect)$/,
  // Confirming an emailed link that connects a sign-in provider (oauth-pending-link.ts).
  /^\/auth\/oauth-link\/confirm$/,
  // Emailed account-security links: confirm or cancel a payout destination, lock the account (routes/account-security.ts).
  /^\/auth\/account-security\/(confirm-destination|cancel-destination|lock)$/,
  /^\/auth\/account-deletion\/cancel$/,
  // Logout needs no credential and runs a delete per token sent; limit it like sign-in.
  /^\/auth\/logout$/,
  /^\/auth\/oauth\/mobile\/complete$/,
  // AI agent signup by public key (routes/agents.ts): unauthenticated, creates accounts.
  /^\/agents\/(challenge|signup)$/,
];
// Only the send-code start and confirm steps (POST). GET /wallet/send/requests (the wallet
// page's list) must not share this bucket.
const PASSWORD_RESET_ROUTES: RegExp[] = [/^\/auth\/password\/(forgot|reset)$/];
// Withdraw (the code request and the confirm) shares the wallet bucket.
const WALLET_ROUTES: RegExp[] = [
  /^\/wallet\/send\/mfa\/(start|confirm)$/,
  /^\/wallet\/payouts\/withdraw$/,
  /^\/wallet\/payout-destination\/callback\/confirm$/,
  /^\/wallet\/payout-destination\/cancel$/,
  // Account deletion re-auth (routes/account-deletion.ts): password, emailed code, passkey.
  /^\/portal\/api\/account\/deletion(\/email-code|\/passkey-options)?$/,
  // Second-factor codes (routes/account-security.ts; each account also pauses after 5 wrong codes).
  /^\/portal\/api\/security\/2fa\/(verify|totp\/setup|totp\/enable|totp\/disable|recovery-codes|passkey\/options|passkey\/verify)$/
];
/**
 * Chat messages and new conversations (each chat turn is stored and sent to a coordinator):
 * 20 per minute per signed-in user (keyed on the user when known, else the client IP).
 */
export const CHAT_RATE_LIMIT = { max: 20, timeWindow: "1 minute" } as const;
const CHAT_ROUTES: RegExp[] = [/^\/portal\/api\/chat$/, /^\/portal\/api\/conversations$/];
/** Lightning top-ups by API key (each one asks the coordinator's node for an invoice). */
export const TOPUP_RATE_LIMIT = { max: 10, timeWindow: "1 minute" } as const;
// Each top-up creates a Lightning invoice on the coordinator's node: the API and the signed-in wallet page share the limit.
// A Bitcoin deposit address may ask the node for a new address: same limit.
const TOPUP_ROUTES: RegExp[] = [/^\/v1\/account\/topup$/, /^\/portal\/api\/wallet\/topup$/, /^\/portal\/api\/wallet\/onchain\/address$/];

/** The public "Request to host" form (host-requests.ts; it also caps requests per email and IP per day). */
export const HOST_REQUEST_RATE_LIMIT = { max: 5, timeWindow: "10 minutes" } as const;
const HOST_REQUEST_ROUTES: RegExp[] = [/^\/host\/request$/];
/** Proof of reserves (page and JSON): public and cached, limited so it can't be used to load the coordinator. */
export const RESERVES_RATE_LIMIT = { max: 30, timeWindow: "1 minute" } as const;
const RESERVES_ROUTES: RegExp[] = [/^\/reserves$/, /^\/reserves\.json$/];

/**
 * The only legitimate cross-site POST: Apple's OAuth uses response_mode=form_post, so
 * appleid.apple.com POSTs the callback (currently disabled; kept for when Apple returns).
 * Google, Microsoft and GitHub return by GET redirect, so the generic
 * /auth/oauth/:provider/callback is NOT exempt (that would allow login CSRF).
 */
export const CSRF_EXEMPT_ROUTES = new Set(["/auth/oauth/apple/callback"]);

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function rateLimitFor(url: string, method: string | string[] = "POST"): { max: number; timeWindow: string } | undefined {
  const methods = (Array.isArray(method) ? method : [method]).map((m) => m.toUpperCase());
  if (methods.includes("POST") && WALLET_ROUTES.some((r) => r.test(url))) return WALLET_RATE_LIMIT;
  if (methods.includes("PUT") && url === "/wallet/payout-destination") return WALLET_RATE_LIMIT;
  if (methods.includes("POST") && TOPUP_ROUTES.some((r) => r.test(url))) return TOPUP_RATE_LIMIT;
  if (methods.includes("POST") && PASSWORD_RESET_ROUTES.some((r) => r.test(url))) return PASSWORD_RESET_RATE_LIMIT;
  if (methods.includes("POST") && CHAT_ROUTES.some((r) => r.test(url))) return CHAT_RATE_LIMIT;
  if (methods.includes("POST") && HOST_REQUEST_ROUTES.some((r) => r.test(url))) return HOST_REQUEST_RATE_LIMIT;
  if (methods.includes("GET") && RESERVES_ROUTES.some((r) => r.test(url))) return RESERVES_RATE_LIMIT;
  if (AUTH_ROUTES.some((r) => r.test(url))) return AUTH_RATE_LIMIT;
  return undefined;
}

/*
 * #13 / #125 review: client IP for rate limits.
 * Fastify >= 5.12 ignores a numeric `trustProxy` (hop counts can't validate the immediate peer),
 * and Fly doesn't publish a stable proxy CIDR to trust, so the portal no longer trusts
 * X-Forwarded-For at all (`trustProxy: false`). On Fly, the edge proxy sets `Fly-Client-IP` to
 * the client address as it saw it (https://fly.io/docs/networking/request-headers/). That header
 * is used only when PORTAL_TRUST_FLY_CLIENT_IP=true *and* the Fly runtime's FLY_APP_NAME is set,
 * because off Fly any client could send it. Keep it unset until #31 rolls the portal on Fly.
 */
export const FLY_CLIENT_IP_HEADER = "fly-client-ip";

export function flyClientIpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PORTAL_TRUST_FLY_CLIENT_IP === "true" && Boolean((env.FLY_APP_NAME ?? "").trim());
}

export function parseOriginList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Same-origin form posts when the portal is reached on a host other than PORTAL_PUBLIC_URL. */
function sameHost(origin: string, host: string | undefined): boolean {
  if (!host) return false;
  try {
    return new URL(origin).host === host.toLowerCase();
  } catch {
    return false;
  }
}

export interface PortalSecurityOptions {
  /** Origin of PORTAL_PUBLIC_URL, e.g. https://edgecoder.io */
  publicOrigin: string;
  /** Extra origins allowed to make state-changing requests (the desktop CORS origins). */
  trustedOrigins: string[];
  /** Extra connect-src origins (PORTAL_CONNECT_ORIGINS). */
  connectOrigins?: string[];
  /**
   * Enforce the CSP (the default). false sends it as Content-Security-Policy-Report-Only, an
   * escape hatch (PORTAL_CSP_ENFORCE=0) for diagnosing a page the policy breaks.
   */
  enforceCsp?: boolean;
  /** PORTAL_EDGE: which proxy sits in front of Fly (affects client-IP resolution). */
  edge?: EdgeMode;
  /** PORTAL_ORIGIN_LOCK_TOKEN: when set, requests must carry it in x-edgecoder-origin. */
  originLockToken?: string;
  /** PORTAL_SERVICE_TOKEN: callers presenting it bypass the origin lock (coordinators). */
  serviceToken?: string;
  /** PORTAL_SERVICE_TOKEN_PREVIOUS during a rotation, accepted until previousUntil (TOKEN_PREVIOUS_UNTIL). */
  serviceTokenPrevious?: string;
  previousUntil?: string;
  /** Deprecated, unused: PORTAL_COORDINATOR_TOKEN no longer passes the origin lock. */
  coordinatorToken?: string;
  /**
   * Postgres pool (PORTAL_DATABASE_URL) for the shared rate-limit store, so every portal machine
   * counts against the same limits. Without it (dev, tests) the plugin's in-memory store is used.
   */
  rateLimitPool?: RateLimitPool;
  /** Tuning for the shared store (timeouts, cleanup); mainly for tests. */
  rateLimitStoreOptions?: Omit<PgRateLimitStoreOptions, "log">;
  /** Environment for PORTAL_TRUST_FLY_CLIENT_IP / FLY_APP_NAME (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** The signed-in user's id for a request, if any: per-user rate limits (CHAT_RATE_LIMIT) key on it. */
  rateLimitUserId?: (req: FastifyRequest) => Promise<string | null | undefined>;
}

export type RateLimitKeySource = "cf-connecting-ip (origin lock on)" | "fly-client-ip" | "socket address";

/** Which address clientIp() keys rate limits on for requests that pass the origin lock. */
export function rateLimitKeySource(opts: { edge?: EdgeMode; originLockToken?: string; env?: NodeJS.ProcessEnv }): RateLimitKeySource {
  if (opts.edge === "cloudflare" && opts.originLockToken) return "cf-connecting-ip (origin lock on)";
  if (flyClientIpEnabled(opts.env ?? process.env)) return "fly-client-ip";
  return "socket address";
}

type NonceResponse = ServerResponse & { cspNonce?: string };

/**
 * Register helmet, the CSRF origin check and rate limits on `app`.
 * Must be awaited **before** any route is declared, so the onRoute hook can attach the
 * per-route rate-limit config.
 */
export async function registerPortalSecurity(app: FastifyInstance, opts: PortalSecurityOptions): Promise<void> {
  const ipKey = (req: FastifyRequest) => clientIp(req, { ...(opts.env ?? process.env), edge: opts.edge, originLockToken: opts.originLockToken });
  // Per-user limits key on the signed-in user, so users behind one address do not share a bucket
  // and one user cannot multiply the limit by holding several sessions.
  const userKey = async (req: FastifyRequest) => {
    const userId = opts.rateLimitUserId ? await opts.rateLimitUserId(req).catch(() => null) : null;
    return userId ? `user:${userId}` : ipKey(req);
  };
  // Runs before @fastify/rate-limit's own onRoute hook (registered next), so the config is seen.
  app.addHook("onRoute", (route) => {
    const limit = rateLimitFor(route.url ?? route.path ?? "", route.method);
    if (limit && !(route.config as { rateLimit?: unknown } | undefined)?.rateLimit) {
      const rateLimit = limit === CHAT_RATE_LIMIT ? { ...limit, keyGenerator: userKey } : limit;
      route.config = { ...(route.config ?? {}), rateLimit } as typeof route.config;
    }
  });
  if (opts.edge === "cloudflare" && !opts.originLockToken) {
    app.log.warn("PORTAL_EDGE=cloudflare without PORTAL_ORIGIN_LOCK_TOKEN: the Fly hostname bypasses the edge (cf-connecting-ip is read only from Cloudflare addresses); set the lock token (scripts/cloudflare-bootstrap.sh)");
  }
  if (opts.originLockToken) {
    const lock = opts.originLockToken;
    // Rotation: the previous service token (only inside its window) also passes the lock.
    const prev = tokenSet("", opts.serviceTokenPrevious, opts.previousUntil);
    const previousServiceTokens = prev.previous ? { current: "", previous: prev.previous, previousUntilMs: prev.previousUntilMs } : null;
    app.addHook("onRequest", async (req, reply) => {
      const path = (req.raw.url ?? "").split("?")[0];
      if (ORIGIN_LOCK_EXEMPT_PATHS.has(path)) return;
      if (cameThroughEdge(req, lock)) return;
      if (opts.serviceToken && headerEquals(req.headers["x-portal-service-token"], opts.serviceToken)) return;
      if (previousServiceTokens && matchesTokenSet(req.headers["x-portal-service-token"], previousServiceTokens)) return;
      // The deprecated PORTAL_COORDINATOR_TOKEN does not pass: outside coordinators call the public
      // domain (through the edge); only the platform's own service token may reach the origin directly.
      return reply.code(403).send({ error: "origin_locked", detail: "This portal is only reachable through its public domain." });
    });
  }
  const env = opts.env ?? process.env;
  const sharedStore = opts.rateLimitPool
    ? createPgRateLimitStore(opts.rateLimitPool, { ...opts.rateLimitStoreOptions, log: app.log })
    : undefined;
  if (sharedStore) app.addHook("onClose", async () => sharedStore.stop());
  const keySource = rateLimitKeySource({ edge: opts.edge, originLockToken: opts.originLockToken, env });
  const storeName = sharedStore ? "postgres" : "memory";
  app.log.info({ rateLimitKeySource: keySource, rateLimitStore: storeName }, `rate-limit key: ${keySource}; store: ${storeName}`);
  await app.register(rateLimit, {
    global: false,
    ...(sharedStore ? { store: sharedStore.Store } : {}),
    // env is passed so PORTAL_TRUST_FLY_CLIENT_IP takes effect (it was previously dropped here).
    keyGenerator: (req: FastifyRequest) => clientIp(req, { ...env, edge: opts.edge, originLockToken: opts.originLockToken }),
    errorResponseBuilder: (_req, ctx) => ({ statusCode: 429, error: "rate_limited", retryAfter: ctx.after }),
  });

  // Per-request nonce for the pages' inline <script> blocks (csp-nonce.ts). Set before helmet's
  // own onRequest hook builds the header, and written into HTML bodies on send.
  app.addHook("onRequest", async (_req, reply) => {
    (reply.raw as NonceResponse).cspNonce = newCspNonce();
  });
  // Authenticated JSON (a session cookie or an Authorization header) is never stored by a browser
  // or a shared cache unless the route chose its own Cache-Control (Low hardening).
  app.addHook("onSend", async (req, reply, payload) => {
    if (reply.hasHeader("cache-control")) return payload;
    if (!String(reply.getHeader("content-type") ?? "").includes("application/json")) return payload;
    if (req.headers.authorization || String(req.headers.cookie ?? "").includes("session")) reply.header("cache-control", "no-store");
    return payload;
  });
  app.addHook("onSend", async (_req, reply, payload) => {
    if (typeof payload !== "string") return payload;
    const type = String(reply.getHeader("content-type") ?? "");
    if (!type.includes("text/html")) return payload;
    const nonce = (reply.raw as NonceResponse).cspNonce;
    return nonce ? applyCspNonce(payload, nonce) : payload;
  });
  const enforce = opts.enforceCsp !== false;
  let httpsOrigin = false;
  try {
    httpsOrigin = new URL(opts.publicOrigin).protocol === "https:";
  } catch {
    httpsOrigin = false;
  }
  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: true,
      reportOnly: !enforce,
      directives: {
        "default-src": ["'self'"],
        // Inline scripts run only with this request's nonce; inline event handlers
        // (script-src-attr 'none', a helmet default) and injected <script> tags do not.
        "script-src": ["'self'", (_req, res) => `'nonce-${(res as NonceResponse).cspNonce ?? ""}'`, ...X_PIXEL_SCRIPT_ORIGINS],
        // #27: no 'unsafe-inline'. <style> blocks carry the same nonce, pages have no style
        // attributes, and the one stylesheet the chart library injects is allowed by hash.
        "style-src": ["'self'", (_req, res) => `'nonce-${(res as NonceResponse).cspNonce ?? ""}'`, ...chartLibStyleHashes()],
        "img-src": ["'self'", "data:", "https:"],
        "connect-src": ["'self'", ...X_PIXEL_CONNECT_ORIGINS, ...(opts.connectOrigins ?? [])],
        "frame-ancestors": ["'none'"],
        // Only for an https deployment: on a plain-http dev portal it would break same-origin fetches.
        "upgrade-insecure-requests": enforce && httpsOrigin ? [] : null,
      },
    },
    hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
    frameguard: { action: "deny" },
    crossOriginEmbedderPolicy: false,
    // OAuth providers (Google, Microsoft) may use popups; same-origin would break them.
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    // The desktop app (tauri:// origin) loads portal API responses cross-origin.
    crossOriginResourcePolicy: false,
  });

  const trusted = new Set([opts.publicOrigin, ...opts.trustedOrigins].map((o) => o.toLowerCase()));
  app.addHook("onRequest", async (req, reply) => {
    if (!STATE_CHANGING.has(req.method)) return;
    if (CSRF_EXEMPT_ROUTES.has(req.routeOptions.url ?? "")) return;
    const origin = typeof req.headers.origin === "string" ? req.headers.origin.toLowerCase() : "";
    if (origin) {
      if (trusted.has(origin) || sameHost(origin, req.headers.host)) return;
      return reply.code(403).send({ error: "cross_site_request_forbidden" });
    }
    // No Origin: server-to-server callers (agents, coordinators, webhooks) send neither header.
    if (req.headers["sec-fetch-site"] === "cross-site") {
      return reply.code(403).send({ error: "cross_site_request_forbidden" });
    }
  });
}
