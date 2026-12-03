// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { PortalRouteDeps } from "./deps.js";
import {
  SYNC_BATCH_MAX, SYNC_BODY_LIMIT_BYTES, SYNC_CONVERSATION_MAX_MESSAGES, SYNC_EXTRA_MAX_CHARS, SYNC_MESSAGE_MAX_CHARS,
} from "../conversation-sync.js";
import { fieldEnvelope, messageEnvelope } from "../chat-e2e.js";

/** Longest conversation title, in characters. */
export const CONVERSATION_TITLE_MAX_CHARS = 200;
/** GET .../messages returns at most this many of the latest messages. */
export const CONVERSATION_MESSAGES_PAGE = 500;
/** A synced chat's project and mode (JSON), in characters. */
export const SYNC_META_MAX_CHARS = 8_000;

/** Ids the desktop makes (UUIDs) and the portal's own. */
const SYNC_ID = /^[A-Za-z0-9_-]{8,64}$/;
const syncMessage = z.object({
  messageId: z.string().regex(SYNC_ID),
  role: z.enum(["user", "assistant", "system"]),
  content: z.string().max(SYNC_MESSAGE_MAX_CHARS),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
  inProgress: z.boolean().optional(),
  extra: z.record(z.string(), z.unknown()).nullable().optional(),
  /** End-to-end encrypted (docs/chat-e2e.md): content "" and no extra; stored without being opened. */
  e2e: messageEnvelope.optional(),
}).refine((m) => !m.e2e || (m.content === "" && !m.extra), { message: "e2e_with_plaintext" });
const syncBody = z.object({
  title: z.string().min(1).max(CONVERSATION_TITLE_MAX_CHARS).optional(),
  source: z.enum(["chat", "editor"]),
  createdAtMs: z.number().int().nonnegative().optional(),
  meta: z.record(z.string(), z.unknown()).nullable().optional(),
  e2eTitle: fieldEnvelope.optional(),
  e2eMeta: fieldEnvelope.nullable().optional(),
  /** A Code session's account copy whose meta is sealed (the portal can't see `meta.codeSession`): listed with the sessions. */
  codeSession: z.literal(true).optional(),
  messages: z.array(syncMessage).max(SYNC_BATCH_MAX),
}).refine((b) => !(b.e2eTitle && b.title !== undefined) && !(b.e2eMeta !== undefined && b.meta !== undefined), { message: "e2e_with_plaintext" });

