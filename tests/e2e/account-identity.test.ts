import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { Pool } from "pg";
import { request } from "undici";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppRelayClient, httpPortalCall, injectLocalCall, registerAppIdentityRoutes } from "../../src/apps/ide/app-relay-client.js";
import { BotManager, type BotRunner } from "../../src/apps/ide/bots.js";
import { registerRemoteBotRoutes } from "../../src/apps/ide/bot-remote.js";
import { registerCodeRemoteRoutes } from "../../src/apps/ide/code-remote.js";
import { SessionAccountSync } from "../../src/apps/ide/session-account-sync.js";
import { setProjectTrusted } from "../../src/apps/ide/workspace-trust.js";
import { ChatCipher } from "../../src/portal/chat-crypto.js";
import { PortalStore } from "../../src/portal/store.js";
import { makeHub, until } from "../helpers/sessions.js";
// The desktop app's own list logic, run against the same portal (desktop/src/lib).
import { accountSessions, otherMachines } from "../../desktop/src/lib/account-code.js";
import { accountBits } from "../../desktop/src/lib/account-bits.js";
import { ChatCloud } from "../../desktop/src/lib/chat-cloud.js";
import type { Conversation } from "../../desktop/src/lib/types.js";
import type { SyncRecord } from "../../desktop/src/lib/chat-sync.js";

/*
 * The signed-in account is the identity (owner, 2026-12-01): "They still don't have the same bots or
 * chats. Also the link option should not exist. When I have grok bot open on more than one computer,
 * it doesn't care, it just works on any of them as needed all at the same time."
 *
 * A real portal (src/portal/server.ts, its real routes and store on a real Postgres), two desktops
 * and a web client, all signed in to account A. Desktop 1's network agent is ENROLLED to account B
 * (the owner tests across accounts). Each desktop is the provider's real remote routes (a real
 * SessionHub on a scripted model, a real BotManager) and the real app relay client
 * (src/apps/ide/app-relay-client.ts) talking HTTP to the portal with the app's own session; desktop
 * 1's agent is a fake coordinator that reads the provider's snapshots for account B, as the agent
 * would. Checked:
 *   - every client gets the same bits, chats and Code sessions, including desktop 1's own local
 *     bits, chats and sessions (by the web's lists and by the desktop app's own list logic);
 *   - a message from the web reaches desktop 1's bit and its session;
 *   - both desktops run items at the same time;
 *   - account B (desktop 1's agent's account) sees none of A's items.
 *
 * Run (a throwaway Postgres on a spare port, never 4304):
 *   docker run -d --rm --name ec-identity-pg -e POSTGRES_PASSWORD=pw -p 127.0.0.1:55471:5432 postgres:16
 *   TEST_DATABASE_URL=postgres://postgres:pw@127.0.0.1:55471/postgres npx vitest run -c vitest.e2e.config.ts tests/e2e/account-identity.test.ts
 *   docker rm -f ec-identity-pg
 */
const DB = process.env.TEST_DATABASE_URL ?? process.env.PORTAL_SYNC_TEST_DATABASE_URL;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const RUN = randomUUID().slice(0, 8);

interface Desktop {
  name: string;
  deviceId: string;
  agentId?: string;
  app: FastifyInstance;
  hub: ReturnType<typeof makeHub>["hub"];
  bots: BotManager;
  relay: AppRelayClient;
  root: string;
  runs: string[];
}

