import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerShareInboxRoutes } from "../../src/portal/routes/share-inbox.js";
import { CHAT_MESSAGE_MAX_CHARS } from "../../src/portal/routes/chat.js";
import { ChatCipher } from "../../src/portal/chat-crypto.js";
import { USER_DELETE_PLAN } from "../../src/portal/account-admin.js";
import {
  SHARE_INBOX_KEY_PREFIX, SHARE_INBOX_MAX_ATTACHMENTS, SHARE_INBOX_MAX_ITEMS, SHARE_INBOX_TEXT_MAX_CHARS, SHARE_INBOX_TTL_MS,
} from "../../src/portal/share-inbox.js";
import { memoryKeyedRows } from "./fixtures/account-security-memory.js";

// The iOS share inbox (src/portal/share-inbox.ts): signed-in only, each account sees only its own
// items, bounded like one chat message, sealed at rest, gone after 7 days.

const KEY = Buffer.alloc(32, 9);

function inboxApp(opts: { cipher?: ChatCipher } = {}) {
  const kv = memoryKeyedRows();
  const clock = { now: Date.UTC(2026, 10, 30, 12, 0, 0) };
  const app = Fastify();
  // The user comes from a Bearer token here (the share extension) or a session cookie (the app).
  const getCurrentUser = async (req: { headers: Record<string, unknown> }) => {
    const auth = String(req.headers.authorization ?? "");
    return auth.startsWith("Bearer ") ? { userId: auth.slice(7) } : null;
  };
  registerShareInboxRoutes(app, { store: kv.store as never, getCurrentUser, cipher: opts.cipher ?? new ChatCipher(KEY, () => {}), now: () => clock.now });
  const as = (userId: string | null) => ({
    get: () => app.inject({ method: "GET", url: "/portal/api/share-inbox", headers: userId ? { authorization: `Bearer ${userId}` } : {} }),
    post: (payload: unknown) => app.inject({ method: "POST", url: "/portal/api/share-inbox", headers: userId ? { authorization: `Bearer ${userId}` } : {}, payload: payload as object }),
    del: (id: string) => app.inject({ method: "DELETE", url: `/portal/api/share-inbox/${id}`, headers: userId ? { authorization: `Bearer ${userId}` } : {} }),
  });
  return { app, kv, clock, as };
}

const pdf = { name: "report.pdf", size: 11_000, kind: "pdf", text: "Quarterly numbers", note: "Text from the PDF" };

