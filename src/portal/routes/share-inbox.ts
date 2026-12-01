// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyInstance } from "fastify";
import type { PortalRouteDeps } from "./deps.js";
import { moduleLogger } from "../../common/logger.js";
import { ChatCipher } from "../chat-crypto.js";
import { SHARE_INBOX_BODY_LIMIT_BYTES, SHARE_INBOX_MAX_ATTACHMENTS, SHARE_INBOX_TEXT_MAX_CHARS, ShareInbox, shareInboxPostSchema, type ShareInboxRows } from "../share-inbox.js";

const ITEM_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * The iOS share inbox (share-inbox.ts): the share extension posts what you shared (signed in with
 * the app's session, as a Bearer token), the app lists it, opens it in a chat and deletes it.
 */
export function registerShareInboxRoutes(
  app: FastifyInstance,
  { store, getCurrentUser, cipher, now }: PortalRouteDeps & { cipher?: ChatCipher; now?: () => number },
): void {
  const log = moduleLogger("portal-share-inbox");
  let inbox: ShareInbox | null = null;
  const inboxOf = () => (store ? (inbox ??= new ShareInbox(store as unknown as ShareInboxRows, cipher ?? ChatCipher.fromEnv(), now ?? Date.now, (m) => log.warn(m))) : null);

  app.get("/portal/api/share-inbox", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (req, reply) => {
    const ib = inboxOf();
    if (!ib) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await getCurrentUser(req as any);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    return reply.send({ items: await ib.list(user.userId) });
  });

  app.post(
    "/portal/api/share-inbox",
    { bodyLimit: SHARE_INBOX_BODY_LIMIT_BYTES, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const ib = inboxOf();
      if (!ib) return reply.code(503).send({ error: "portal_database_not_configured" });
      const user = await getCurrentUser(req as any);
      if (!user) return reply.code(401).send({ error: "not_authenticated" });
      const parsed = shareInboxPostSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const many = Array.isArray((req.body as { attachments?: unknown } | undefined)?.attachments) && ((req.body as { attachments: unknown[] }).attachments.length > SHARE_INBOX_MAX_ATTACHMENTS);
        return reply.code(400).send(many ? { error: "too_many_attachments", maxAttachments: SHARE_INBOX_MAX_ATTACHMENTS } : { error: "invalid_share" });
      }
      const r = await ib.add(user.userId, parsed.data);
      if (r.ok) return reply.code(201).send({ id: r.item.id, createdAtMs: r.item.createdAtMs });
      if (r.error === "message_too_long") return reply.code(413).send({ error: r.error, maxChars: SHARE_INBOX_TEXT_MAX_CHARS });
      if (r.error === "inbox_full") return reply.code(409).send({ error: r.error, maxItems: r.maxItems });
      if (r.error === "busy") return reply.code(503).send({ error: "share_inbox_busy" });
      return reply.code(400).send({ error: "empty_share" });
    },
  );

  app.delete("/portal/api/share-inbox/:id", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (req, reply) => {
    const ib = inboxOf();
    if (!ib) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await getCurrentUser(req as any);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const { id } = req.params as { id: string };
    if (!ITEM_ID.test(id)) return reply.code(400).send({ error: "invalid_id" });
    const removed = await ib.remove(user.userId, id).catch(() => null);
    if (removed === null) return reply.code(503).send({ error: "share_inbox_busy" });
    return reply.send({ ok: true, removed });
  });
}
