import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChatCipher } from "../../src/portal/chat-crypto.js";
import { SYNC_CLOCK_SKEW_MS, clampClientTime } from "../../src/portal/conversation-sync.js";
import { PortalStore } from "../../src/portal/store.js";

// The sync store against a real Postgres (the full portal migration runs first). Set
// PORTAL_SYNC_TEST_DATABASE_URL to run it, e.g. with
//   docker run --rm -e POSTGRES_PASSWORD=pw -p 55439:5432 postgres:16
//   PORTAL_SYNC_TEST_DATABASE_URL=postgres://postgres:pw@127.0.0.1:55439/postgres npx vitest run tests/portal/conversation-sync-store.test.ts

const url = process.env.PORTAL_SYNC_TEST_DATABASE_URL;
// Message ids are global: a run of its own keeps reruns against one database apart.
const RUN = randomUUID().slice(0, 8);
const k = (id: string) => `${RUN}-${id}`;

describe("clampClientTime", () => {
  it("a client clock far ahead can't win every later write", () => {
    expect(clampClientTime(10_000_000, 1_000)).toBe(1_000 + SYNC_CLOCK_SKEW_MS);
    expect(clampClientTime(500.7, 1_000)).toBe(500);
    expect(clampClientTime(-5, 1_000)).toBe(0);
  });
});