describe("/portal/api/share-inbox", () => {
  it("needs a signed-in account", async () => {
    const { as } = inboxApp();
    expect((await as(null).get()).statusCode).toBe(401);
    expect((await as(null).post({ note: "hi" })).statusCode).toBe(401);
    expect((await as(null).del("0b6f6c2e-6a1e")).statusCode).toBe(401);
  });

  it("keeps a share until the app takes it, oldest first", async () => {
    const { as, clock } = inboxApp();
    const first = await as("u1").post({ chatId: "chat-12345678", note: "What's this?", attachments: [pdf] });
    expect(first.statusCode).toBe(201);
    clock.now += 1000;
    const second = await as("u1").post({ chatId: null, note: "", attachments: [{ name: "a.png", size: 5, kind: "image" }] });
    expect(second.statusCode).toBe(201);
    const items = (await as("u1").get()).json().items;
    expect(items.map((i: { id: string }) => i.id)).toEqual([first.json().id, second.json().id]);
    expect(items[0]).toMatchObject({ chatId: "chat-12345678", note: "What's this?", attachments: [pdf] });
    expect(items[1]).toMatchObject({ chatId: null, note: "" });

    const del = await as("u1").del(first.json().id);
    expect(del.json()).toEqual({ ok: true, removed: true });
    expect((await as("u1").get()).json().items).toHaveLength(1);
    expect((await as("u1").del(first.json().id)).json()).toEqual({ ok: true, removed: false });
  });

  it("each account sees and deletes only its own", async () => {
    const { as } = inboxApp();
    const mine = (await as("u1").post({ note: "mine" })).json().id;
    expect((await as("u2").get()).json().items).toEqual([]);
    expect((await as("u2").del(mine)).json()).toEqual({ ok: true, removed: false });
    expect((await as("u1").get()).json().items).toHaveLength(1);
  });

  it("is sealed at rest, bound to the account", async () => {
    const { as, kv } = inboxApp();
    await as("u1").post({ note: "secret plans", attachments: [pdf] });
    const row = kv.rows.get(`${SHARE_INBOX_KEY_PREFIX}u1`);
    expect(row?.json).toBeDefined();
    expect(row!.json).not.toContain("secret plans");
    expect(row!.json).not.toContain("Quarterly");
    // The row copied onto another account doesn't open there.
    kv.rows.set(`${SHARE_INBOX_KEY_PREFIX}u2`, { ...row! });
    expect((await as("u2").get()).json().items).toEqual([]);
  });

  it("bounds the text like one chat message", async () => {
    const { as } = inboxApp();
    expect(SHARE_INBOX_TEXT_MAX_CHARS).toBe(CHAT_MESSAGE_MAX_CHARS);
    const half = "x".repeat(SHARE_INBOX_TEXT_MAX_CHARS / 2);
    expect((await as("u1").post({ note: half, attachments: [{ ...pdf, text: half }] })).statusCode).toBe(201);
    const over = await as("u1").post({ note: half, attachments: [{ ...pdf, text: half + "y" }] });
    expect(over.statusCode).toBe(413);
    expect(over.json()).toEqual({ error: "message_too_long", maxChars: SHARE_INBOX_TEXT_MAX_CHARS });
    // UTF-16 code units, like JavaScript's length and the app's count.
    expect((await as("u1").post({ note: "😀".repeat(SHARE_INBOX_TEXT_MAX_CHARS / 2 + 1) })).statusCode).toBe(413);
  });

  it("refuses empty shares, bad ids, too many files and bad files", async () => {
    const { as } = inboxApp();
    expect((await as("u1").post({ note: "  " })).json()).toEqual({ error: "empty_share" });
    expect((await as("u1").post({ chatId: "../x", note: "hi" })).statusCode).toBe(400);
    const many = Array.from({ length: SHARE_INBOX_MAX_ATTACHMENTS + 1 }, (_, i) => ({ name: `f${i}.txt`, size: 1, kind: "text", text: "a" }));
    expect((await as("u1").post({ note: "", attachments: many })).json()).toEqual({ error: "too_many_attachments", maxAttachments: SHARE_INBOX_MAX_ATTACHMENTS });
    expect((await as("u1").post({ attachments: [{ name: "a", size: 1, kind: "exe" }] })).statusCode).toBe(400);
    expect((await as("u1").post({ attachments: [{ name: "a\nb", size: 1, kind: "text" }] })).statusCode).toBe(400);
    expect((await as("u1").post({ attachments: [{ name: "x".repeat(256), size: 1, kind: "text" }] })).statusCode).toBe(400);
    expect((await as("u1").post({ attachments: [{ name: "a", size: -1, kind: "text" }] })).statusCode).toBe(400);
    expect((await as("u1").del("a b")).statusCode).toBe(400);
    expect((await as("u1").get()).json().items).toEqual([]);
  });

  it("caps the items an account can have waiting", async () => {
    const { as } = inboxApp();
    for (let i = 0; i < SHARE_INBOX_MAX_ITEMS; i++) expect((await as("u1").post({ note: `n${i}` })).statusCode).toBe(201);
    const full = await as("u1").post({ note: "one more" });
    expect(full.statusCode).toBe(409);
    expect(full.json()).toEqual({ error: "inbox_full", maxItems: SHARE_INBOX_MAX_ITEMS });
    // Another account is not affected.
    expect((await as("u2").post({ note: "fine" })).statusCode).toBe(201);
  });

  it("drops items after 7 days", async () => {
    const { as, clock } = inboxApp();
    const old = (await as("u1").post({ note: "old" })).json().id;
    clock.now += SHARE_INBOX_TTL_MS - 1000;
    await as("u1").post({ note: "new" });
    clock.now += 2000;
    const items = (await as("u1").get()).json().items;
    expect(items.map((i: { note: string }) => i.note)).toEqual(["new"]);
    expect((await as("u1").del(old)).json()).toEqual({ ok: true, removed: false });
  });

  it("works without the chat key (plaintext, like chats in local dev)", async () => {
    const { as } = inboxApp({ cipher: new ChatCipher(null, () => {}) });
    await as("u1").post({ note: "dev" });
    expect((await as("u1").get()).json().items[0].note).toBe("dev");
  });

  it("an account delete removes the inbox row", () => {
    expect(USER_DELETE_PLAN).toContainEqual({ table: "portal_onboarding", column: "user_id", by: "userId", keyPrefix: SHARE_INBOX_KEY_PREFIX });
  });
});
