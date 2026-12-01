// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The iOS share inbox (routes/share-inbox.ts): files shared to EdgeCoder from another app's share
 * sheet wait here until the EdgeCoder app on that account opens them in a chat.
 *
 * The share extension reads the files on the phone (text, a PDF's text, the text in an image) and
 * posts what the chat would send: the chosen chat (or null for a new one), a note, and up to five
 * attachments with their text. The app lists the account's items, puts the oldest on that chat's
 * composer (the owner reviews and taps send) and deletes it.
 *
 * Kept in portal_onboarding under `shareinbox:<userId>` (no new table or migration), sealed at rest
 * with the chat key (chat-crypto.ts, PORTAL_CHAT_KEY) bound to the account. An item expires after 7
 * days; an account holds at most SHARE_INBOX_MAX_ITEMS. An account delete removes the row
 * (account-admin.ts USER_DELETE_PLAN).
 */

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ChatCipher, ChatDecryptError } from "./chat-crypto.js";
import { SHARE_INBOX_KEY_PREFIX } from "./account-admin.js";

export { SHARE_INBOX_KEY_PREFIX };
/** Items waiting per account; a share past this is refused (`inbox_full`) until the app takes some. */
export const SHARE_INBOX_MAX_ITEMS = 20;
/** An item nobody opened in this long is dropped. */
export const SHARE_INBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** The composer's limit on files per message (ios ChatAttachmentFormat.maxAttachments). */
export const SHARE_INBOX_MAX_ATTACHMENTS = 5;
/** A file name, in characters. */
export const SHARE_INBOX_NAME_MAX_CHARS = 255;
/** The short line under a file's chip ("Text from the PDF"). */
export const SHARE_INBOX_DETAIL_MAX_CHARS = 200;
/**
 * The note and the files' text together, in UTF-16 code units: one chat message
 * (routes/chat.ts CHAT_MESSAGE_MAX_CHARS; a test keeps them equal), since the app sends them as one.
 */
export const SHARE_INBOX_TEXT_MAX_CHARS = 32_000;
/** Request body limit: the text at up to 6 bytes per character once JSON-escaped, plus the fields. */
export const SHARE_INBOX_BODY_LIMIT_BYTES = SHARE_INBOX_TEXT_MAX_CHARS * 6 + 16 * 1024;

const ID = /^[A-Za-z0-9_-]{8,64}$/;

const attachmentSchema = z.object({
  name: z.string().trim().min(1).max(SHARE_INBOX_NAME_MAX_CHARS).refine((s) => !/[\u0000-\u001f]/.test(s), { message: "control_characters" }),
  size: z.number().int().nonnegative().max(1024 * 1024 * 1024),
  kind: z.enum(["image", "text", "pdf", "archive", "document"]),
  text: z.string().optional(),
  note: z.string().max(SHARE_INBOX_DETAIL_MAX_CHARS).optional(),
});

export const shareInboxPostSchema = z.object({
  chatId: z.string().regex(ID).nullable().optional(),
  note: z.string().default(""),
  attachments: z.array(attachmentSchema).max(SHARE_INBOX_MAX_ATTACHMENTS).default([]),
});

export type ShareInboxAttachment = z.infer<typeof attachmentSchema>;

export interface ShareInboxItem {
  id: string;
  createdAtMs: number;
  chatId: string | null;
  note: string;
  attachments: ShareInboxAttachment[];
}

/** portal_onboarding keyed rows (PortalStore.getKeyedRow / compareAndSetKeyedRow). */
export interface ShareInboxRows {
  getKeyedRow(key: string): Promise<{ state: unknown; version: number } | null>;
  compareAndSetKeyedRow(key: string, expectedVersion: number | null, state: unknown, nowMs: number): Promise<number | null>;
}

export type AddResult =
  | { ok: true; item: ShareInboxItem }
  | { ok: false; error: "empty" | "message_too_long" | "inbox_full" | "busy"; maxChars?: number; maxItems?: number };

/** JavaScript `length`: what the chat's 32,000-character limit counts. */
function textLength(note: string, attachments: ShareInboxAttachment[]): number {
  return attachments.reduce((n, a) => n + (a.text?.length ?? 0), note.length);
}

export function shareInboxAad(userId: string): string {
  return `edgecoder-shareinbox:${userId}`;
}

export class ShareInbox {
  constructor(
    private readonly rows: ShareInboxRows,
    private readonly cipher: ChatCipher = ChatCipher.fromEnv(),
    private readonly now: () => number = Date.now,
    private readonly warn: (msg: string) => void = () => {},
  ) {}

  private key(userId: string): string {
    return SHARE_INBOX_KEY_PREFIX + userId;
  }

  /** The row's live items (expired ones left out) and its version (null: no row). */
  private async read(userId: string): Promise<{ items: ShareInboxItem[]; version: number | null }> {
    const row = await this.rows.getKeyedRow(this.key(userId));
    if (!row) return { items: [], version: null };
    const sealed = (row.state as { sealed?: unknown } | null)?.sealed;
    let items: ShareInboxItem[] = [];
    if (typeof sealed === "string") {
      try {
        const parsed = JSON.parse(this.cipher.open(sealed, shareInboxAad(userId)));
        if (Array.isArray(parsed)) items = parsed as ShareInboxItem[];
      } catch (err) {
        // Unreadable (key changed, row tampered with): treated as empty; the next write replaces it.
        this.warn(`share inbox row could not be opened (${err instanceof ChatDecryptError ? err.reason : "bad_json"})`);
      }
    }
    const cutoff = this.now() - SHARE_INBOX_TTL_MS;
    return { items: items.filter((i) => typeof i?.createdAtMs === "number" && i.createdAtMs > cutoff), version: row.version };
  }

  private async write(userId: string, version: number | null, items: ShareInboxItem[]): Promise<boolean> {
    const state = { v: 1, sealed: this.cipher.seal(JSON.stringify(items), shareInboxAad(userId)) };
    return (await this.rows.compareAndSetKeyedRow(this.key(userId), version, state, this.now())) !== null;
  }

  /** The account's waiting items, oldest first. */
  async list(userId: string): Promise<ShareInboxItem[]> {
    const { items } = await this.read(userId);
    return items.sort((a, b) => a.createdAtMs - b.createdAtMs);
  }

  async add(userId: string, input: z.infer<typeof shareInboxPostSchema>): Promise<AddResult> {
    const note = input.note;
    const attachments = input.attachments;
    if (!note.trim() && attachments.length === 0) return { ok: false, error: "empty" };
    if (textLength(note, attachments) > SHARE_INBOX_TEXT_MAX_CHARS) return { ok: false, error: "message_too_long", maxChars: SHARE_INBOX_TEXT_MAX_CHARS };
    const item: ShareInboxItem = { id: randomUUID(), createdAtMs: this.now(), chatId: input.chatId ?? null, note, attachments };
    for (let attempt = 0; attempt < 4; attempt++) {
      const { items, version } = await this.read(userId);
      if (items.length >= SHARE_INBOX_MAX_ITEMS) return { ok: false, error: "inbox_full", maxItems: SHARE_INBOX_MAX_ITEMS };
      if (await this.write(userId, version, [...items, item])) return { ok: true, item };
    }
    return { ok: false, error: "busy" };
  }

  /** Removes one item; false when it isn't there (already taken, expired, another account's). */
  async remove(userId: string, id: string): Promise<boolean> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const { items, version } = await this.read(userId);
      if (version === null || !items.some((i) => i.id === id)) return false;
      if (await this.write(userId, version, items.filter((i) => i.id !== id))) return true;
    }
    throw new Error("share_inbox_busy");
  }
}
