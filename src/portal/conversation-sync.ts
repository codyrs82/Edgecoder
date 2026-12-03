// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

// Desktop chat sync (site-docs/guide/ide-integration.md, "Where chats are kept"): the desktop app's Chat and Code conversations are written
// through to the signed-in account, so the web app (and later iOS) reads the same history and a
// reinstall, restart or new Mac restores it. The portal is the source of truth for each message
// list. Messages are upserted by id; a write applies only when its updatedAtMs is newer than the
// stored one (last writer wins, per message). Content, tool events and the chat's project are
// sealed at rest like web chat (chat-crypto.ts, PORTAL_CHAT_KEY).
//
// End-to-end encrypted chats (docs/chat-e2e.md, chat-e2e.ts): a message may carry an `e2e` envelope
// instead of content and extra, and a conversation `e2eTitle`/`e2eMeta` instead of title and meta.
// Those are stored and returned as they came; the portal can't open them and never tries.

import type { Pool, PoolClient } from "pg";
import { messageAad, titleAad, type ChatCipher } from "./chat-crypto.js";
import { CHAT_E2E_PLACEHOLDER, CHAT_E2E_TITLE } from "./chat-e2e.js";

/** Longest message content the sync accepts, in characters (the desktop truncates first). */
export const SYNC_MESSAGE_MAX_CHARS = 200_000;
/** Longest sealed-extra JSON per message (tool events, turn id, changed files, usage), in characters. */
export const SYNC_EXTRA_MAX_CHARS = 256_000;
/** Messages per sync request. */
export const SYNC_BATCH_MAX = 100;
/** Messages a synced conversation may hold. */
export const SYNC_CONVERSATION_MAX_MESSAGES = 5_000;
/** Conversations the index lists. */
export const SYNC_INDEX_MAX = 5_000;
/** Messages per pull page. */
export const SYNC_PULL_PAGE = 500;
/** A client clock ahead of the server by more than this is clamped (its writes can't win forever). */
export const SYNC_CLOCK_SKEW_MS = 60_000;
/** Request body limit for the sync route (a batch with tool events). */
export const SYNC_BODY_LIMIT_BYTES = 4 * 1024 * 1024;

export type SyncSource = "chat" | "editor";

export interface SyncMessageInput {
  messageId: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAtMs: number;
  updatedAtMs: number;
  /** Still streaming when it was sent (the turn hadn't ended). */
  inProgress?: boolean;
  /** Tool events, turn id, changed files, usage, notice: opaque JSON the desktop reads back. */
  extra?: Record<string, unknown> | null;
  /** End-to-end encrypted content and extra (then content is "" and extra absent). Stored as is. */
  e2e?: Record<string, unknown>;
}

export interface SyncConversationInput {
  conversationId: string;
  userId: string;
  title?: string;
  source: SyncSource;
  createdAtMs?: number;
  /** The chat's project folder and permission mode (sealed). */
  meta?: Record<string, unknown> | null;
  /** End-to-end encrypted title (the stored title becomes a placeholder). */
  e2eTitle?: Record<string, unknown>;
  /** End-to-end encrypted meta (null: none). */
  e2eMeta?: Record<string, unknown> | null;
  /**
   * A Code session's account copy (its meta names `codeSession`, or the cloud made it): listed with
   * the Code sessions, not in the chat lists (index, GET /portal/api/conversations). Only ever set.
   */
  codeSession?: boolean;
  messages: SyncMessageInput[];
}

export interface SyncedMessage {
  messageId: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAtMs: number;
  updatedAtMs: number;
  inProgress: boolean;
  extra: Record<string, unknown> | null;
  e2e?: Record<string, unknown>;
}

export interface SyncedConversationHead {
  conversationId: string;
  title: string;
  /** null: a conversation the web app made (not synced from the desktop). */
  source: SyncSource | null;
  createdAtMs: number;
  updatedAtMs: number;
  /** Archived (from any app's Archive); absent while it is in the main list. Index only. */
  archivedAtMs?: number;
}

