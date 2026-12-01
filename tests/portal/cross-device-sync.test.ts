import { randomBytes, randomUUID } from "node:crypto";
import Fastify from "fastify";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChatCipher } from "../../src/portal/chat-crypto.js";
import { PortalStore } from "../../src/portal/store.js";
import { registerConversationRoutes } from "../../src/portal/routes/conversations.js";
import { registerBotRoutes } from "../../src/portal/routes/bots.js";

/*
 * One account, three apps, the portal's real routes and store (owner, 2026-12-01: "Chats and bits
 * are still not in sync across web, desktop, apps"). Each direction as the apps call it:
 *   web     GET/POST/PATCH/DELETE /portal/api/conversations (src/portal/pages/chat.ts) + the chat API's messages
 *   Mac     GET /portal/api/conversations/index, GET|PUT /:id/sync (desktop/src/lib/chat-cloud.ts), PUT /portal/api/bots/desktop
 *   iPhone  the same sync routes (ios ConversationSync.swift), GET /portal/api/bots (ios AccountBits.swift)
 * A real Postgres: TEST_DATABASE_URL (CI's credits-pg job) or PORTAL_SYNC_TEST_DATABASE_URL, e.g.
 *   docker run --rm -e POSTGRES_PASSWORD=pw -p 55439:5432 postgres:16
 *   TEST_DATABASE_URL=postgres://postgres:pw@127.0.0.1:55439/postgres npx vitest run tests/portal/cross-device-sync.test.ts
 */
const url = process.env.TEST_DATABASE_URL ?? process.env.PORTAL_SYNC_TEST_DATABASE_URL;
const RUN = randomUUID().slice(0, 8);

