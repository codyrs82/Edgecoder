import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { parseCookies, readCookie } from "../../src/portal/portal-utils.js";

vi.mock("undici", () => ({
  request: vi.fn(async () => ({ statusCode: 500, body: { json: async () => ({}), text: async () => "", dump: async () => {} } }))
}));
const { registerAuthRoutes } = await import("../../src/portal/routes/auth.js");

function build(nativeRedirect?: string) {
  const states = new Map<string, Record<string, unknown>>();
  const store = {
    createOauthState: vi.fn(async (s: { stateId: string }) => { states.set(s.stateId, { ...s, ...(nativeRedirect ? { nativeRedirect } : {}) }); }),
    consumeOauthState: vi.fn(async (id: string) => { const s = states.get(id); states.delete(id); return s ?? null; })
  };
  const cfg = { clientId: "cid", clientSecret: "secret", scopes: "openid", authorizeUrl: "https://idp.example/auth", tokenUrl: "https://idp.example/token" };
  const app = Fastify();
  registerAuthRoutes(app, {
    store, oauthProviders: { google: cfg, microsoft: cfg, github: cfg }, PORTAL_PUBLIC_URL: "https://portal.example",
    OAUTH_MICROSOFT_PROMPT: "", oauthNativeRedirectByState: new Map(), normalizeNativeOauthRedirect: () => null, parseCookies, readCookie
  } as any);
  return { app, store };
}

async function startState(app: ReturnType<typeof build>["app"]) {
  const res = await app.inject({ url: "/auth/oauth/microsoft/start" });
  return new URL(String(res.headers.location)).searchParams.get("state")!;
}

// Seen in production: people on iPhones tapped Cancel on Microsoft's consent screen and got a bare 400.
describe("provider sends the person back with an error (Cancel on the consent screen)", () => {
  it("cancel -> back to the sign-in page with a message, state used up", async () => {
    const { app, store } = build();
    const state = await startState(app);
    const res = await app.inject({ url: `/auth/oauth/microsoft/callback?error=access_denied&error_subcode=cancel&state=${state}` });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/portal?sso=cancelled&provider=microsoft");
    expect(store.consumeOauthState).toHaveBeenCalledWith(state);
    const replay = await app.inject({ url: `/auth/oauth/microsoft/callback?code=c&state=${state}` });
    expect(replay.statusCode).toBe(403);
  });

  it("another provider error -> sso=failed; no state needed", async () => {
    const { app } = build();
    const res = await app.inject({ url: "/auth/oauth/microsoft/callback?error=server_error" });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/portal?sso=failed&provider=microsoft");
  });

  it("POST (form_post) is handled the same way", async () => {
    const { app } = build();
    const res = await app.inject({ method: "POST", url: "/auth/oauth/microsoft/callback", payload: { error: "access_denied", state: "nope" } });
    expect(res.headers.location).toBe("/portal?sso=cancelled&provider=microsoft");
  });

  it("the app's own flow (nativeRedirect) gets status=error, not the web page", async () => {
    const { app } = build("edgecoder://oauth");
    const state = await startState(app);
    const res = await app.inject({ url: `/auth/oauth/microsoft/callback?error=access_denied&state=${state}` });
    const loc = new URL(String(res.headers.location));
    expect(loc.protocol).toBe("edgecoder:");
    expect(loc.searchParams.get("status")).toBe("error");
    expect(loc.searchParams.get("error")).toBe("oauth_cancelled");
  });

  it("a normal code still goes through the usual checks (no cookie -> 403)", async () => {
    const { app } = build();
    const state = await startState(app);
    const res = await app.inject({ url: `/auth/oauth/microsoft/callback?code=c&state=${state}` });
    expect(res.statusCode).toBe(403);
  });
});

// SSO failures after the consent screen: a page that says what happened, never raw JSON.
describe("callback failures show the sign-in error page", () => {
  it("an invalid state (no cookie, replay, expired) -> 403 HTML page with a way back", async () => {
    const { app } = build();
    const state = await startState(app);
    const res = await app.inject({ url: `/auth/oauth/microsoft/callback?code=c&state=${state}` });
    expect(res.statusCode).toBe(403);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body).toContain("Sign-in not completed");
    expect(res.body).toContain("expired or was opened in a different browser");
    expect(res.body).toContain('href="/portal"');
    expect(res.body).not.toContain("oauth_state_invalid");
  });

  async function withValidState(nativeRedirect?: string) {
    const ctx = build(nativeRedirect);
    const start = await ctx.app.inject({ url: "/auth/oauth/microsoft/start" });
    const state = new URL(String(start.headers.location)).searchParams.get("state")!;
    const setCookie = ([] as string[]).concat((start.headers["set-cookie"] as string | string[]) ?? []);
    const pair = setCookie.map((c) => c.split(";")[0]).find((c) => c.startsWith("__Host-oauth_state"))!;
    return { ...ctx, state, pair };
  }

  it("a failed token exchange (the stub answers 500) -> 502 HTML page", async () => {
    const { app, state, pair } = await withValidState();
    const res = await app.inject({ url: `/auth/oauth/microsoft/callback?code=c&state=${state}`, headers: { cookie: pair } });
    expect(res.statusCode).toBe(502);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body).toContain("Microsoft sign-in didn");
    expect(res.body).not.toContain("oauth_token_exchange_failed");
  });

  it("a token endpoint that can't be reached -> the same page, not a 500", async () => {
    const undici = await import("undici");
    vi.mocked(undici.request).mockRejectedValueOnce(new Error("ECONNRESET"));
    const { app, state, pair } = await withValidState();
    const res = await app.inject({ url: `/auth/oauth/microsoft/callback?code=c&state=${state}`, headers: { cookie: pair } });
    expect(res.statusCode).toBe(502);
    expect(res.body).toContain("Sign-in not completed");
  });

  it("the app's own flow gets status=error with the code", async () => {
    const { app, state, pair } = await withValidState("edgecoder://oauth");
    const res = await app.inject({ url: `/auth/oauth/microsoft/callback?code=c&state=${state}`, headers: { cookie: pair } });
    const loc = new URL(String(res.headers.location));
    expect(loc.searchParams.get("status")).toBe("error");
    expect(loc.searchParams.get("error")).toBe("oauth_token_exchange_failed");
  });
});