describe.skipIf(!url)("ConversationSyncStore (Postgres)", () => {
  let pool: Pool;
  let store: PortalStore;
  beforeAll(async () => {
    pool = new Pool({ connectionString: url });
    store = new PortalStore(pool, new ChatCipher(randomBytes(32), () => {}));
    await store.migrate();
    // Twice: the migration is idempotent.
    await store.migrate();
  });
  afterAll(async () => {
    await pool?.end();
  });

  const m = (id: string, content: string, updatedAtMs: number, extra?: Record<string, unknown>, createdAtMs = 1_000) =>
    ({ messageId: id, role: "assistant" as const, content, createdAtMs, updatedAtMs, ...(extra ? { extra } : {}) });

  it("creates on first sync, upserts by id, newer write wins, sealed at rest", async () => {
    const id = randomUUID();
    const s = store.conversationSync;
    const r1 = await s.sync({ conversationId: id, userId: k("alice"), source: "editor", title: "Fix build", meta: { projectRoot: "/p/site" }, messages: [
      { messageId: k("u-0000001"), role: "user", content: "Fix the build", createdAtMs: 900, updatedAtMs: 900 },
      { ...m(k("a-0000001"), "Checking", 1_000, { toolEvents: [{ type: "tool_call", tool: "run_command" }] }), inProgress: true },
    ] }, 10_000);
    expect(r1).toMatchObject({ ok: true, created: true, applied: [k("u-0000001"), k("a-0000001")] });
    // The turn ended: same id, newer.
    const r2 = await s.sync({ conversationId: id, userId: k("alice"), source: "editor", messages: [m(k("a-0000001"), "Checking. Done.", 2_000)] }, 11_000);
    expect(r2).toMatchObject({ ok: true, created: false, applied: [k("a-0000001")] });
    // An older write (a slow retry) doesn't undo it.
    const r3 = await s.sync({ conversationId: id, userId: k("alice"), source: "editor", messages: [m(k("a-0000001"), "Checking", 1_500)] }, 12_000);
    expect(r3).toMatchObject({ ok: true, applied: [], skipped: [k("a-0000001")] });

    const page = await s.pull(k("alice"), id);
    expect(page!.conversation).toMatchObject({ title: "Fix build", source: "editor", meta: { projectRoot: "/p/site" }, updatedAtMs: 11_000 });
    expect(page!.messages.map((x) => [x.messageId, x.content, x.inProgress])).toEqual([[k("u-0000001"), "Fix the build", false], [k("a-0000001"), "Checking. Done.", false]]);
    expect(page!.messages[1].extra).toBeNull();

    const raw = await pool.query(`SELECT content FROM portal_messages WHERE conversation_id = $1`, [id]);
    for (const row of raw.rows) expect(String(row.content).startsWith("enc:v1:")).toBe(true);
    // The web reader still reads it.
    expect((await store.getConversationMessages(id, 500)).map((x) => x.content)).toEqual(["Fix the build", "Checking. Done."]);
  });

  it("keeps accounts apart: another account's conversation and message ids are not touched", async () => {
    const id = randomUUID();
    const s = store.conversationSync;
    await s.sync({ conversationId: id, userId: k("alice"), source: "chat", messages: [m(k("shared-msg-1"), "alice's", 1_000)] }, 5_000);
    expect(await s.sync({ conversationId: id, userId: k("mallory"), source: "chat", messages: [m(k("x-0000001"), "hi", 1_000)] }, 6_000)).toEqual({ ok: false, error: "not_found" });
    expect(await s.pull(k("mallory"), id)).toBeNull();
    // Mallory's own chat can't take over alice's message id either.
    const other = randomUUID();
    expect(await s.sync({ conversationId: other, userId: k("mallory"), source: "chat", messages: [m(k("shared-msg-1"), "overwritten", 9_000)] }, 6_000)).toMatchObject({ ok: true, skipped: [k("shared-msg-1")] });
    expect((await s.pull(k("alice"), id))!.messages[0].content).toBe("alice's");
    expect((await s.index(k("mallory"))).conversations.map((c) => c.conversationId)).toEqual([other]);
  });

  it("pages a long chat by (created time, id)", async () => {
    const id = randomUUID();
    const s = store.conversationSync;
    const msgs = Array.from({ length: 7 }, (_, i) => m(k(`p-${String(i).padStart(7, "0")}`), `m${i}`, 1_000 + i, undefined, 1_000 + i));
    await s.sync({ conversationId: id, userId: k("bob"), source: "chat", messages: msgs }, 5_000);
    const first = await s.pull(k("bob"), id, undefined, 3);
    expect(first!.messages.map((x) => x.content)).toEqual(["m0", "m1", "m2"]);
    const second = await s.pull(k("bob"), id, first!.next!, 3);
    expect(second!.messages.map((x) => x.content)).toEqual(["m3", "m4", "m5"]);
    const third = await s.pull(k("bob"), id, second!.next!, 3);
    expect(third!.messages.map((x) => x.content)).toEqual(["m6"]);
    expect(third!.next).toBeNull();
  });

  it("tool events round-trip; deleting the conversation removes its messages", async () => {
    const id = randomUUID();
    const s = store.conversationSync;
    await s.sync({ conversationId: id, userId: k("carol"), source: "editor", messages: [m(k("t-0000001"), "ran it", 1_000, { toolEvents: [{ type: "shell_output", stdout: "ok" }], turnId: "t1" })] }, 5_000);
    expect((await s.pull(k("carol"), id))!.messages[0].extra).toEqual({ toolEvents: [{ type: "shell_output", stdout: "ok" }], turnId: "t1" });
    await store.deleteConversation(id);
    expect(await s.pull(k("carol"), id)).toBeNull();
    expect((await pool.query(`SELECT 1 FROM portal_messages WHERE conversation_id = $1`, [id])).rowCount).toBe(0);
  });

  it("chats synced from the desktop are never in the shared-for-improvement feed", async () => {
    await pool.query(
      `INSERT INTO portal_users (user_id, email, password_hash, email_verified, created_at_ms, share_chat_for_improvement)
       VALUES ('dave', 'dave@example.org', 'x', true, 1, true) ON CONFLICT DO NOTHING`,
    ).catch(() => undefined);
    const id = randomUUID();
    await store.conversationSync.sync({ conversationId: id, userId: "dave", source: "editor", messages: [m(k("d-0000001"), "secret code", 1_000)] }, 5_000);
    const { messages } = await store.listSharedChatMessages({ limit: 5000 });
    expect(messages.some((x) => x.conversationId === id)).toBe(false);
  });

  it("latest reads only the newest messages (a long session with big tool events opens fast), pages back with `earlier`", async () => {
    const id = randomUUID();
    const s = store.conversationSync;
    const big = { steps: Array.from({ length: 40 }, (_, i) => ({ tool: "run_shell", detail: `step ${i} `.repeat(200) })) };
    for (let b = 0; b < 20; b++) {
      await s.sync({ conversationId: id, userId: k("erin"), source: "editor", messages: Array.from({ length: 100 }, (_, i) => {
        const n = b * 100 + i;
        return { messageId: k(`l-${String(n).padStart(6, "0")}`), role: (n % 2 ? "assistant" : "user") as "assistant" | "user", content: `message ${n} `.repeat(50), createdAtMs: 1_000 + n, updatedAtMs: 1_000 + n, extra: big };
      }) }, 10_000);
    }
    const t0 = performance.now();
    const page = await s.latest(k("erin"), id, 12);
    const ms = performance.now() - t0;
    expect(page!.messages.map((x) => x.messageId)).toEqual(Array.from({ length: 12 }, (_, i) => k(`l-${String(1988 + i).padStart(6, "0")}`)));
    expect(page!.messages[11].extra).toEqual(big);
    expect(page!.earlier).toEqual({ createdAtMs: 1_000 + 1988, messageId: k("l-001988") });
    const older = await s.latest(k("erin"), id, 3, page!.earlier!);
    expect(older!.messages.map((x) => x.messageId)).toEqual([k("l-001985"), k("l-001986"), k("l-001987")]);
    expect((await s.latest(k("erin"), id, 5, { createdAtMs: 1_002, messageId: k("l-000002") }))!).toMatchObject({ earlier: null });
    // Another account: nothing.
    expect(await s.latest(k("mallory"), id, 12)).toBeNull();
    // Reading every page (what the account's copy did before) is far slower than the newest few.
    const t1 = performance.now();
    let after: { createdAtMs: number; messageId: string } | undefined;
    for (;;) {
      const p = await s.pull(k("erin"), id, after);
      if (!p?.next) break;
      after = p.next;
    }
    const all = performance.now() - t1;
    console.log(`latest(12): ${ms.toFixed(0)} ms; every page: ${all.toFixed(0)} ms`);
    expect(ms).toBeLessThan(all);
    expect(ms).toBeLessThan(500);
  });
});
