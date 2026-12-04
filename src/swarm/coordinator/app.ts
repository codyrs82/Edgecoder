// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The coordinator's Fastify instance and the plugins every request passes through.
 * Evaluated first: every other coordinator module imports this one, directly or indirectly.
 */
import { DESKTOP_APP_ORIGINS } from "../../common/desktop-origins.js";
import Fastify from "fastify";
import { exposeRequestId, serviceLoggerOptions } from "../../common/http-logging.js";
import { registerMetrics } from "../../common/metrics.js";
import { registerErrorTracking } from "../../common/error-tracking.js";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import { installRawBodyCapture } from "../../security/request-signing.js";
import { isAgentRateLimitedError } from "../../security/agent-rate-limiter.js";
import { edgeTrustFromEnv } from "../../common/client-ip.js";
import { hostOfUrl, parseOriginLockTokens, registerOriginLock } from "../../common/origin-lock.js";
import { API_SECURITY_HEADERS, sendSafeError } from "../../common/production-errors.js";

export const app = Fastify({ ...serviceLoggerOptions("coordinator") });
exposeRequestId(app);

// Origin lock (docs/security/cloudflare.md): with COORDINATOR_ORIGIN_LOCK_TOKEN set, a request from
// the internet must carry the secret Cloudflare adds, so <app>.fly.dev cannot go around the edge.
// First hook on the app, before metrics, CORS and every route. Health checks and private-network
// calls do not pass Fly's public edge and are not checked. Read from the environment here because
// this module loads before the validated config (declared in coordinator-config.ts).
const envOn = (v: string | undefined) => ["true", "1", "on"].includes((v ?? "").trim().toLowerCase());
registerOriginLock(
  app,
  {
    tokens: parseOriginLockTokens(process.env.COORDINATOR_ORIGIN_LOCK_TOKEN),
    requireCloudflarePeer: envOn(process.env.COORDINATOR_ORIGIN_LOCK_REQUIRE_CF_PEER),
    reportOnly: envOn(process.env.COORDINATOR_ORIGIN_LOCK_REPORT_ONLY),
    trust: edgeTrustFromEnv(process.env),
    // Its public name: a stale connection to it gets 421 and reconnects through the edge.
    publicHosts: [hostOfUrl(process.env.COORDINATOR_PUBLIC_URL)].filter(Boolean),
    // Unauthenticated and already public; .github/workflows/deploy-fly.yml smokes it on <app>.fly.dev.
    exemptPaths: new Set(["/health/runtime"])
  },
  "coordinator"
);

// The coordinator gauges are attached in coordinator.ts, once the modules they read are loaded.
export const metrics = registerMetrics(app, "coordinator");
await registerErrorTracking(app, "coordinator");
// #118 review: keep the exact request bytes so signed bodies (forwarded /result, agent requests)
// are verified against what was sent, not a re-serialization.
installRawBodyCapture(app);
await app.register(cors, {
  origin: [...DESKTOP_APP_ORIGINS],
  credentials: true,
});
await app.register(websocket);

// A signed agent request over its per-identity limit (thrown from verifyAgentRequest) is answered
// 429 with Retry-After and a stable error code. Every other error: the shared answer
// (src/common/production-errors.ts: ZodError 400, 5xx masked with a request id in production).
app.setErrorHandler((error, req, reply) => {
  if (isAgentRateLimitedError(error)) {
    return reply.code(429).headers(error.headers).send({ error: "agent_rate_limited", retryAfterMs: error.retryAfterMs });
  }
  if (!(error instanceof Error)) throw error;
  return sendSafeError(error, req, reply);
});
// HSTS and nosniff on every answer (Low hardening).
app.addHook("onSend", async (_req, reply, payload) => {
  reply.headers(API_SECURITY_HEADERS);
  return payload;
});

/** The coordinator's Fastify instance type. Route modules take it as `registerXRoutes(app)`. */
export type CoordinatorApp = typeof app;