describe.skipIf(!url)("chats and bits across the web, the Mac and the iPhone (Postgres)", () => {
  let pool: Pool;
  let store: PortalStore;
  let app: ReturnType<typeof Fastify>;
  const me = `sync-me-${RUN}`;
  const other = `sync-other-${RUN}`;
  const as = (user: string) => ({ "x-test-user": user });

  beforeAll(async () => {
    pool = new Pool({ connectionString: url });
    store = new PortalStore(pool, new ChatCipher(randomBytes(32), () => {}));
    await store.migrate();
    app = Fastify();
    const getCurrentUser = async (req: { headers: Record<string, unknown> }) => (req.headers["x-test-user"] ? { userId: String(req.headers["x-test-user"]) } : null);
    registerConversationRoutes(app, { store, getCurrentUser });
    registerBotRoutes(app, {
      PORTAL_SERVICE_TOKEN: "svc",
      EXTERNAL_HTTP_TIMEOUT_MS: 1000,
      discoverCoordinatorUrlsForPortal: async () => [],
      getCurrentUser,
      store: Object.assign(Object.create(store), { listNodesByOwner: async () => [] }) as never,
      pendingSweepMs: 0,
    });
    await app.ready();
  });
  afterAll(async () => {
    await app?.close();
    if (pool) {
      await pool.query(`DELETE FROM portal_messages WHERE conversation_id IN (SELECT conversation_id FROM portal_conversations WHERE user_id = ANY($1))`, [[me, other]]);
      await pool.query(`DELETE FROM portal_conversations WHERE user_id = ANY($1)`, [[me, other]]);
      await pool.query(`DELETE FROM portal_onboarding WHERE key = ANY($1)`, [[`desktopbits:${me}`, `desktopbits:${other}`]]).catch(() => {});
      await pool.end();
    }
  });

  const webList = async (archived = false) => (await app.inject({ url: `/portal/api/conversations${archived ? "?archived=1" : ""}`, headers: as(me) })).json().conversations as Array<{ conversationId: string; title: string; source: string | null }>;
  const index = async (user = me) => (await app.inject({ url: "/portal/api/conversations/index", headers: as(user) })).json().conversations as Array<{ conversationId: string; title: string; source: string | null; updatedAtMs: number; archivedAtMs?: number }>;
  const pull = async (id: string) => (await app.inject({ url: `/portal/api/conversations/${id}/sync`, headers: as(me) })).json();
  const push = (id: string, body: unknown, user = me) => app.inject({ method: "PUT", url: `/portal/api/conversations/${id}/sync`, headers: as(user), payload: body as object });
  const msg = (id: string, content: string, role = "user", t = Date.now()) => ({ messageId: `${RUN}-${id}`, role, content, createdAtMs: t, updatedAtMs: t });

  it("a chat made on the web is in the index the Mac and the iPhone pull (no source), with its messages", async () => {
    const created = await app.inject({ method: "POST", url: "/portal/api/conversations", headers: as(me), payload: { title: "On this BTIG proposal" } });
    const id = created.json().conversationId as string;
    // The web chat API writes the turn (routes/chat.ts addMessage).
    await store.addMessage({ messageId: randomUUID(), conversationId: id, role: "user", content: "Summarize it" });
    const head = (await index()).find((h) => h.conversationId === id);
    expect(head).toMatchObject({ title: "On this BTIG proposal", source: null });
    const page = await pull(id);
    expect(page.messages.map((m: { content: string }) => m.content)).toEqual(["Summarize it"]);

    // Continued on the Mac or the iPhone: the same chat (no copy), still on the web's list.
    expect((await push(id, { source: "chat", messages: [msg("w-reply", "Here is the summary.", "assistant")] })).statusCode).toBe(200);
    expect((await pull(id)).messages.map((m: { content: string }) => m.content)).toEqual(["Summarize it", "Here is the summary."]);
    expect((await webList()).filter((c) => c.conversationId === id)).toHaveLength(1);
  });

  it("a chat made on the Mac and one made on the iPhone show on the web and in the other app's index", async () => {
    const mac = randomUUID();
    const phone = randomUUID();
    expect((await push(mac, { source: "chat", title: "Fix the build", createdAtMs: Date.now(), messages: [msg("mac-1", "Why does it fail?")] })).statusCode).toBe(200);
    expect((await push(phone, { source: "chat", title: "Plan the week", createdAtMs: Date.now(), messages: [msg("phone-1", "Monday?")] })).statusCode).toBe(200);
    const web = await webList();
    expect(web.find((c) => c.conversationId === mac)).toMatchObject({ title: "Fix the build", source: "chat" });
    expect(web.find((c) => c.conversationId === phone)).toMatchObject({ title: "Plan the week", source: "chat" });
    const ids = (await index()).map((h) => h.conversationId);
    expect(ids).toEqual(expect.arrayContaining([mac, phone]));
    // A Code chat syncs too but stays out of the web's Chat list (the page filters source "editor").
    const code = randomUUID();
    await push(code, { source: "editor", title: "Refactor", messages: [msg("code-1", "go")] });
    expect((await index()).find((h) => h.conversationId === code)?.source).toBe("editor");
  });

  it("rename and archive in one app show in the others; delete removes it everywhere; another account sees none of it", async () => {
    const id = randomUUID();
    await push(id, { source: "chat", title: "Old plan", messages: [msg("arch-1", "hi")] });
    const before = (await index()).find((h) => h.conversationId === id)!;
    await new Promise((r) => setTimeout(r, 5));
    expect((await app.inject({ method: "PATCH", url: `/portal/api/conversations/${id}`, headers: as(me), payload: { title: "Older plan" } })).statusCode).toBe(200);
    const renamed = (await index()).find((h) => h.conversationId === id)!;
    expect(renamed.title).toBe("Older plan");
    // A rename moves the chat's time, so the Mac's pull (it skips chats it has seen at that time) picks it up.
    expect(renamed.updatedAtMs).toBeGreaterThan(before.updatedAtMs);

    expect((await app.inject({ method: "PATCH", url: `/portal/api/conversations/${id}`, headers: as(me), payload: { archived: true } })).statusCode).toBe(200);
    expect((await index()).find((h) => h.conversationId === id)?.archivedAtMs).toEqual(expect.any(Number));
    expect((await webList()).some((c) => c.conversationId === id)).toBe(false);
    expect((await webList(true)).some((c) => c.conversationId === id)).toBe(true);
    await app.inject({ method: "PATCH", url: `/portal/api/conversations/${id}`, headers: as(me), payload: { archived: false } });
    expect((await index()).find((h) => h.conversationId === id)?.archivedAtMs).toBeUndefined();

    expect((await index(other)).some((h) => h.conversationId === id)).toBe(false);
    expect((await push(id, { source: "chat", messages: [msg("arch-x", "mine now")] }, other)).statusCode).toBe(404);

    expect((await app.inject({ method: "DELETE", url: `/portal/api/conversations/${id}`, headers: as(me) })).statusCode).toBe(200);
    expect((await index()).some((h) => h.conversationId === id)).toBe(false);
  });

  it("a bit on the Mac is listed for the web and the iPhone as On <Mac>; not for another account", async () => {
    const put = await app.inject({ method: "PUT", url: "/portal/api/bots/desktop", headers: as(me), payload: { deviceId: `dev-${RUN}`, machineName: "Mac Studio", bits: [{ id: "harry", name: "Harry", role: "Developer", status: "paused", statusLine: "Paused · Stopped after 40 steps", atMs: Date.now() }] } });
    expect(put.statusCode).toBe(200);
    const mine = (await app.inject({ url: "/portal/api/bots", headers: as(me) })).json();
    expect(mine.desktopBits).toEqual([expect.objectContaining({ id: "harry", name: "Harry", machineName: "Mac Studio", statusLine: "Paused · Stopped after 40 steps" })]);
    expect((await app.inject({ url: "/portal/api/bots", headers: as(other) })).json().desktopBits).toEqual([]);
  });
});
