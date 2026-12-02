import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CLI_LOGIN_TTL_MS, CliLogin, cliTokenHash, normalizeUserCode } from "../../src/portal/cli-login.js";
import { memoryPortal, portalApp } from "./fixtures/cli-portal.js";

/* `edgecoder login` (src/portal/cli-login.ts, routes/cli-login.ts): a device code the signed-in user approves on the web, giving the terminal a token scoped to the app relay. */
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

describe("CliLogin", () => {
  it("issues a token once the code is approved, never before, and only once", async () => {
    let t = 1_000_000;
    const p = memoryPortal(() => t);
    const login = new CliLogin(p.kv.store, p.store, () => t);
    const s = (await login.start())!;
    expect(s.userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(await login.token(s.deviceCode)).toEqual({ status: "pending" });
    expect(await login.approve("u1", "wrong-code")).toBe("unknown_code");
    expect(await login.approve("u1", s.userCode.toLowerCase().replace("-", " "))).toBe("ok");
    // Approved once: a second approval (another account) can't take it over.
    expect(await login.approve("u2", s.userCode)).toBe("unknown_code");
    const got = await login.token(s.deviceCode);
    expect(got.status).toBe("ok");
    if (got.status !== "ok") return;
    expect(got.userId).toBe("u1");
    expect(got.token).toMatch(/^ecl_/);
    expect(await login.token(s.deviceCode)).toEqual({ status: "expired" });
    expect(await login.userOf(got.token)).toBe("u1");
    // Stored as a CLI hash: the plain sha256 a browser session uses finds nothing.
    expect(p.sessions.has(sha256(got.token))).toBe(false);
    expect(p.sessions.has(cliTokenHash(got.token))).toBe(true);
    await login.revoke(got.token);
    expect(await login.userOf(got.token)).toBeNull();
  });

  it("denies, and expires codes nobody approved", async () => {
    let t = 1_000_000;
    const p = memoryPortal(() => t);
    const login = new CliLogin(p.kv.store, p.store, () => t);
    const a = (await login.start())!;
    expect(await login.approve("u1", a.userCode, true)).toBe("ok");
    expect(await login.token(a.deviceCode)).toEqual({ status: "denied" });
    const b = (await login.start())!;
    t += CLI_LOGIN_TTL_MS + 1;
    expect(await login.approve("u1", b.userCode)).toBe("unknown_code");
    expect(await login.token(b.deviceCode)).toEqual({ status: "expired" });
  });

  it("normalizes user codes", () => {
    expect(normalizeUserCode(" abcd-efgh ")).toBe("ABCDEFGH");
    expect(normalizeUserCode("abc")).toBeNull();
    expect(normalizeUserCode(42)).toBeNull();
  });
});

describe("CLI login routes", () => {
  it("signs a terminal in through the web, and its token works for the app relay only, until logout", async () => {
    const { app, addUser } = await portalApp();
    await addUser("u1", "st1@example.test", "browser-session-token-1");
    const start = (await app.inject({ method: "POST", url: "/portal/api/cli/login", payload: {} })).json();
    expect(start.verificationPath).toBe("/portal/cli");
    expect((await app.inject({ method: "GET", url: "/portal/cli" })).body).toContain("Sign in a terminal");
    const poll = () => app.inject({ method: "POST", url: "/portal/api/cli/login/token", payload: { deviceCode: start.deviceCode } });
    expect((await poll()).json()).toEqual({ error: "authorization_pending" });
    // Approving needs the browser's session.
    expect((await app.inject({ method: "POST", url: "/portal/api/cli/approve", payload: { userCode: start.userCode } })).statusCode).toBe(401);
    const ok = await app.inject({ method: "POST", url: "/portal/api/cli/approve", headers: { cookie: "edgecoder_portal_session=browser-session-token-1" }, payload: { userCode: start.userCode } });
    expect(ok.statusCode).toBe(200);
    const done = await poll();
    expect(done.statusCode).toBe(200);
    const { token, accountId, email } = done.json();
    expect({ accountId, email }).toEqual({ accountId: "acct-u1", email: "st1@example.test" });

    const sync = (tok: string) => app.inject({ method: "POST", url: "/portal/api/app/sync", headers: { authorization: `Bearer ${tok}` }, payload: { deviceId: "t_terminal0001", kind: "terminal", machineName: "Terminal" } });
    const r = await sync(token);
    expect(r.statusCode).toBe(200);
    expect(r.json().accountId).toBe("acct-u1");
    // Scoped: not a portal session anywhere else (the approve route uses the general check).
    expect((await app.inject({ method: "POST", url: "/portal/api/cli/approve", headers: { authorization: `Bearer ${token}` }, payload: { userCode: "ABCD-EFGH" } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/portal/api/cli/logout", headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(200);
    expect((await sync(token)).statusCode).toBe(401);
  });
});
