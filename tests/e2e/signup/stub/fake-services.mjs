// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Fake outside services for the signup e2e specs (tests/e2e/signup). One small HTTP server, no
 * dependencies, run in its own container on the test network:
 *
 * - POST /resend/emails: the Resend API. The portal's calls to https://api.resend.com are sent
 *   here by redirect-resend.mjs; each message is kept so a spec can read the verification link.
 * - The control plane routes the signup path calls: POST /credits/accounts and
 *   POST /credits/:accountId/plan-grant (idempotent on `key`, answering "granted" then
 *   "duplicate", as src/control-plane/server.ts does). Every grant request is kept.
 * - GET /oauth/microsoft/authorize: Microsoft's consent screen with the person tapping Cancel. It
 *   sends the browser straight back to redirect_uri with error=access_denied (the #828 case). It
 *   answers 400 if redirect_uri isn't the portal's callback (E2E_PORTAL_URL), as Microsoft would.
 * - POST /__e2e/consent-error {error}: the next consent screen answers this error instead (once).
 * - GET /__e2e/emails and /__e2e/grants: what was recorded, for the specs.
 *
 * Anything else answers 404 JSON, which the portal treats as the control plane having nothing.
 */
import { createServer } from "node:http";

const port = Number(process.env.PORT || 8080);
const emails = [];
const grantRequests = [];
const grantedKeys = new Set();
const portalUrl = (process.env.E2E_PORTAL_URL ?? "").replace(/\/+$/, "");
let nextConsentError = null;

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString("utf8");
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://fake");
  const path = url.pathname;
  try {
    if (req.method === "POST" && path === "/resend/emails") {
      const body = await readJson(req);
      const id = `e2e-${emails.length + 1}`;
      emails.push({ id, to: [].concat(body.to ?? []).join(","), from: body.from, subject: body.subject, html: body.html, atMs: Date.now() });
      return send(res, 200, { id });
    }
    if (req.method === "POST" && path === "/credits/accounts") {
      await readJson(req);
      return send(res, 200, { ok: true });
    }
    const grant = path.match(/^\/credits\/([^/]+)\/plan-grant$/);
    if (req.method === "POST" && grant) {
      const accountId = decodeURIComponent(grant[1]);
      const body = await readJson(req);
      const key = `admin:${accountId}:${body.key ?? `random-${grantRequests.length}`}`;
      const status = grantedKeys.has(key) ? "duplicate" : "granted";
      grantedKeys.add(key);
      grantRequests.push({ accountId, credits: body.credits, expiresInDays: body.expiresInDays, key: body.key, status, authorized: req.headers.authorization === `Bearer ${process.env.E2E_ADMIN_TOKEN}` });
      return send(res, 200, { status, key, grantedCSats: status === "granted" ? body.credits : 0 });
    }
    if (req.method === "GET" && path === "/oauth/microsoft/authorize") {
      const redirectUri = url.searchParams.get("redirect_uri");
      const state = url.searchParams.get("state") ?? "";
      if (!redirectUri) return send(res, 400, { error: "redirect_uri_missing" });
      if (portalUrl && redirectUri !== `${portalUrl}/auth/oauth/microsoft/callback`) {
        return send(res, 400, { error: "redirect_uri_mismatch", redirectUri });
      }
      const back = new URL(redirectUri);
      const error = nextConsentError;
      nextConsentError = null;
      if (error) {
        back.searchParams.set("error", error);
        back.searchParams.set("error_description", "The provider could not finish the request.");
      } else {
        back.searchParams.set("error", "access_denied");
        back.searchParams.set("error_subcode", "cancel");
        back.searchParams.set("error_description", "AADSTS65004: User declined to consent to access the app.");
      }
      back.searchParams.set("state", state);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (req.method === "POST" && path === "/__e2e/consent-error") {
      const body = await readJson(req);
      nextConsentError = typeof body.error === "string" && body.error ? body.error : null;
      return send(res, 200, { ok: true, nextConsentError });
    }
    if (req.method === "GET" && path === "/__e2e/emails") return send(res, 200, { emails });
    if (req.method === "GET" && path === "/__e2e/grants") return send(res, 200, { grants: grantRequests });
    if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true });
    return send(res, 404, { error: "not_found" });
  } catch (err) {
    return send(res, 500, { error: String(err?.message ?? err) });
  }
});

server.listen(port, "0.0.0.0", () => console.log(`[fake-services] listening on ${port}`));
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.close(() => process.exit(0)));