export type SyncResult =
  | { ok: true; created: boolean; applied: string[]; skipped: string[]; updatedAtMs: number }
  | { ok: false; error: "not_found" | "conversation_full" };

export const CONVERSATION_SYNC_SCHEMA_SQL = `
ALTER TABLE portal_conversations ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE portal_conversations ADD COLUMN IF NOT EXISTS meta TEXT;
ALTER TABLE portal_messages ADD COLUMN IF NOT EXISTS updated_at_ms BIGINT;
ALTER TABLE portal_messages ADD COLUMN IF NOT EXISTS in_progress BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE portal_messages ADD COLUMN IF NOT EXISTS extra TEXT;
ALTER TABLE portal_conversations ADD COLUMN IF NOT EXISTS code_session BOOLEAN NOT NULL DEFAULT FALSE;
`;

/** New columns for desktop chat sync (all nullable or defaulted; no table rewrite). Owner approval needed. */
export async function migrateConversationSync(pool: Pick<Pool, "query">): Promise<void> {
  await pool.query(CONVERSATION_SYNC_SCHEMA_SQL);
}

export function extraAad(conversationId: string, messageId: string): string {
  return `${messageAad(conversationId, messageId)}:extra`;
}
export function metaAad(conversationId: string): string {
  return `${titleAad(conversationId)}:meta`;
}

