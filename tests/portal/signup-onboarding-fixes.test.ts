import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCookies, readCookie, sha256Hex } from "../../src/portal/portal-utils.js";
import { registerAuthRoutes } from "../../src/portal/routes/auth.js";
import { registerPortalPages } from "../../src/portal/pages/index.js";
import { registerPublicPages, MAC_DMG_LATEST_URL } from "../../src/portal/pages/public.js";
import { cliApprovePage } from "../../src/portal/routes/cli-login.js";

/* Signup and onboarding fixes (2026-12 signup check): each one a short check. */

type User = { userId: string; email: string; emailVerified: boolean; passwordHash?: string; role: "user"; uiTheme: "warm"; createdAtMs: number };

function authApp(opts: { sendVerificationEmail?: (email: string, token: string) => Promise<void> } = {}) {
  const users = new Map<string, User>();
  const sessions: string[] = [];
  const onSignedIn = vi.fn();
  const store = {
    getUserByEmail: vi.fn(async (email: string) => [...users.values()].find((u) => u.email === email) ?? null),
    createUser: vi.fn(async (u: Omit<User, "role" | "uiTheme" | "createdAtMs">) => {
      const user: User = { ...u, role: "user", uiTheme: "warm", createdAtMs: Date.now() };
      users.set(u.userId, user);
      return user;
    }),
    createEmailVerification: vi.fn(async () => {})
  };
  const app = Fastify();
  registerAuthRoutes(app, {
    store,
    onSignedIn,
    oauthProviders: {},
    normalizeEmail: (e: string) => e.trim().toLowerCase(),
    hashPassword: (p: string) => `hash:${p}`,
    verifyPassword: (p: string, h: string) => h === `hash:${p}`,
    sha256Hex,
    parseCookies,
    readCookie,
    getCurrentUser: async () => null,
    ensureCreditAccountForUser: async () => {},
    sendVerificationEmail: opts.sendVerificationEmail ?? (async () => {}),
    createSessionForUser: async (userId: string, reply: any) => {
      sessions.push(userId);
      reply.header("set-cookie", `edgecoder_portal_session=tok-${userId}; Path=/; HttpOnly`);
      return `tok-${userId}`;
    }
  } as any);
  return { app, users, sessions, onSignedIn };
}

const signupBody = { email: "new@example.test", password: "correct-horse-1", acceptTerms: true };

describe("signup when the verification email can't be sent", () => {
  it("still signs in (session cookie) and answers emailVerification: 'failed', logging verification_email_send_failed", async () => {
    const { app, sessions } = authApp({ sendVerificationEmail: async () => { throw new Error("resend_email_failed:429:rate"); } });
    const logged: string[] = [];
    app.addHook("onRequest", async (req) => {
      const orig = req.log.error.bind(req.log);
      req.log.error = ((obj: unknown, msg?: string) => { if (msg) logged.push(msg); return orig(obj as never, msg as never); }) as never;
    });
    const res = await app.inject({ method: "POST", url: "/auth/signup", payload: signupBody });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, emailVerification: "failed" });
    expect(String(res.headers["set-cookie"])).toContain("edgecoder_portal_session=");
    expect(sessions).toHaveLength(1);
    expect(logged).toContain("verification_email_send_failed");
    // A retry is not a 500 followed by 409 for someone else's account: this browser is now signed in.
  });

  it("answers 'sent' when the email goes out", async () => {
    const { app } = authApp();
    const res = await app.inject({ method: "POST", url: "/auth/signup", payload: signupBody });
    expect(res.json().emailVerification).toBe("sent");
  });
});