/** #16: chat conversation CRUD (/portal/api/conversations). Moved unchanged from server.ts. */
export function registerConversationRoutes(app: FastifyInstance, { store, getCurrentUser }: PortalRouteDeps): void {
  app.get("/portal/api/conversations", async (req, reply) => {
    if (!store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await getCurrentUser(req as any);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const { archived } = (req.query ?? {}) as { archived?: string };
    const conversations = await store.listConversations(user.userId, 50, { archived: archived === "1" || archived === "true", chatsOnly: true });
    return reply.send({ conversations });
  });

  app.post("/portal/api/conversations", async (req, reply) => {
    if (!store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await getCurrentUser(req as any);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const parsed = z.object({ title: z.string().max(CONVERSATION_TITLE_MAX_CHARS).optional() }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_title", maxChars: CONVERSATION_TITLE_MAX_CHARS });
    const body = parsed.data;
    const conversationId = randomUUID();
    await store.createConversation({ conversationId, userId: user.userId, title: body.title });
    return reply.send({ conversationId });
  });

  app.get("/portal/api/conversations/:id/messages", async (req, reply) => {
    if (!store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await getCurrentUser(req as any);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const { id } = req.params as { id: string };
    if ((await store.getConversationOwner(id)) !== user.userId) return reply.code(404).send({ error: "not_found" });
    const messages = await store.getConversationMessages(id, CONVERSATION_MESSAGES_PAGE);
    return reply.send({ messages });
  });

  app.patch("/portal/api/conversations/:id", async (req, reply) => {
    if (!store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await getCurrentUser(req as any);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const { id } = req.params as { id: string };
    if ((await store.getConversationOwner(id)) !== user.userId) return reply.code(404).send({ error: "not_found" });
    // Rename ({ title }), archive/restore ({ archived }), or both in one request.
    const parsed = z
      .object({ title: z.string().trim().min(1).max(CONVERSATION_TITLE_MAX_CHARS).optional(), archived: z.boolean().optional() })
      .refine((b) => b.title !== undefined || b.archived !== undefined)
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      const titleSent = (req.body as { title?: unknown } | undefined)?.title !== undefined;
      return reply.code(400).send(titleSent ? { error: "invalid_title", maxChars: CONVERSATION_TITLE_MAX_CHARS } : { error: "invalid_update" });
    }
    // The real title is end-to-end encrypted: only the app can rename it (docs/chat-e2e.md). Archiving needs no plaintext.
    if (parsed.data.title !== undefined && (await store.isE2EConversation?.(id))) return reply.code(409).send({ error: "e2e_chat" });
    const body = parsed.data;
    if (body.title !== undefined) await store.renameConversation(id, body.title);
    if (body.archived !== undefined) await store.setConversationArchived(id, body.archived);
    return reply.send({ ok: true });
  });

  // ---- Desktop chat sync (conversation-sync.ts, site-docs/guide/ide-integration.md, "Where chats are kept") ----------------------------

  /** Every conversation of the signed-in account: ids, titles, source and times (no messages). */
  app.get("/portal/api/conversations/index", async (req, reply) => {
    if (!store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await getCurrentUser(req as any);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    return reply.send(await store.conversationSync.index(user.userId));
  });

  /** Create the conversation if needed and upsert messages by id (last writer wins per message). */
  app.put("/portal/api/conversations/:id/sync", { bodyLimit: SYNC_BODY_LIMIT_BYTES }, async (req, reply) => {
    if (!store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await getCurrentUser(req as any);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const { id } = req.params as { id: string };
    if (!SYNC_ID.test(id)) return reply.code(400).send({ error: "invalid_conversation_id" });
    const parsed = syncBody.safeParse(req.body ?? {});
    // Too big to store: the batch, plain content, or an encrypted envelope.
    if (!parsed.success) {
      const tooBig = parsed.error.issues.some((i) => i.code === "too_big");
      return reply.code(tooBig ? 413 : 400).send({
        error: tooBig ? "too_large" : "invalid",
        limits: { messages: SYNC_BATCH_MAX, contentChars: SYNC_MESSAGE_MAX_CHARS, extraChars: SYNC_EXTRA_MAX_CHARS },
      });
    }
    const b = parsed.data;
    for (const m of b.messages) {
      if (m.extra && JSON.stringify(m.extra).length > SYNC_EXTRA_MAX_CHARS) return reply.code(413).send({ error: "too_large", messageId: m.messageId, limits: { extraChars: SYNC_EXTRA_MAX_CHARS } });
    }
    if (b.meta && JSON.stringify(b.meta).length > SYNC_META_MAX_CHARS) return reply.code(413).send({ error: "too_large", limits: { metaChars: SYNC_META_MAX_CHARS } });
    // E2E on for the account: plaintext content, title or meta is refused (an old or confused
    // client must not undo it). Encrypted envelopes are accepted either way.
    if (b.title !== undefined || (b.meta !== undefined && b.meta !== null) || b.messages.some((m) => !m.e2e)) {
      if (await store.chatE2E?.isEnabled(user.userId)) return reply.code(409).send({ error: "e2e_required" });
    }
    const r = await store.conversationSync.sync({
      conversationId: id, userId: user.userId, title: b.title, source: b.source, createdAtMs: b.createdAtMs, meta: b.meta,
      e2eTitle: b.e2eTitle, e2eMeta: b.e2eMeta, messages: b.messages,
      // A Code session's account copy (its Mac's session-account-sync.ts names it in the meta; a sealed copy says so).
      ...((b.meta && typeof b.meta.codeSession === "object" && b.meta.codeSession !== null) || b.codeSession === true ? { codeSession: true } : {}),
    });
    if (!r.ok) return reply.code(r.error === "not_found" ? 404 : 413).send({ error: r.error, ...(r.error === "conversation_full" ? { maxMessages: SYNC_CONVERSATION_MAX_MESSAGES } : {}) });
    return reply.send(r);
  });

  /** One conversation with its messages (tool events included), a page at a time. */
  app.get("/portal/api/conversations/:id/sync", async (req, reply) => {
    if (!store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await getCurrentUser(req as any);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const { id } = req.params as { id: string };
    const q = z.object({ afterMs: z.coerce.number().int().min(-1).optional(), afterId: z.string().max(128).optional() }).safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "invalid_cursor" });
    const after = q.data.afterMs !== undefined && q.data.afterId !== undefined ? { createdAtMs: q.data.afterMs, messageId: q.data.afterId } : undefined;
    const page = await store.conversationSync.pull(user.userId, id, after);
    if (!page) return reply.code(404).send({ error: "not_found" });
    return reply.send(page);
  });

  app.delete("/portal/api/conversations/:id", async (req, reply) => {
    if (!store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await getCurrentUser(req as any);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const { id } = req.params as { id: string };
    if ((await store.getConversationOwner(id)) !== user.userId) return reply.code(404).send({ error: "not_found" });
    await store.deleteConversation(id);
    return reply.send({ ok: true });
  });
}