describe.skipIf(!DB)("the signed-in account is the identity (real portal, two desktops, the web)", () => {
  let tmp: string;
  let pool: Pool;
  let store: PortalStore;
  let portal: FastifyInstance;
  let portalUrl: string;
  let coord: Server;
  const A = { userId: `ida-${RUN}`, email: `ida-${RUN}@example.test`, token: randomBytes(32).toString("hex") };
  const B = { userId: `idb-${RUN}`, email: `idb-${RUN}@example.test`, token: randomBytes(32).toString("hex") };
  const desktops: Desktop[] = [];
  const agentOwner: Record<string, string> = {};

  /** The web client: the portal session cookie, as the browser sends it. */
  const web = async (path: string, init: { method?: string; body?: unknown; as?: typeof A } = {}) => {
    const who = init.as ?? A;
    const r = await request(`${portalUrl}${path}`, {
      method: (init.method ?? "GET") as "GET",
      headers: { cookie: `edgecoder_portal_session=${who.token}`, ...(init.body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await r.body.text();
    return { status: r.statusCode, json: text ? JSON.parse(text) : null };
  };
  /** A desktop app's own portal calls (its Bearer session). */
  const app = async (path: string, who = A) => {
    const r = await request(`${portalUrl}${path}`, { headers: { authorization: `Bearer ${who.token}`, "user-agent": "EdgeCoder-Desktop" } });
    return JSON.parse(await r.body.text());
  };

  async function desktop(name: string, opts: { agentId?: string; oldOwner?: string }): Promise<Desktop> {
    const dir = join(tmp, name);
    const root = join(dir, "work", "Edgecoder");
    mkdirSync(root, { recursive: true });
    setProjectTrusted(root, true);
    const { hub } = makeHub(
      Array.from({ length: 6 }, (_, i) => async () => {
        // A turn takes a moment, so both desktops are busy at the same time.
        await new Promise((r) => setTimeout(r, 300));
        return { content: `${name} reply ${i + 1}`, toolCalls: [] };
      }),
      { dir: join(dir, "sessions") },
    );
    const runs: string[] = [];
    const runner: BotRunner = async (ctx) => {
      runs.push(ctx.bot.id);
      ctx.sendEvent({ type: "text", content: `${name} bit replied` });
    };
    const bots = new BotManager({ runner, file: join(dir, "bots.json") });
    const fastify = Fastify();
    const local = injectLocalCall(fastify, () => "ide-token", 4304);
    const relay: AppRelayClient = new AppRelayClient({
      local,
      portal: httpPortalCall(request),
      // Every session's transcript into the account (session-account-sync.ts).
      sessions: new SessionAccountSync({ local, portal: httpPortalCall(request), stateFile: join(dir, "sessions", "account-sync.state") }),
      onAccount: (account) => {
        if (account) hub.adoptLocalSessions(account);
      },
    });
    const signedIn = async () => relay.account() ?? opts.oldOwner ?? null;
    registerCodeRemoteRoutes(fastify, hub, { account: signedIn, checkpoints: undefined as never, machineSalt: () => `salt-${name}`, branch: () => "main" });
    registerRemoteBotRoutes(fastify, bots, { account: signedIn, appAccount: () => relay.account() });
    registerAppIdentityRoutes(fastify, relay);
    await fastify.ready();
    const d: Desktop = { name, deviceId: `d_${name}_${RUN}`.replace(/[^A-Za-z0-9_-]/g, ""), ...(opts.agentId ? { agentId: opts.agentId } : {}), app: fastify, hub, bots, relay, root, runs };
    desktops.push(d);
    return d;
  }

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "account-identity-"));
    process.env.EDGECODER_TRUST_FILE = join(tmp, "trusted.json");
    process.env.EDGECODER_SESSIONS_DIR = join(tmp, "sessions");

    // Desktop 1's network agent, enrolled to B, as its coordinator sees it: it reads the provider's
    // snapshots for B (the account it is enrolled to), exactly as the agent's relays do.
    coord = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", async () => {
        const body = raw ? JSON.parse(raw) : {};
        res.writeHead(200, { "content-type": "application/json" });
        const kind = req.url === "/agent-control/code" ? "code" : req.url === "/agent-control/bots" ? "bots" : null;
        if (!kind) return res.end("{}");
        const machines = [];
        for (const agentId of (body.agentIds as string[]) ?? []) {
          if (agentOwner[agentId] !== body.accountId) continue;
          const d = desktops.find((x) => x.agentId === agentId);
          if (!d) continue;
          const url = kind === "code" ? `/v1/ide/code/remote/snapshot?account=${encodeURIComponent(body.accountId)}` : `/v1/ide/bots/remote/snapshot?machine=${d.name}`;
          const r = await d.app.inject({ method: "GET", url });
          const snap = r.statusCode === 200 ? r.json() : null;
          machines.push({ agentId, connected: true, snapshot: snap && kind === "code" ? { v: 1, machineName: d.name, controls: "on", account: body.accountId, ...snap } : snap, reportedAtMs: Date.now(), lastSeenMs: Date.now() });
        }
        res.end(JSON.stringify({ machines }));
      });
    });
    await new Promise<void>((r) => coord.listen(0, "127.0.0.1", r));
    const coordUrl = `http://127.0.0.1:${(coord.address() as AddressInfo).port}`;

    // The real portal server on the throwaway database.
    Object.assign(process.env, {
      PORTAL_DATABASE_URL: DB,
      COORDINATOR_DISCOVERY_URLS: coordUrl,
      COORDINATOR_URL_ALLOWLIST: "127.0.0.1",
      PORTAL_SERVICE_TOKEN: "svc-token-for-tests-only",
      PORTAL_CHAT_KEY: randomBytes(32).toString("hex"),
      PORTAL_PUBLIC_URL: "http://127.0.0.1",
      CLOUD_BOTS_WORKER: "off",
    });
    pool = new Pool({ connectionString: DB });
    store = new PortalStore(pool, ChatCipher.fromEnv());
    await store.migrate();
    for (const u of [A, B]) {
      await store.createUser({ userId: u.userId, email: u.email, emailVerified: true });
      await store.createSession({ sessionId: randomUUID(), userId: u.userId, tokenHash: sha256(u.token), expiresAtMs: Date.now() + 3_600_000 });
    }
    // Desktop 1's agent is enrolled to B.
    await store.upsertNodeEnrollment({ nodeId: `agent-desktop1-${RUN}`, nodeKind: "agent", ownerUserId: B.userId, ownerEmail: B.email, registrationTokenHash: sha256("reg"), emailVerified: true });
    agentOwner[`agent-desktop1-${RUN}`] = `acct-${B.userId}`;
    portal = (await import("../../src/portal/server.js")).portalServer as unknown as FastifyInstance;
    await portal.listen({ port: 0, host: "127.0.0.1" });
    portalUrl = `http://127.0.0.1:${(portal.server.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    for (const d of desktops) {
      d.relay.stop();
      await d.app.close();
    }
    await portal?.close();
    coord?.close();
    if (pool) {
      const users = [A.userId, B.userId];
      await pool.query(`DELETE FROM portal_messages WHERE conversation_id IN (SELECT conversation_id FROM portal_conversations WHERE user_id = ANY($1))`, [users]).catch(() => {});
      await pool.query(`DELETE FROM portal_conversations WHERE user_id = ANY($1)`, [users]).catch(() => {});
      await pool.query(`DELETE FROM portal_onboarding WHERE user_id LIKE ANY($1)`, [users.map((u) => `%${u}`)]).catch(() => {});
      await pool.query(`DELETE FROM portal_sessions WHERE user_id = ANY($1)`, [users]).catch(() => {});
      await pool.end();
    }
    delete process.env.EDGECODER_TRUST_FILE;
    delete process.env.EDGECODER_SESSIONS_DIR;
    rmSync(tmp, { recursive: true, force: true });
  });

  /** The account's lists as the web shows them (pages/bot-helpers.ts botAccountRows, pages/sidebar-mode.ts codeNavHtml, the chat index). */
  async function webLists(who = A) {
    const bots = (await web("/portal/api/bots", { as: who })).json;
    const code = (await web("/portal/api/code/machines", { as: who })).json;
    const chats = (await web("/portal/api/conversations/index", { as: who })).json;
    const bitIds = new Set<string>([...bots.bots.map((b: { id: string }) => b.id), ...bots.desktopBits.map((b: { id: string }) => b.id)]);
    const sessionIds = new Set<string>(code.machines.flatMap((m: { sessions: Array<{ sessionId: string }> }) => m.sessions.map((s) => s.sessionId)));
    return { bots, code, bitIds: [...bitIds].sort(), sessionIds: [...sessionIds].sort(), chatIds: (chats.conversations as Array<{ conversationId: string }>).map((c) => c.conversationId).sort() };
  }

  /** A desktop's lists by the desktop app's own logic: its local bits and sessions, plus the account's others. */
  async function desktopLists(d: Desktop) {
    const bots = await app("/portal/api/bots");
    const code = await app("/portal/api/code/machines");
    const chats = await app("/portal/api/conversations/index");
    const local = d.bots.list().map((b) => b.id);
    const { cloud, remote } = accountBits(bots, new Set(local), d.deviceId);
    const localSessions = new Set(d.hub.list().map((s) => s.id));
    const others = accountSessions(otherMachines(code, d.agentId ?? null, { deviceId: d.deviceId, localSessionIds: localSessions }));
    const visibleLocal = [...localSessions].filter((id) => d.hub.peek(id)?.published || d.hub.peek(id)?.origin === "remote");
    return {
      bitIds: [...new Set([...local, ...cloud.map((b) => b.id), ...remote.map((b) => b.id)])].sort(),
      sessionIds: [...new Set([...visibleLocal, ...others.map((r) => r.session.sessionId)])].sort(),
      ownAsOther: others.filter((r) => localSessions.has(r.session.sessionId)).map((r) => r.session.sessionId),
      chatIds: (chats.conversations as Array<{ conversationId: string }>).map((c) => c.conversationId).sort(),
    };
  }

  it("lists the same bits, chats and Code sessions on the web and both desktops, desktop 1's own included; B sees none of it", async () => {
    const d1 = await desktop("desktop1", { agentId: `agent-desktop1-${RUN}`, oldOwner: `acct-${B.userId}` });
    const d2 = await desktop("desktop2", {});
    // Desktop 1's own items, made before the app said who is signed in: its session carries B (the
    // agent's account, as older apps stamped it), its bit is local, and so is a chat.
    const s1 = d1.hub.create({ projectRoot: d1.root, title: "EdgeCoder Main", client: { clientId: "desktop-chat", kind: "desktop" }, ownerAccount: `acct-${B.userId}` });
    d1.hub.publish(s1.id, true, { clientId: "desktop-chat", kind: "desktop" });
    const s2 = d2.hub.create({ projectRoot: d2.root, title: "Docs pass", client: { clientId: "desktop-chat", kind: "desktop" } });
    d2.hub.publish(s2.id, true, { clientId: "desktop-chat", kind: "desktop" });
    const cyber = d1.bots.create({ name: "Cyber SIMP", role: "Researcher", projectRoot: d1.root });
    const harry = d2.bots.create({ name: "Harry", role: "Lead Dev", projectRoot: d2.root, avatarShape: "hex" as never, color: "#e5484d" });

    // Before the app says who is signed in, the agent's account (B) is this Mac's: the old bug.
    const before = await webLists(B);
    expect(before.sessionIds).toContain(s1.id);

    // Each app says who is signed in (App.svelte: PUT /v1/ide/app/identity).
    for (const d of [d1, d2]) {
      const r = await d.app.inject({ method: "PUT", url: "/v1/ide/app/identity", payload: { portalUrl, token: A.token, accountId: `acct-${A.userId}`, deviceId: d.deviceId, machineName: d.name, ...(d.agentId ? { agentId: d.agentId } : {}) } });
      expect(r.statusCode).toBe(200);
    }
    // Desktop 1's local chat, made before sign-in and never saved again, syncs up when the app starts syncing (chat-cloud.ts).
    const chatId = randomUUID();
    const localChat: Conversation = { id: chatId, title: "New chat", messages: [{ id: `${RUN}-m1`, role: "user", content: "Local question", timestamp: Date.now() }], createdAt: Date.now(), updatedAt: Date.now(), source: "chat" } as Conversation;
    const records = new Map<string, SyncRecord>();
    const cloudChats = new ChatCloud({
      api: {
        push: async (id, body) => {
          const r = await request(`${portalUrl}/portal/api/conversations/${id}/sync`, { method: "PUT", headers: { authorization: `Bearer ${A.token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
          const j = JSON.parse(await r.body.text());
          if (r.statusCode !== 200) throw Object.assign(new Error(`push ${r.statusCode}`), { status: r.statusCode });
          return j;
        },
        index: async () => app("/portal/api/conversations/index"),
        pull: async (id) => app(`/portal/api/conversations/${id}/sync`),
        remove: async () => undefined,
      },
      local: {
        load: async (id) => (id === chatId ? localChat : undefined),
        list: async () => [localChat],
        write: async () => undefined,
        remove: async () => undefined,
        getRecord: async (id) => records.get(id),
        putRecord: async (r) => void records.set(r.id, r),
        removeRecord: async (id) => void records.delete(id),
      },
      queue: { load: () => ({ push: [], remove: [] }), save: () => undefined },
      setTimer: (fn) => setTimeout(fn, 10),
    });
    await cloudChats.start(A.userId);

    // Every client converges on the same lists.
    let w = await webLists();
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      w = await webLists();
      if (w.bitIds.includes(cyber.id) && w.bitIds.includes(harry.id) && w.sessionIds.includes(s1.id) && w.sessionIds.includes(s2.id) && w.chatIds.includes(chatId)) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    expect(w.bitIds).toEqual(expect.arrayContaining([cyber.id, harry.id]));
    expect(w.sessionIds).toEqual(expect.arrayContaining([s1.id, s2.id]));
    expect(w.chatIds).toContain(chatId);
    for (const d of [d1, d2]) {
      const l = await desktopLists(d);
      expect(l.bitIds).toEqual(w.bitIds);
      expect(l.sessionIds).toEqual(w.sessionIds);
      expect(l.chatIds).toEqual(w.chatIds);
      // A Mac never lists its own session as another desktop's ("Waiting for its desktop…").
      expect(l.ownAsOther).toEqual([]);
    }
    // One row per bit, each with its real avatar (never a letter placeholder).
    const bitRows = [...w.bots.bots, ...w.bots.desktopBits];
    expect(bitRows.filter((b: { id: string }) => b.id === cyber.id)).toHaveLength(1);
    for (const b of bitRows) {
      expect(b.avatarShape).toMatch(/^[a-z]+$/);
      expect(b.color).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
    expect(bitRows.find((b: { id: string }) => b.id === harry.id)).toMatchObject({ avatarShape: "hex", color: "#e5484d" });
    // No machine-named rows: the apps appear as machines "app-<device>", the agent enrolled to B not at all.
    expect(w.code.machines.map((m: { agentId: string }) => m.agentId)).not.toContain(`agent-desktop1-${RUN}`);

    // Account B (desktop 1's agent's account) sees none of A's items now.
    const b = await webLists(B);
    for (const id of [cyber.id, harry.id]) expect(b.bitIds).not.toContain(id);
    for (const id of [s1.id, s2.id]) expect(b.sessionIds).not.toContain(id);
    expect(b.chatIds).not.toContain(chatId);
  });

  it("a message from the web reaches desktop 1's bit and its session, and both desktops run at the same time", async () => {
    const [d1, d2] = desktops;
    const s1 = d1.hub.list().find((s) => s.title === "EdgeCoder Main")!;
    const s2 = d2.hub.list().find((s) => s.title === "Docs pass")!;
    const cyber = d1.bots.list().find((b) => b.name === "Cyber SIMP")!;
    const dev = (d: Desktop) => `app-${d.deviceId}`;

    // The web messages desktop 1's bit through the portal's bot routes.
    const sent = await web(`/portal/api/bots/${dev(d1)}/${cyber.id}/commands`, { method: "POST", body: { action: "message", args: { content: "Hello from the web" } } });
    expect(sent.status).toBe(200);
    let state: { status?: string; result?: { status?: string } } = {};
    for (let i = 0; i < 60 && state.result?.status !== "done"; i++) {
      state = (await web(`/portal/api/bots/${dev(d1)}/commands/${sent.json.commandId}`)).json;
      if (state.result?.status !== "done") await new Promise((r) => setTimeout(r, 250));
    }
    expect(state.result?.status).toBe("done");
    expect(d1.bots.messages(cyber.id).some((m) => m.role === "user" && m.content === "Hello from the web")).toBe(true);
    await until(() => d1.runs.includes(cyber.id), 10_000, "the bit's run on desktop 1");

    // The web messages both desktops' sessions at once: each runs its turn, at the same time.
    const send = (d: Desktop, sessionId: string, text: string) => web(`/portal/api/code/${dev(d)}/commands`, { method: "POST", body: { action: "message", sessionId, text } });
    const [c1, c2] = await Promise.all([send(d1, s1.id, "Fix the build"), send(d2, s2.id, "Write the docs")]);
    expect(c1.status).toBe(202);
    expect(c2.status).toBe(202);
    const done = async (id: string) => {
      for (let i = 0; i < 80; i++) {
        const st = (await web(`/portal/api/code/commands/${id}`)).json;
        if (st.status !== "pending") return st;
        await new Promise((r) => setTimeout(r, 250));
      }
      return { status: "timeout" };
    };
    const [r1, r2] = await Promise.all([done(c1.json.commandId), done(c2.json.commandId)]);
    expect(r1.status).toBe("done");
    expect(r2.status).toBe("done");
    let both = false;
    const end = Date.now() + 10_000;
    while (!both && Date.now() < end) {
      const running = [d1.hub.snapshot(s1.id).running, d2.hub.snapshot(s2.id).running];
      if (running[0] && running[1]) both = true;
      const t1 = d1.hub.peek(s1.id)!.transcript.map((e) => e.content).join("\n");
      const t2 = d2.hub.peek(s2.id)!.transcript.map((e) => e.content).join("\n");
      if (t1.includes("desktop1 reply") && t2.includes("desktop2 reply")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await until(() => d1.hub.peek(s1.id)!.transcript.some((e) => e.content.includes("desktop1 reply")), 10_000, "desktop 1's reply");
    await until(() => d2.hub.peek(s2.id)!.transcript.some((e) => e.content.includes("desktop2 reply")), 10_000, "desktop 2's reply");
    expect(d1.hub.peek(s1.id)!.transcript.some((e) => e.content === "Fix the build")).toBe(true);
    expect(d2.hub.peek(s2.id)!.transcript.some((e) => e.content === "Write the docs")).toBe(true);
    expect(both).toBe(true);

    // Account B can't drive A's apps (not its machines), and A's commands are A's only.
    const asB = await web(`/portal/api/code/${dev(d1)}/commands`, { method: "POST", body: { action: "message", sessionId: s1.id, text: "from B" }, as: B });
    expect(asB.status).toBe(403);
    expect((await web(`/portal/api/code/commands/${c1.json.commandId}`, { as: B })).status).toBe(404);
  });
  it("desktop 1's session is in the account: read from the account's copy at once, also while desktop 1 is away, and kept out of the chat lists", async () => {
    const [d1] = desktops;
    const s1 = d1.hub.list().find((s) => s.title === "EdgeCoder Main")!;
    const agentId = `app-${d1.deviceId}`;
    // Its transcript reaches the account (the app relay's session sync, every ~2 s).
    let read: { status: number; json: any } = { status: 0, json: null };
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      read = await web(`/portal/api/code/sessions/${s1.id}/account?agentId=${agentId}`);
      if (read.status === 200 && JSON.stringify(read.json.tail ?? []).includes("desktop1 reply")) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    expect(read.status).toBe(200);
    expect(read.json).toMatchObject({ synced: true, session: { id: s1.id, title: "EdgeCoder Main", accountCopy: true } });
    const contents = (read.json.tail as Array<{ content: string }>).map((m) => m.content);
    expect(contents).toEqual(expect.arrayContaining(["Fix the build"]));
    expect(contents.some((c) => c.includes("desktop1 reply"))).toBe(true);
    // Not a chat: the chat lists leave it out.
    expect((await web("/portal/api/conversations/index")).json.conversations.map((c: { conversationId: string }) => c.conversationId)).not.toContain(s1.id);
    expect((await web("/portal/api/conversations")).json.conversations.map((c: { conversationId: string }) => c.conversationId)).not.toContain(s1.id);
    // Paging back from the account's copy.
    const first = (read.json.tail as Array<{ id: string }>).at(-1)!.id;
    const older = await web(`/portal/api/code/sessions/${s1.id}/account?agentId=${agentId}&beforeId=${encodeURIComponent(first)}&limit=1`);
    expect(older.status).toBe(200);
    expect(older.json.items).toHaveLength(1);
    // Desktop 1 goes away: the same read answers at once from the account.
    d1.relay.stop();
    const t0 = Date.now();
    const away = await web(`/portal/api/code/sessions/${s1.id}/account?agentId=${agentId}`);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(away.status).toBe(200);
    expect((away.json.tail as Array<{ content: string }>).some((m) => m.content.includes("desktop1 reply"))).toBe(true);
    // Account B gets nothing of it.
    expect((await web(`/portal/api/code/sessions/${s1.id}/account?agentId=${agentId}`, { as: B })).status).toBe(404);
  });
});
