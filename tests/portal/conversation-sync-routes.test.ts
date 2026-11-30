import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerConversationRoutes, SYNC_META_MAX_CHARS } from "../../src/portal/routes/conversations.js";
import { SYNC_BATCH_MAX, SYNC_EXTRA_MAX_CHARS, SYNC_MESSAGE_MAX_CHARS } from "../../src/portal/conversation-sync.js";

// Desktop chat sync routes (site-docs/guide/ide-integration.md, "Where chats are kept"): signed-in only, the caller's own account only,
// bounded batches and payloads.

const CONV = "0b6f6c2e-6a1e-4d55-9b1e-1f7f0f9c0a11";
const msg = (id: string, extra?: Record<string, unknown>) => ({
  messageId: id, role: "assistant" as const, content: "hi", createdAtMs: 1, updatedAtMs: 2, ...(extra ? { extra } : {}),
});

function syncApp(userId: string | null = "u1") {
  const conversationSync = {
    sync: vi.fn(async (input: { conversationId: string; userId: string; messages: Array<{ messageId: string }> }) =>
      input.conversationId === "owned-by-someone-else" ? { ok: false as const, error: "not_found" as const } : { ok: true as const, created: true, applied: input.messages.map((m) => m.messageId), skipped: [], updatedAtMs: 99 }),
    index: vi.fn(async () => ({ conversations: [{ conversationId: CONV, title: "t", source: "editor", createdAtMs: 1, updatedAtMs: 2 }], complete: true })),
    pull: vi.fn(async (uid: string, id: string) => (uid === "u1" && id === CONV ? { conversation: { conversationId: CONV }, messages: [], next: null } : null)),
  };
  const app = Fastify();
  registerConversationRoutes(app, { store: { conversationSync } as never, getCurrentUser: async () => (userId ? { userId } : null) });
  return { app, conversationSync };
}

describe("PUT /portal/api/conversations/:id/sync", () => {
  it("upserts for the signed-in account", async () => {
    const { app, conversationSync } = syncApp();
    const res = await app.inject({ method: "PUT", url: `/portal/api/conversations/${CONV}/sync`, payload: { source: "editor", title: "Fix build", messages: [msg("m1aaaaaa", { toolEvents: [] })] } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, applied: ["m1aaaaaa"] });
    expect(conversationSync.sync).toHaveBeenCalledWith(expect.objectContaining({ conversationId: CONV, userId: "u1", source: "editor", title: "Fix build" }));
  });

  it("needs a session", async () => {
    const { app, conversationSync } = syncApp(null);
    const res = await app.inject({ method: "PUT", url: `/portal/api/conversations/${CONV}/sync`, payload: { source: "chat", messages: [] } });
    expect(res.statusCode).toBe(401);
    expect(conversationSync.sync).not.toHaveBeenCalled();
  });

  it("another account's conversation is not found", async () => {
    const { app } = syncApp();
    const res = await app.inject({ method: "PUT", url: "/portal/api/conversations/owned-by-someone-else/sync", payload: { source: "chat", messages: [] } });
    expect(res.statusCode).toBe(404);
  });

  it("refuses bad ids, sources and roles", async () => {
    const { app, conversationSync } = syncApp();
    const bad = async (url: string, payload: unknown) => (await app.inject({ method: "PUT", url, payload: payload as object })).statusCode;
    expect(await bad("/portal/api/conversations/a%20b/sync", { source: "chat", messages: [] })).toBe(400);
    expect(await bad(`/portal/api/conversations/${CONV}/sync`, { source: "web", messages: [] })).toBe(400);
    expect(await bad(`/portal/api/conversations/${CONV}/sync`, { source: "chat", messages: [{ ...msg("m1aaaaaa"), role: "tool" }] })).toBe(400);
    expect(conversationSync.sync).not.toHaveBeenCalled();
  });

  it("bounds the batch, the content, the tool events and the meta", async () => {
    const { app, conversationSync } = syncApp();
    const put = (payload: unknown) => app.inject({ method: "PUT", url: `/portal/api/conversations/${CONV}/sync`, payload: payload as object });
    const many = Array.from({ length: SYNC_BATCH_MAX + 1 }, (_, i) => msg(`m${String(i).padStart(8, "0")}`));
    expect((await put({ source: "chat", messages: many })).statusCode).toBe(413);
    expect((await put({ source: "chat", messages: [{ ...msg("m1aaaaaa"), content: "x".repeat(SYNC_MESSAGE_MAX_CHARS + 1) }] })).statusCode).toBe(413);
    expect((await put({ source: "chat", messages: [msg("m1aaaaaa", { toolEvents: ["y".repeat(SYNC_EXTRA_MAX_CHARS)] })] })).statusCode).toBe(413);
    expect((await put({ source: "chat", meta: { projectRoot: "z".repeat(SYNC_META_MAX_CHARS) }, messages: [] })).statusCode).toBe(413);
    expect(conversationSync.sync).not.toHaveBeenCalled();
  });

  it("takes a batch of tool events over the default 1 MiB body limit", async () => {
    const { app } = syncApp();
    const big = Array.from({ length: 10 }, (_, i) => msg(`m${String(i).padStart(8, "0")}`, { toolEvents: ["o".repeat(150_000)] }));
    const res = await app.inject({ method: "PUT", url: `/portal/api/conversations/${CONV}/sync`, payload: { source: "editor", messages: big } });
    expect(res.statusCode).toBe(200);
  });
});

describe("GET /portal/api/conversations/index and /:id/sync", () => {
  it("lists the signed-in account's conversations", async () => {
    const { app, conversationSync } = syncApp();
    const res = await app.inject({ method: "GET", url: "/portal/api/conversations/index" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ complete: true, conversations: [{ conversationId: CONV, source: "editor" }] });
    expect(conversationSync.index).toHaveBeenCalledWith("u1");
  });

  it("pulls only the caller's own conversation, with a keyset cursor", async () => {
    const { app, conversationSync } = syncApp();
    expect((await app.inject({ method: "GET", url: `/portal/api/conversations/${CONV}/sync?afterMs=5&afterId=m1aaaaaa` })).statusCode).toBe(200);
    expect(conversationSync.pull).toHaveBeenCalledWith("u1", CONV, { createdAtMs: 5, messageId: "m1aaaaaa" });
    expect((await app.inject({ method: "GET", url: "/portal/api/conversations/someone-elses-chat/sync" })).statusCode).toBe(404);
  });

  it("needs a session", async () => {
    const { app } = syncApp(null);
    expect((await app.inject({ method: "GET", url: "/portal/api/conversations/index" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: `/portal/api/conversations/${CONV}/sync` })).statusCode).toBe(401);
  });
});
