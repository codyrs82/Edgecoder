// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyInstance } from "fastify";
import { cliBearer, type CliLogin } from "../cli-login.js";
import { portalCardPageHtml } from "../pages/layout.js";

/**
 * `edgecoder login` (src/portal/cli-login.ts has the flow):
 *
 *   POST /portal/api/cli/login           -> { deviceCode, userCode, verificationPath: "/portal/cli", expiresIn, interval }
 *   POST /portal/api/cli/login/token     { deviceCode } -> 200 { token, accountId, email } | 400 { error: authorization_pending | access_denied | expired_token }
 *   GET  /portal/cli                     the page where the signed-in user types the code and approves
 *   POST /portal/api/cli/approve         { userCode, deny? } (the browser session)
 *   POST /portal/api/cli/logout          (Bearer the CLI token) revokes it
 */
export function registerCliLoginRoutes(
  app: FastifyInstance,
  deps: {
    getCurrentUser: (req: { headers: Record<string, unknown> }) => Promise<{ userId: string; email?: string } | null | undefined>;
    getUserById: (userId: string) => Promise<{ userId: string; email: string } | null | undefined>;
    cliLogin: () => CliLogin | null;
  },
): void {
  app.post("/portal/api/cli/login", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (_req, reply) => {
    reply.header("cache-control", "no-store");
    const login = deps.cliLogin();
    if (!login) return reply.code(503).send({ error: "portal_database_not_configured" });
    const r = await login.start();
    if (!r) return reply.code(503).send({ error: "busy", message: "Try again in a minute." });
    return reply.send({ ...r, verificationPath: "/portal/cli" });
  });

  app.post("/portal/api/cli/login/token", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const login = deps.cliLogin();
    if (!login) return reply.code(503).send({ error: "portal_database_not_configured" });
    const r = await login.token((req.body as { deviceCode?: unknown } | null)?.deviceCode);
    if (r.status === "ok") {
      const user = await deps.getUserById(r.userId);
      if (!user) {
        await login.revoke(r.token);
        return reply.code(400).send({ error: "access_denied" });
      }
      return reply.send({ token: r.token, accountId: `acct-${r.userId}`, email: user.email });
    }
    if (r.status === "busy") return reply.code(503).send({ error: "busy" });
    return reply.code(400).send({ error: r.status === "pending" ? "authorization_pending" : r.status === "denied" ? "access_denied" : "expired_token" });
  });

  app.post("/portal/api/cli/approve", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const user = await deps.getCurrentUser(req as never);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const login = deps.cliLogin();
    if (!login) return reply.code(503).send({ error: "portal_database_not_configured" });
    const body = (req.body ?? {}) as { userCode?: unknown; deny?: unknown };
    const r = await login.approve(user.userId, body.userCode, body.deny === true);
    if (r === "busy") return reply.code(503).send({ error: "busy" });
    if (r === "unknown_code") return reply.code(404).send({ error: "unknown_code" });
    return reply.send({ ok: true });
  });

  app.post("/portal/api/cli/logout", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const login = deps.cliLogin();
    if (!login) return reply.code(503).send({ error: "portal_database_not_configured" });
    const token = cliBearer(req.headers as Record<string, unknown>);
    if (!token) return reply.code(401).send({ error: "not_authenticated" });
    await login.revoke(token);
    return reply.send({ ok: true });
  });

  app.get("/portal/cli", async (_req, reply) => reply.header("cache-control", "no-store").type("text/html").send(cliApprovePage()));
}

/** The approve page: the user types the code their terminal shows (it is never taken from the link). */
export function cliApprovePage(): string {
  return portalCardPageHtml({
    title: "EdgeCoder | Sign in a terminal",
    content: `<form id="cliForm">
            <h2>Sign in a terminal</h2>
            <div class="sub">Enter the code <code>edgecoder login</code> shows.</div>
            <label for="cliCode">Code</label>
            <input id="cliCode" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="9" placeholder="ABCD-EFGH" required />
            <button class="primary" type="submit">Approve</button>
          </form>`,
    note: `Only approve a code from your own terminal.`,
    script: `
        const form = document.getElementById("cliForm");
        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          const res = await fetch("/portal/api/cli/approve", {
            method: "POST",
            credentials: "include",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ userCode: document.getElementById("cliCode").value })
          });
          if (res.ok) {
            form.classList.add("hidden");
            show("Approved. Your terminal is signed in.", "ok");
          } else if (res.status === 401) {
            // Sign in or create an account, then come back here (home.ts honours ?next=).
            show("", "warn");
            const link = (text, href) => { const a = document.createElement("a"); a.href = href; a.textContent = text; return a; };
            msg.append("You're not signed in. ", link("Sign in", "/portal?next=%2Fportal%2Fcli"), " or ", link("create an account", "/portal?next=%2Fportal%2Fcli#signup"), ", then enter the code again.");
          } else if (res.status === 429) {
            show("Too many tries. Wait a minute.", "warn");
          } else {
            show("That code isn't right or has expired. Run edgecoder login again.", "danger");
          }
        });
    `,
  });
}