describe("password sign-in retries a missed welcome grant", () => {
  it("calls onSignedIn with the account after a good password, not after a wrong one", async () => {
    const { app, onSignedIn } = authApp();
    await app.inject({ method: "POST", url: "/auth/signup", payload: signupBody });
    const bad = await app.inject({ method: "POST", url: "/auth/login", payload: { email: signupBody.email, password: "wrong-password" } });
    expect(bad.statusCode).toBe(401);
    expect(onSignedIn).not.toHaveBeenCalled();
    const good = await app.inject({ method: "POST", url: "/auth/login", payload: { email: signupBody.email, password: signupBody.password } });
    expect(good.statusCode).toBe(200);
    expect(onSignedIn).toHaveBeenCalledWith(expect.objectContaining({ email: signupBody.email }));
  });
});

async function served(url: string, register: (app: ReturnType<typeof Fastify>) => void = registerPortalPages) {
  const app = Fastify();
  register(app);
  const res = await app.inject({ url });
  await app.close();
  return res;
}

describe("Download for Mac", () => {
  it("the homepage links /download, which redirects to the newest release's .dmg", async () => {
    const home = await served("/", (a) => registerPublicPages(a));
    expect(home.body).toContain('<a class="btn" href="/download" title="Apple silicon">Download for Mac</a>');
    const dl = await served("/download", (a) => registerPublicPages(a));
    expect(dl.statusCode).toBe(302);
    expect(dl.headers.location).toBe(MAC_DMG_LATEST_URL);
    expect(MAC_DMG_LATEST_URL).toMatch(/^https:\/\/github\.com\/codyrs82\/Edgecoder\/releases\/latest\/download\/.+\.dmg$/);
  });
});

describe("dashboard activity", () => {
  it("names the welcome grant and plan bonuses instead of the raw ledger key", async () => {
    const html = (await served("/portal/dashboard")).body;
    const src = /function renderActivityFeed\(history\) \{[\s\S]*?\n    \}/.exec(html)![0];
    const feed = { innerHTML: "" };
    const render = new Function("document", "escapeHtml", "timeAgo", `${src}; return renderActivityFeed;`)(
      { getElementById: () => feed },
      (s: unknown) => String(s),
      () => "now"
    ) as (h: unknown[]) => void;
    render([
      { type: "earn", reason: "plan_bonus:admin:acct-0b6f7c1e-1111-2222-3333-444455556666:welcome", credits: 500 },
      { type: "earn", reason: "plan_bonus:admin:acct-x:2026-12", credits: 100 }
    ]);
    expect(feed.innerHTML).toContain("<strong>Welcome cSats</strong>");
    expect(feed.innerHTML).toContain("<strong>Plan cSats</strong>");
    expect(feed.innerHTML).toContain("+500</strong> cSats");
    expect(feed.innerHTML).not.toContain("plan_bonus:");
  });
});