/** A client time no later than the server's clock plus the allowed skew. */
export function clampClientTime(ms: number, nowMs: number): number {
  return Math.max(0, Math.min(Math.floor(ms), nowMs + SYNC_CLOCK_SKEW_MS));
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export class ConversationSyncStore {
  constructor(private readonly pool: Pool, private readonly cipher: ChatCipher) {}

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (err) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  /**
   * Create the conversation for `userId` if it doesn't exist, then upsert its messages. A
   * conversation owned by someone else is "not_found" (nothing is said about it). A message id
   * that exists in another conversation is skipped, as is a write older than the stored one.
   */
  async sync(input: SyncConversationInput, nowMs = Date.now()): Promise<SyncResult> {
    return this.tx(async (c) => {
      const id = input.conversationId;
      const createdAt = clampClientTime(input.createdAtMs ?? nowMs, nowMs);
      const ins = await c.query(
        `INSERT INTO portal_conversations (conversation_id, user_id, title, created_at_ms, updated_at_ms, source, meta, e2e_title, e2e_meta, code_session)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (conversation_id) DO NOTHING RETURNING conversation_id`,
        [
          id, input.userId, this.cipher.seal(input.e2eTitle ? CHAT_E2E_TITLE : (input.title ?? "New chat"), titleAad(id)), createdAt, nowMs, input.source,
          input.meta && !input.e2eMeta ? this.cipher.seal(JSON.stringify(input.meta), metaAad(id)) : null,
          input.e2eTitle ? JSON.stringify(input.e2eTitle) : null,
          input.e2eMeta ? JSON.stringify(input.e2eMeta) : null,
          input.codeSession === true,
        ],
      );
      const created = ins.rowCount === 1;
      // Lock the row: concurrent syncs of one chat apply one after the other.
      const owner = await c.query(`SELECT user_id FROM portal_conversations WHERE conversation_id = $1 FOR UPDATE`, [id]);
      if (owner.rows[0]?.user_id !== input.userId) return { ok: false as const, error: "not_found" as const };
      if (!created && input.messages.length > 0) {
        const n = await c.query(`SELECT COUNT(*)::int AS n FROM portal_messages WHERE conversation_id = $1`, [id]);
        if (Number(n.rows[0]?.n ?? 0) + input.messages.length > SYNC_CONVERSATION_MAX_MESSAGES) {
          // Only new ids count against the limit; updates to existing ones are always fine.
          const known = await c.query(`SELECT COUNT(*)::int AS n FROM portal_messages WHERE conversation_id = $1 AND message_id = ANY($2::text[])`, [id, input.messages.map((m) => m.messageId)]);
          if (Number(n.rows[0]?.n ?? 0) + input.messages.length - Number(known.rows[0]?.n ?? 0) > SYNC_CONVERSATION_MAX_MESSAGES) {
            return { ok: false as const, error: "conversation_full" as const };
          }
        }
      }
      const applied: string[] = [];
      const skipped: string[] = [];
      for (const m of input.messages) {
        const updatedAt = clampClientTime(m.updatedAtMs, nowMs);
        // E2E: the envelope replaces content and extra (an earlier plain version is overwritten).
        const r = await c.query(
          `INSERT INTO portal_messages (message_id, conversation_id, role, content, created_at_ms, updated_at_ms, in_progress, extra, e2e)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (message_id) DO UPDATE SET content = EXCLUDED.content, updated_at_ms = EXCLUDED.updated_at_ms, in_progress = EXCLUDED.in_progress, extra = EXCLUDED.extra, e2e = EXCLUDED.e2e
           WHERE portal_messages.conversation_id = EXCLUDED.conversation_id
             AND COALESCE(portal_messages.updated_at_ms, portal_messages.created_at_ms) < EXCLUDED.updated_at_ms
           RETURNING message_id`,
          m.e2e
            ? [m.messageId, id, m.role, "", clampClientTime(m.createdAtMs, nowMs), updatedAt, m.inProgress === true, null, JSON.stringify(m.e2e)]
            : [
              m.messageId, id, m.role, this.cipher.seal(m.content, messageAad(id, m.messageId)), clampClientTime(m.createdAtMs, nowMs), updatedAt, m.inProgress === true,
              m.extra ? this.cipher.seal(JSON.stringify(m.extra), extraAad(id, m.messageId)) : null, null,
            ],
        );
        (r.rowCount === 1 ? applied : skipped).push(m.messageId);
      }
      const sets: string[] = ["updated_at_ms = $2"];
      const params: unknown[] = [id, nowMs];
      if (input.e2eTitle !== undefined) {
        params.push(this.cipher.seal(CHAT_E2E_TITLE, titleAad(id)), JSON.stringify(input.e2eTitle));
        sets.push(`title = $${params.length - 1}`, `e2e_title = $${params.length}`);
      } else if (input.title !== undefined) {
        params.push(this.cipher.seal(input.title, titleAad(id)));
        sets.push(`title = $${params.length}`, "e2e_title = NULL");
      }
      if (input.e2eMeta !== undefined) {
        params.push(input.e2eMeta ? JSON.stringify(input.e2eMeta) : null);
        sets.push("meta = NULL", `e2e_meta = $${params.length}`);
      } else if (input.meta !== undefined) {
        params.push(input.meta ? this.cipher.seal(JSON.stringify(input.meta), metaAad(id)) : null);
        sets.push(`meta = $${params.length}`, "e2e_meta = NULL");
      }
      params.push(input.source);
      sets.push(`source = COALESCE(source, $${params.length})`);
      if (input.codeSession === true) sets.push("code_session = TRUE");
      // Only a change moves the conversation's time (what other devices pull by).
      const headChanged = input.title !== undefined || input.meta !== undefined || input.e2eTitle !== undefined || input.e2eMeta !== undefined || input.codeSession === true;
      if (!created && (applied.length > 0 || headChanged)) await c.query(`UPDATE portal_conversations SET ${sets.join(", ")} WHERE conversation_id = $1`, params);
      return { ok: true as const, created, applied, skipped, updatedAtMs: nowMs };
    });
  }

  /** Every conversation of `userId` (newest first, up to SYNC_INDEX_MAX): what a desktop pulls. Code sessions' copies are listed as sessions, not here. */
  async index(userId: string, limit = SYNC_INDEX_MAX): Promise<{ conversations: SyncedConversationHead[]; complete: boolean }> {
    const max = Math.max(1, Math.min(Math.floor(limit), SYNC_INDEX_MAX));
    const r = await this.pool.query(
      `SELECT conversation_id, title, source, created_at_ms, updated_at_ms, e2e_title, archived_at_ms FROM portal_conversations
       WHERE user_id = $1 AND NOT code_session ORDER BY updated_at_ms DESC LIMIT $2`,
      [userId, max + 1],
    );
    const rows = r.rows.slice(0, max);
    return {
      complete: r.rows.length <= max,
      conversations: rows.map((row) => ({
        conversationId: row.conversation_id,
        title: row.e2e_title ? CHAT_E2E_TITLE : this.cipher.openOrPlaceholder(row.title, titleAad(row.conversation_id)),
        source: row.source === "chat" || row.source === "editor" ? row.source : null,
        createdAtMs: Number(row.created_at_ms),
        updatedAtMs: Number(row.updated_at_ms),
        ...(row.archived_at_ms != null ? { archivedAtMs: Number(row.archived_at_ms) } : {}),
      })),
    };
  }

  /**
   * The newest `limit` messages of a conversation (before `before`, when given), oldest first, and
   * the cursor for the page before them (null: none). Reads and opens only those rows: a long chat
   * with big tool events costs the same as a short one. Null when `userId` doesn't own it.
   */
  async latest(
    userId: string,
    conversationId: string,
    limit: number,
    beforeAt?: { createdAtMs: number; messageId: string } | { messageId: string },
  ): Promise<{ messages: SyncedMessage[]; earlier: { createdAtMs: number; messageId: string } | null } | null> {
    const head = await this.pool.query(`SELECT user_id FROM portal_conversations WHERE conversation_id = $1`, [conversationId]);
    if (!head.rows[0] || head.rows[0].user_id !== userId) return null;
    // Before a message by its id alone (a client's "load earlier"): its place in this conversation.
    let before = beforeAt && "createdAtMs" in beforeAt ? beforeAt : undefined;
    if (beforeAt && !("createdAtMs" in beforeAt)) {
      const at = await this.pool.query(`SELECT created_at_ms FROM portal_messages WHERE conversation_id = $1 AND message_id = $2`, [conversationId, beforeAt.messageId]);
      if (!at.rows[0]) return { messages: [], earlier: null };
      before = { createdAtMs: Number(at.rows[0].created_at_ms), messageId: beforeAt.messageId };
    }
    const max = Math.max(1, Math.min(Math.floor(limit), SYNC_PULL_PAGE));
    const r = before
      ? await this.pool.query(
        `SELECT message_id, role, content, created_at_ms, updated_at_ms, in_progress, extra, e2e FROM portal_messages
         WHERE conversation_id = $1 AND (created_at_ms, message_id) < ($2::bigint, $3::text)
         ORDER BY created_at_ms DESC, message_id DESC LIMIT $4`,
        [conversationId, before.createdAtMs, before.messageId, max + 1],
      )
      : await this.pool.query(
        `SELECT message_id, role, content, created_at_ms, updated_at_ms, in_progress, extra, e2e FROM portal_messages
         WHERE conversation_id = $1 ORDER BY created_at_ms DESC, message_id DESC LIMIT $2`,
        [conversationId, max + 1],
      );
    const rows = r.rows.slice(0, max).reverse();
    const messages = rows.map((row) => this.openRow(conversationId, row));
    const first = rows[0];
    return { messages, earlier: r.rows.length > max && first ? { createdAtMs: Number(first.created_at_ms), messageId: first.message_id } : null };
  }

  /** A conversation's title and meta (plaintext ones; null meta for an end-to-end encrypted head), or null when `userId` doesn't own it. */
  async head(userId: string, conversationId: string): Promise<{ title: string; meta: Record<string, unknown> | null; e2e: boolean; e2eTitle: Record<string, unknown> | null } | null> {
    const r = await this.pool.query(`SELECT user_id, title, meta, e2e_title, e2e_meta FROM portal_conversations WHERE conversation_id = $1`, [conversationId]);
    const h = r.rows[0];
    if (!h || h.user_id !== userId) return null;
    const e2e = !!(h.e2e_title || h.e2e_meta);
    return {
      title: h.e2e_title ? CHAT_E2E_TITLE : this.cipher.openOrPlaceholder(h.title, titleAad(conversationId)),
      meta: h.meta && !h.e2e_meta ? parseJsonObject(this.cipher.openOrPlaceholder(h.meta, metaAad(conversationId))) : null,
      e2e,
      // The sealed title as stored (devices with the key open it; never opened here).
      e2eTitle: h.e2e_title ? parseJsonObject(h.e2e_title) : null,
    };
  }

  private openRow(conversationId: string, row: Record<string, any>): SyncedMessage {
    const base = { messageId: row.message_id, role: row.role, createdAtMs: Number(row.created_at_ms), updatedAtMs: Number(row.updated_at_ms ?? row.created_at_ms), inProgress: row.in_progress === true };
    const e2e = row.e2e ? parseJsonObject(row.e2e) : null;
    // E2E: the envelope as stored, never opened here. The placeholder is for clients that predate E2E.
    if (e2e) return { ...base, content: CHAT_E2E_PLACEHOLDER, extra: null, e2e };
    return {
      ...base,
      content: this.cipher.openOrPlaceholder(row.content, messageAad(conversationId, row.message_id)),
      extra: row.extra ? parseJsonObject(this.cipher.openOrPlaceholder(row.extra, extraAad(conversationId, row.message_id))) : null,
    };
  }

  /**
   * One conversation with its messages, oldest first, a page at a time (keyset on created time
   * and id: pass `next` back as `after`). Null when `userId` doesn't own it.
   */
  async pull(
    userId: string,
    conversationId: string,
    after?: { createdAtMs: number; messageId: string },
    limit = SYNC_PULL_PAGE,
  ): Promise<{
    conversation: SyncedConversationHead & { meta: Record<string, unknown> | null; e2eTitle: Record<string, unknown> | null; e2eMeta: Record<string, unknown> | null };
    messages: SyncedMessage[];
    next: { createdAtMs: number; messageId: string } | null;
  } | null> {
    const head = await this.pool.query(
      `SELECT conversation_id, user_id, title, source, meta, created_at_ms, updated_at_ms, e2e_title, e2e_meta FROM portal_conversations WHERE conversation_id = $1`,
      [conversationId],
    );
    const h = head.rows[0];
    if (!h || h.user_id !== userId) return null;
    const max = Math.max(1, Math.min(Math.floor(limit), SYNC_PULL_PAGE));
    const from = after ?? { createdAtMs: -1, messageId: "" };
    const r = await this.pool.query(
      `SELECT message_id, role, content, created_at_ms, updated_at_ms, in_progress, extra, e2e FROM portal_messages
       WHERE conversation_id = $1 AND (created_at_ms, message_id) > ($2::bigint, $3::text)
       ORDER BY created_at_ms, message_id LIMIT $4`,
      [conversationId, from.createdAtMs, from.messageId, max],
    );
    const messages: SyncedMessage[] = r.rows.map((row) => this.openRow(conversationId, row));
    const last = r.rows.at(-1);
    return {
      conversation: {
        conversationId,
        title: h.e2e_title ? CHAT_E2E_TITLE : this.cipher.openOrPlaceholder(h.title, titleAad(conversationId)),
        source: h.source === "chat" || h.source === "editor" ? h.source : null,
        meta: h.meta ? parseJsonObject(this.cipher.openOrPlaceholder(h.meta, metaAad(conversationId))) : null,
        e2eTitle: h.e2e_title ? parseJsonObject(h.e2e_title) : null,
        e2eMeta: h.e2e_meta ? parseJsonObject(h.e2e_meta) : null,
        createdAtMs: Number(h.created_at_ms),
        updatedAtMs: Number(h.updated_at_ms),
      },
      messages,
      next: r.rows.length < max || !last ? null : { createdAtMs: Number(last.created_at_ms), messageId: last.message_id },
    };
  }
}
