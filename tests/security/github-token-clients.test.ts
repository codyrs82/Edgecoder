import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerAuthRoutes } from "../../src/portal/routes/auth.js";

/*
 * A6: GET /portal/api/github/token hands out the account's GitHub token (repo scope). Only the
 * desktop app needs it (its local Code server runs git with it); the web never does. A plain web
 * (cookie) session gets it only after a fresh step-up made in that session.
 */
const TOKEN = "gho_" + "x".repeat(36);

async function app(stepUp: boolean) {
  const a = Fastify();
  registerAuthRoutes(a, {
    getCurrentUser: async (req: { headers: Record<string, unknown> }) =>
      String(req.headers.cookie ?? "").includes("edgecoder_portal_session=") || String(req.headers.authorization ?? "").startsWith("Bearer ") ? { userId: "u1", email: "u1@mail.example" } : null,
    store: { getGitHubToken: async () => ({ accessToken: TOKEN, githubLogin: "u1" }) },
    githubTokenStepUp: async () => stepUp,
  } as never);
  await a.ready();
  return a;
}

describe("A6: the GitHub token goes only to the desktop app (or after a step-up)", () => {
  it("a web cookie session without a step-up gets 403 and no token", async () => {
    const a = await app(false);
    const r = await a.inject({ method: "GET", url: "/portal/api/github/token", headers: { cookie: "edgecoder_portal_session=s1", origin: "https://edgecoder.io" } });
    expect(r.statusCode).toBe(403);
    expect(r.body).not.toContain(TOKEN);
    expect(r.json().error).toBe("github_token_desktop_only");
    // No Origin at all (a same-origin GET, curl with a stolen cookie): same answer.
    const r2 = await a.inject({ method: "GET", url: "/portal/api/github/token", headers: { cookie: "edgecoder_portal_session=s1" } });
    expect(r2.statusCode).toBe(403);
    // A cookie session claiming the desktop origin is still a browser session.
    const r3 = await a.inject({ method: "GET", url: "/portal/api/github/token", headers: { cookie: "edgecoder_portal_session=s1", origin: "tauri://localhost" } });
    expect(r3.statusCode).toBe(403);
  });

  it("a Bearer session from a non-desktop origin gets 403", async () => {
    const a = await app(false);
    const r = await a.inject({ method: "GET", url: "/portal/api/github/token", headers: { authorization: "Bearer t1", origin: "https://evil.example" } });
    expect(r.statusCode).toBe(403);
    const r2 = await a.inject({ method: "GET", url: "/portal/api/github/token", headers: { authorization: "Bearer t1" } });
    expect(r2.statusCode).toBe(403);
  });

  it("the desktop app (Bearer token from its webview origin) gets it", async () => {
    const a = await app(false);
    for (const origin of ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"]) {
      const r = await a.inject({ method: "GET", url: "/portal/api/github/token", headers: { authorization: "Bearer t1", origin } });
      expect(r.statusCode, origin).toBe(200);
      expect(r.json().accessToken).toBe(TOKEN);
    }
  });

  it("a web session with a fresh step-up gets it", async () => {
    const a = await app(true);
    const r = await a.inject({ method: "GET", url: "/portal/api/github/token", headers: { cookie: "edgecoder_portal_session=s1" } });
    expect(r.statusCode).toBe(200);
  });
});