describe("Getting started on a phone", () => {
  it("the step list is the containing block for its visually hidden text (it scrolled the page sideways)", async () => {
    const html = (await served("/portal/welcome")).body;
    expect(html).toMatch(/\.wz-steps \{[^}]*position: relative;/);
    expect(html).toMatch(/\.wz-sr \{ position: absolute;/);
  });
});

describe("terminal sign-in page (edgecoder login)", () => {
  it("signed out: links to sign in and to create an account, both coming back to /portal/cli", () => {
    const html = cliApprovePage();
    expect(html).toContain('link("Sign in", "/portal?next=%2Fportal%2Fcli")');
    expect(html).toContain('link("create an account", "/portal?next=%2Fportal%2Fcli#signup")');
    expect(html).not.toContain("Sign in first, then open this page again.");
  });
});

describe("chat: out of cSats before the email is verified", () => {
  afterEach(() => vi.unstubAllEnvs());

  async function failureUi(env: Record<string, string>, unverifiedEmail: string | undefined) {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const html = (await served("/portal/chat")).body;
    const lib = /var VERIFY_FOR_WELCOME = [\s\S]*?return resend;\n    \}/.exec(html)![0];
    const fn = /function showChatFailure\(bubble, message, opts\) \{[\s\S]*?\n    \}/.exec(html)![0];
    type Node = { tag: string; className: string; textContent: string; href?: string; type?: string; disabled?: boolean; childNodes: Node[]; listeners: Record<string, () => unknown>; appendChild(n: Node): void; addEventListener(t: string, f: () => unknown): void };
    const make = (tag: string): Node => {
      const n: Node = { tag, className: "", textContent: "", childNodes: [], listeners: {}, appendChild: (c) => void n.childNodes.push(c), addEventListener: (t, f) => void (n.listeners[t] = f) };
      return n;
    };
    const calls: Array<{ path: string; body: string }> = [];
    const api = async (path: string, o: { body: string }) => { calls.push({ path, body: o.body }); return { ok: true }; };
    const show = new Function(
      "document", "window", "api", "showToast", "failureKind", "FAILURE_LINE", "csatsDetail", "chatErrorText", "signedInLine", "BUY_CSATS_URL",
      "CAPACITY_FALLBACK_MODEL", "selectedCompute", "isNoCapacity", "isHostGlitch", "isStreaming", "sendMessage",
      `${lib}; ${fn}; return showChatFailure;`
    )(
      { createElement: make }, { edgecoderUnverifiedEmail: unverifiedEmail }, api, () => {}, () => "other", { csats: "Couldn't run: out of cSats" }, () => "", (m: string) => m, () => "",
      "/portal/settings/plan", "", null, () => false, () => false, false, () => {}
    ) as (b: Node, m: string, o: unknown) => void;
    const bubble = make("div");
    show(bubble, "Not enough cSats", { httpStatus: 402, code: "out_of_csats", retryText: "hi" });
    const box = bubble.childNodes[0];
    const actions = box.childNodes.find((n) => n.className === "msg-failure-actions")!;
    return { line: box.childNodes[0].textContent, detail: box.childNodes[1]?.textContent, actions: actions.childNodes, calls };
  }

  it("offers verification with Resend instead of Buy cSats", async () => {
    const { line, detail, actions, calls } = await failureUi({ WELCOME_GRANT_CSATS: "500" }, "new@example.test");
    expect(line).toBe("Couldn't run: out of cSats");
    expect(detail).toBe("Verify your email to get 500 free cSats");
    expect(actions.map((a) => a.textContent)).toEqual(["Resend", "Retry"]);
    await actions[0].listeners.click();
    expect(calls).toEqual([{ path: "/auth/resend-verification", body: JSON.stringify({ email: "new@example.test" }) }]);
  });

  it("a verified account (or welcome cSats off) still gets Buy cSats", async () => {
    const verified = await failureUi({ WELCOME_GRANT_CSATS: "500" }, undefined);
    expect(verified.line).toBe("Couldn't run: out of cSats");
    expect(verified.actions.map((a) => a.textContent)).toEqual(["Buy cSats", "Retry"]);
    const off = await failureUi({ WELCOME_GRANT_CSATS: "0" }, "new@example.test");
    expect(off.actions.map((a) => a.textContent)).toEqual(["Buy cSats", "Retry"]);
  });

  it("the banner and the signup note carry the same line", async () => {
    vi.stubEnv("WELCOME_GRANT_CSATS", "500");
    expect((await served("/portal/chat")).body).toContain("<strong>Verify your email to get 500 free cSats:</strong> we sent a link to");
    expect((await served("/portal")).body).toContain("Verify your email to get 500 free cSats.");
  });
});

describe("safePortalNextPath (single sign-on ?next=)", () => {
  it("accepts /portal paths only, after normalizing", async () => {
    const { safePortalNextPath } = await import("../../src/portal/safe-next-path.js");
    expect(safePortalNextPath("/portal/cli")).toBe("/portal/cli");
    expect(safePortalNextPath("/portal/chat?c=1#x")).toBe("/portal/chat?c=1#x");
    for (const bad of ["/.//evil.com", "/..//evil.com", "/a/..//evil.com", "/portal/..//evil.com", "//evil.com", "/\\evil.com", "https://evil.com", "/auth/logout", "/portalx", " /portal", "", undefined, 5]) {
      expect(safePortalNextPath(bad), String(bad)).toBeNull();
    }
  });
});
