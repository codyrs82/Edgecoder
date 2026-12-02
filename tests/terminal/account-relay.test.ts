import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { AppRelayClient, injectLocalCall, registerAppIdentityRoutes, type PortalCall } from "../../src/apps/ide/app-relay-client.js";
import { TerminalRelay, relayNote, terminalDeviceId, type IdentityCall } from "../../src/terminal/account-relay.js";
import { loadCliAuth, runLogin, runLogout, saveCliAuth, type CliAuth } from "../../src/terminal/login.js";
import { portalApp } from "../portal/fixtures/cli-portal.js";

/*
 * A terminal on its own syncs (src/terminal/account-relay.ts): with no desktop app signed in on its
 * provider, `edgecoder code` relays that provider's sessions to the account with its CLI token. With
 * the app signed in, the app relays them and the terminal steps aside, so the account never lists
 * the same sessions twice; several terminals and computers relay at once.
 *
 * Everything runs in memory: the portal's real app-relay and CLI-login routes on Fastify (no
 * database), and providers that are a Fastify app with the real identity routes and relay client.
 */
const tmp = mkdtempSync(join(tmpdir(), "terminal-relay-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

type Portal = Awaited<ReturnType<typeof portalApp>>;
const PORTAL_URL = "http://portal.test";

/** The relay client's HTTP to the portal, into the in-memory portal. */
function portalCall(p: Portal): PortalCall {
  return async (method, url, token, body) => {
    const r = await p.app.inject({ method, url: url.replace(PORTAL_URL, ""), headers: { authorization: `Bearer ${token}` }, ...(body !== undefined ? { payload: body as object } : {}) });
    return { status: r.statusCode, json: r.body ? JSON.parse(r.body) : null };
  };
}

interface Provider {
  app: FastifyInstance;
  relay: AppRelayClient;
  sessions: Array<{ id: string; title: string; projectId: string }>;
  identity: IdentityCall;
}
const providers: Provider[] = [];
afterEach(async () => {
  for (const p of providers.splice(0)) {
    p.relay.stop();
    await p.app.close();
  }
});

/** A provider (the desktop app's, or one a terminal started) with its sessions. */
async function provider(p: Portal, titles: string[]): Promise<Provider> {
  const app = Fastify();
  const sessions = titles.map((title, i) => ({ id: `${title.replace(/\W/g, "")}-${i}`, title, projectId: "0123456789abcdef" }));
  app.get("/v1/ide/code/remote/snapshot", async () => ({ projects: [{ projectId: "0123456789abcdef", name: "Edgecoder", parent: "work" }], sessions }));
  const relay = new AppRelayClient({ local: injectLocalCall(app, () => "ide-token", 4304), portal: portalCall(p) });
  registerAppIdentityRoutes(app, relay);
  await app.ready();
  const identity: IdentityCall = async (method, body) => {
    const r = await app.inject({ method, url: "/v1/ide/app/identity", ...(body !== undefined ? { payload: body as object } : {}) });
    return { status: r.statusCode, json: r.body ? JSON.parse(r.body) : null };
  };
  const prov = { app, relay, sessions, identity };
  providers.push(prov);
  return prov;
}

/** A terminal signed in to `user` through the CLI login routes. */
async function signIn(p: Portal, userId: string, browserToken: string, deviceId = "t_mac000000000001"): Promise<CliAuth> {
  const start = (await p.app.inject({ method: "POST", url: "/portal/api/cli/login", payload: {} })).json();
  await p.app.inject({ method: "POST", url: "/portal/api/cli/approve", headers: { cookie: `edgecoder_portal_session=${browserToken}` }, payload: { userCode: start.userCode } });
  const t = (await p.app.inject({ method: "POST", url: "/portal/api/cli/login/token", payload: { deviceCode: start.deviceCode } })).json();
  return { portalUrl: PORTAL_URL, token: t.token, accountId: t.accountId, email: t.email, deviceId, savedAtMs: 0 };
}

/** What the account lists: each device and its session ids (as the web and every app read it). */
async function listed(p: Portal, userId: string) {
  const machines = await p.relay.machines(userId);
  const rows = machines.flatMap((m) => (m.code?.sessions ?? []).map((s) => String(s.id)));
  return { devices: machines.map((m) => m.deviceId).sort(), rows: rows.sort(), dupes: rows.length - new Set(rows).size };
}

/** Lets the relay client's sync (and any DELETE it fires) land. */
async function settle(prov: Provider) {
  await prov.relay.sync();
  await new Promise((r) => setTimeout(r, 20));
}

describe("a terminal on its own syncs", () => {
  it("relays the sessions it hosts when no app is signed in, with its CLI token", async () => {
    const p = await portalApp();
    await p.addUser("u1", "st1@example.test", "browser-u1");
    const auth = await signIn(p, "u1", "browser-u1");
    const prov = await provider(p, ["Fix the build"]);
    const term = new TerminalRelay({ call: prov.identity, auth, providerPort: 4304, machineName: "Terminal" });
    expect(await term.start()).toBe("relaying");
    await settle(prov);
    expect(await listed(p, "u1")).toEqual({ devices: [auth.deviceId], rows: ["Fixthebuild-0"], dupes: 0 });
    expect((await p.relay.machines("u1"))[0]).toMatchObject({ connected: true, machineName: "Terminal" });
    // Closing the terminal hands the relay back: it leaves the account's lists.
    await term.stop();
    expect(await listed(p, "u1")).toEqual({ devices: [], rows: [], dupes: 0 });
    expect((await prov.identity("GET")).json).toEqual({ accountId: null, deviceId: null });
  });

  it("defers to the desktop app on the same provider: one relay, no double rows, and takes over again after the app signs out", async () => {
    const p = await portalApp();
    await p.addUser("u1", "st1@example.test", "browser-u1");
    const auth = await signIn(p, "u1", "browser-u1");
    const prov = await provider(p, ["Fix the build", "Docs pass"]);
    const term = new TerminalRelay({ call: prov.identity, auth, providerPort: 4304, machineName: "Terminal" });
    expect(await term.start()).toBe("relaying");
    await settle(prov);
    expect((await listed(p, "u1")).devices).toEqual([auth.deviceId]);

    // The desktop app signs in on the same provider (App.svelte PUT /v1/ide/app/identity).
    const appSays = { portalUrl: PORTAL_URL, token: "browser-u1-app-session", accountId: "acct-u1", deviceId: "d_desktop0000001", machineName: "Mac" };
    await p.addUser("u1", "st1@example.test", "browser-u1-app-session");
    expect((await prov.identity("PUT", appSays)).status).toBe(200);
    await settle(prov);
    expect(await term.check()).toBe("app");
    let l = await listed(p, "u1");
    expect(l.devices).toEqual(["d_desktop0000001"]);
    expect(l.dupes).toBe(0);
    expect(l.rows).toEqual(["Docspass-1", "Fixthebuild-0"]);
    // The terminal leaves the app's relay alone, and doesn't take it down on exit.
    expect(await term.check()).toBe("app");
    expect((await prov.identity("GET")).json).toMatchObject({ deviceId: "d_desktop0000001" });

    // The app signs out: the terminal takes the relay back.
    await prov.identity("DELETE");
    expect(await term.check()).toBe("relaying");
    await settle(prov);
    l = await listed(p, "u1");
    expect(l.devices).toEqual([auth.deviceId]);
    expect(l.dupes).toBe(0);
    await term.stop();
  });

  it("several terminals and computers of one account relay at once; terminals sharing a provider are one device", async () => {
    const p = await portalApp();
    await p.addUser("u1", "st1@example.test", "browser-u1");
    const macA = await signIn(p, "u1", "browser-u1", "t_macA00000000001");
    const macB = await signIn(p, "u1", "browser-u1", "t_macB00000000001");
    const provA = await provider(p, ["Fix the build"]);
    const provA2 = await provider(p, ["Standalone"]);
    const provB = await provider(p, ["Docs pass"]);
    // Two terminals on Mac A's default provider, one --standalone --port 4314 on Mac A, one on Mac B.
    const t1 = new TerminalRelay({ call: provA.identity, auth: macA, providerPort: 4304 });
    const t2 = new TerminalRelay({ call: provA.identity, auth: macA, providerPort: 4304 });
    const t3 = new TerminalRelay({ call: provA2.identity, auth: macA, providerPort: 4314 });
    const t4 = new TerminalRelay({ call: provB.identity, auth: macB, providerPort: 4304 });
    for (const t of [t1, t2, t3, t4]) expect(await t.start()).toBe("relaying");
    for (const prov of [provA, provA2, provB]) await settle(prov);
    const l = await listed(p, "u1");
    expect(l.devices).toEqual([macA.deviceId, terminalDeviceId(macA, 4314), macB.deviceId].sort());
    expect(l.rows).toEqual(["Docspass-0", "Fixthebuild-0", "Standalone-0"]);
    expect(l.dupes).toBe(0);
    expect((await p.relay.machines("u1")).every((m) => m.connected)).toBe(true);
    for (const t of [t1, t2, t3, t4]) await t.stop();
  });

  it("another account sees none of it, and a signed-out terminal relays nothing", async () => {
    const p = await portalApp();
    await p.addUser("u1", "st1@example.test", "browser-u1");
    await p.addUser("u2", "st2@example.test", "browser-u2");
    const prov = await provider(p, ["Private"]);
    const none = new TerminalRelay({ call: prov.identity, auth: null, providerPort: 4304 });
    expect(await none.start()).toBe("signed-out");
    expect(relayNote("signed-out", true)).toMatch(/edgecoder login/);
    expect(relayNote("app", false)).toBeNull();
    const term = new TerminalRelay({ call: prov.identity, auth: await signIn(p, "u1", "browser-u1"), providerPort: 4304 });
    await term.start();
    await settle(prov);
    expect((await listed(p, "u1")).rows).toEqual(["Private-0"]);
    expect(await listed(p, "u2")).toEqual({ devices: [], rows: [], dupes: 0 });
    await term.stop();
  });
});

describe("edgecoder login / logout", () => {
  it("saves a 0600 token after approval on the web, and logout revokes it", async () => {
    const p = await portalApp();
    await p.addUser("u1", "st1@example.test", "browser-u1");
    const file = join(tmp, "home", ".edgecoder", "cli-auth.json");
    const env = { EDGECODER_CLI_AUTH_FILE: file, EDGECODER_PORTAL_URL: PORTAL_URL } as NodeJS.ProcessEnv;
    const lines: string[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      const r = await p.app.inject({ method: (init?.method ?? "GET") as "POST", url: url.replace(PORTAL_URL, ""), headers: (init?.headers ?? {}) as Record<string, string>, ...(init?.body ? { payload: String(init.body) } : {}) });
      return new Response(r.body, { status: r.statusCode, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    let polls = 0;
    const code = await runLogin([], {
      env,
      fetch: f,
      out: (s) => lines.push(s),
      sleep: async () => {
        // The user approves on the web after the first poll.
        if (++polls === 2) {
          const userCode = /\n\s+([A-Z0-9]{4}-[A-Z0-9]{4})\n/.exec(lines.join("\n"))![1];
          await p.app.inject({ method: "POST", url: "/portal/api/cli/approve", headers: { cookie: "edgecoder_portal_session=browser-u1" }, payload: { userCode } });
        }
      },
    });
    expect(code).toBe(0);
    expect(lines.join("\n")).toContain(`${PORTAL_URL}/portal/cli`);
    const auth = loadCliAuth(file)!;
    expect(auth).toMatchObject({ accountId: "acct-u1", email: "st1@example.test", portalUrl: PORTAL_URL });
    expect(auth.deviceId).toMatch(/^t_[0-9a-f]{24}$/);
    // Windows has no POSIX modes (the file sits in the user profile, protected by its ACL).
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const sync = () => p.app.inject({ method: "POST", url: "/portal/api/app/sync", headers: { authorization: `Bearer ${auth.token}` }, payload: { deviceId: auth.deviceId, kind: "terminal" } });
    expect((await sync()).statusCode).toBe(200);

    expect(await runLogout([], { env, fetch: f, out: (s) => lines.push(s) })).toBe(0);
    expect(loadCliAuth(file)).toBeNull();
    expect((await sync()).statusCode).toBe(401);
  });

  it("tightens an existing file to 0600 when saving", () => {
    const file = join(tmp, "loose.json");
    const auth: CliAuth = { portalUrl: PORTAL_URL, token: `ecl_${"a".repeat(43)}`, accountId: "acct-u1", email: "", deviceId: "t_000000000000", savedAtMs: 0 };
    saveCliAuth(auth, file);
    chmodSync(file, 0o644);
    saveCliAuth(auth, file);
    // Windows has no POSIX modes (the file sits in the user profile, protected by its ACL).
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
