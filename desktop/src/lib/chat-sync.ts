// Chat sync with your account (site-docs/guide/ide-integration.md, "Where chats are kept"), the pure part: what is sent for a message
// (bounded), what changed since the last push, and how the server's copy merges into this one.
// The engine that runs it is chat-cloud.ts.
import type { ChatMessage, Conversation, ToolEvent } from "./types";
import type { Envelope } from "./chat-e2e-crypto";

/** A tool event's JSON is cut to this many characters (long command output, file reads). */
export const TOOL_EVENT_MAX_CHARS = 16_384;
/** A message's text is cut to this many characters (the portal's limit). */
export const MESSAGE_MAX_CHARS = 200_000;
/** Per request: messages, and roughly the JSON size (the portal takes 4 MiB). */
export const BATCH_MAX_MESSAGES = 50;
export const BATCH_MAX_CHARS = 1_500_000;
const TRUNCATED = "\n… (truncated for sync)";

export type SyncSource = "chat" | "editor";

/** A message as the portal stores it (PUT/GET /portal/api/conversations/:id/sync). */
export interface SyncMessage {
  messageId: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAtMs: number;
  updatedAtMs: number;
  inProgress?: boolean;
  extra?: Record<string, unknown> | null;
  /**
   * End-to-end encrypted (docs/chat-e2e.md): content and extra are inside, content is "" and extra
   * absent. Opened (chat-e2e.ts) before anything else reads the message.
   */
  e2e?: Envelope;
}

/** What this app last pushed for a chat, and whose account it belongs to (kept beside the chat). */
export interface SyncRecord {
  id: string;
  /** The account the chat syncs to; a chat claimed by another account is never sent. */
  userId: string;
  /** Message id → fingerprint of what the portal has (pushed or pulled). */
  pushed: Record<string, string>;
  /** Title and meta as last pushed or pulled. */
  title?: string;
  meta?: string;
  /** The portal's updatedAtMs as last seen (a pull is needed when the index shows a newer one). */
  serverUpdatedAt?: number;
  /** The portal refused more messages (its per-chat limit): no more pushes. */
  full?: boolean;
  /** `pushed`, title and meta were sent end-to-end encrypted (docs/chat-e2e.md); a change of mode sends everything again. */
  e2e?: boolean;
}

function cut(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, Math.max(0, max - TRUNCATED.length)) + TRUNCATED;
}

/**
 * The event, with its JSON within `max` characters: the longest text fields (output, results,
 * hunks, arguments) are cut first; the type, id, tool and status always stay.
 */
export function boundToolEvent(e: ToolEvent, max = TOOL_EVENT_MAX_CHARS): ToolEvent {
  if (JSON.stringify(e).length <= max) return e;
  const out: ToolEvent = { ...e };
  if (out.hunks) out.hunks = out.hunks.map((h) => ({ content: h.content }));
  for (let i = 0; i < 12 && JSON.stringify(out).length > max; i++) {
    const over = JSON.stringify(out).length - max;
    const fields: Array<[string, number]> = [];
    for (const k of ["stdout", "stderr", "result", "error", "message", "command"] as const) {
      const v = out[k];
      if (typeof v === "string") fields.push([k, v.length]);
    }
    if (out.args) fields.push(["args", JSON.stringify(out.args).length]);
    if (out.hunks) fields.push(["hunks", JSON.stringify(out.hunks).length]);
    if (out.steps) fields.push(["steps", JSON.stringify(out.steps).length]);
    fields.sort((a, b) => b[1] - a[1]);
    const top = fields[0];
    if (!top || top[1] === 0) break;
    const keep = Math.max(0, top[1] - over - 64);
    const k = top[0];
    if (k === "args") out.args = { _truncated: cut(JSON.stringify(out.args), keep) };
    else if (k === "hunks") out.hunks = [{ content: cut(out.hunks!.map((h) => h.content).join("\n"), keep) }];
    else if (k === "steps") out.steps = out.steps!.slice(0, Math.max(0, Math.floor(out.steps!.length / 2)));
    else {
      const rec = out as unknown as Record<string, string>;
      rec[k] = cut(rec[k], keep);
    }
  }
  return out;
}

/** The message as sent: text and tool events bounded; the rest of what the app shows in `extra`. */
export function toSyncMessage(m: ChatMessage, updatedAtMs: number): SyncMessage {
  // A message from the portal with keys this app doesn't use (a cloud turn's `ranIn`, `steps`):
  // kept as they came, in their order, so pushing it back changes nothing.
  const extra: Record<string, unknown> = m.syncExtra ? { ...m.syncExtra } : {};
  const set = (k: string, v: unknown) => {
    if (v === undefined) delete extra[k];
    else extra[k] = v;
  };
  set("toolEvents", m.toolEvents?.length ? m.toolEvents.map((e) => boundToolEvent(e)) : undefined);
  set("turnId", m.turnId || undefined);
  set("changedFiles", m.changedFiles?.length ? m.changedFiles.slice(0, 500) : undefined);
  set("usage", m.usage || undefined);
  set("web", m.web || undefined);
  set("notice", m.notice || undefined);
  set("plan", m.plan ? true : undefined);
  set("networkTaskId", m.networkTaskId || undefined);
  return {
    messageId: m.id,
    role: m.role,
    content: cut(m.content ?? "", MESSAGE_MAX_CHARS),
    createdAtMs: Math.max(0, Math.floor(m.timestamp || 0)),
    updatedAtMs,
    ...(m.inProgress ? { inProgress: true } : {}),
    ...(Object.keys(extra).length ? { extra } : {}),
  };
}

/** The portal's message as this app keeps it. */
export function fromSyncMessage(s: SyncMessage): ChatMessage {
  const m: ChatMessage = { id: s.messageId, role: s.role, content: s.content, timestamp: s.createdAtMs };
  const x = s.extra ?? {};
  if (Array.isArray(x.toolEvents)) m.toolEvents = x.toolEvents as ToolEvent[];
  if (typeof x.turnId === "string") m.turnId = x.turnId;
  if (Array.isArray(x.changedFiles)) m.changedFiles = x.changedFiles as string[];
  if (x.usage && typeof x.usage === "object") m.usage = x.usage as ChatMessage["usage"];
  if (x.web && typeof x.web === "object") m.web = x.web as ChatMessage["web"];
  if (typeof x.notice === "string") m.notice = x.notice;
  if (x.plan === true) m.plan = true;
  if (typeof x.networkTaskId === "string") m.networkTaskId = x.networkTaskId;
  if (Object.keys(x).some((k) => !KNOWN_EXTRA.has(k))) m.syncExtra = { ...x };
  if (s.inProgress) m.inProgress = true;
  return m;
}

/** The `extra` keys this app reads into a ChatMessage; any other key is kept in `syncExtra`. */
const KNOWN_EXTRA = new Set(["toolEvents", "turnId", "changedFiles", "usage", "web", "notice", "plan", "networkTaskId"]);

/** A short fingerprint of what the portal would hold for the message (not its times). */
export function fingerprint(s: Pick<SyncMessage, "role" | "content" | "inProgress" | "extra">): string {
  const text = JSON.stringify([s.role, s.content, s.inProgress === true, s.extra ?? null]);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${text.length.toString(36)}.${(h >>> 0).toString(36)}`;
}

/** The chat's project and mode, as synced (sealed on the portal). */
export function chatMeta(c: Conversation): Record<string, unknown> | null {
  const meta: Record<string, unknown> = {};
  if (c.projectRoot) meta.projectRoot = c.projectRoot;
  if (c.permissionMode) meta.permissionMode = c.permissionMode;
  if (c.handoff?.note) meta.handoff = { note: c.handoff.note, at: c.handoff.at };
  return Object.keys(meta).length ? meta : null;
}

/** Chats that sync: the app's own (a chat the portal already runs, portalConversationId, is there). */
export function syncable(c: Conversation): boolean {
  return !c.portalConversationId && c.messages.length > 0;
}

/** What to push: messages that differ from what the portal has, and the title/meta if changed. */
export function changesToPush(c: Conversation, rec: SyncRecord | undefined, nowMs: number): {
  messages: SyncMessage[];
  title?: string;
  meta?: Record<string, unknown> | null;
} {
  const pushed = rec?.pushed ?? {};
  const messages: SyncMessage[] = [];
  for (const m of c.messages) {
    if (m.role !== "user" && m.role !== "assistant" && m.role !== "system") continue;
    const s = toSyncMessage(m, nowMs);
    if (pushed[m.id] !== fingerprint(s)) messages.push(s);
  }
  const meta = chatMeta(c);
  const metaKey = JSON.stringify(meta);
  return {
    messages,
    ...(c.title && c.title !== rec?.title ? { title: c.title.slice(0, 200) } : {}),
    ...(metaKey !== (rec?.meta ?? "null") ? { meta } : {}),
  };
}

/** Requests of at most BATCH_MAX_MESSAGES messages and about BATCH_MAX_CHARS of JSON each. */
export function batches(msgs: SyncMessage[], maxCount = BATCH_MAX_MESSAGES, maxChars = BATCH_MAX_CHARS): SyncMessage[][] {
  const out: SyncMessage[][] = [];
  let cur: SyncMessage[] = [];
  let size = 0;
  for (const m of msgs) {
    const n = JSON.stringify(m).length;
    if (cur.length && (cur.length >= maxCount || size + n > maxChars)) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(m);
    size += n;
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * The portal's copy merged into this one (three-way, with what was last pushed as the base): a
 * message only the portal has is added in time order; one this app hasn't changed since its last
 * push takes the portal's version; one changed here is kept (it is pushed next). Messages only
 * here stay. The title follows the same rule. Returns the merged chat (a copy; null when nothing
 * changes here) and the record's new fingerprints and title.
 */
export function mergeFromServer(
  local: Conversation,
  server: { title: string; updatedAtMs: number; messages: SyncMessage[] },
  rec: SyncRecord,
): { conversation: Conversation | null; pushed: Record<string, string>; title: string } {
  const merged: Conversation = JSON.parse(JSON.stringify(local));
  const pushed = { ...rec.pushed };
  const byId = new Map(merged.messages.map((m, i) => [m.id, i]));
  let changed = false;
  for (const s of server.messages) {
    const fp = fingerprint(s);
    const i = byId.get(s.messageId);
    if (i === undefined) {
      const m = fromSyncMessage(s);
      // In time order (after any message at the same time).
      let at = merged.messages.length;
      while (at > 0 && merged.messages[at - 1].timestamp > m.timestamp) at--;
      merged.messages.splice(at, 0, m);
      byId.clear();
      merged.messages.forEach((x, j) => byId.set(x.id, j));
      changed = true;
    } else {
      const mine = fingerprint(toSyncMessage(merged.messages[i], 0));
      if (mine === fp) { pushed[s.messageId] = fp; continue; }
      if (mine === rec.pushed[s.messageId]) {
        merged.messages[i] = fromSyncMessage(s);
        changed = true;
      } else continue; // changed here since the last push: kept, pushed next
    }
    pushed[s.messageId] = fp;
  }
  let title = rec.title ?? local.title;
  if (server.title && server.title !== merged.title && (rec.title === undefined || merged.title === rec.title)) {
    merged.title = server.title;
    changed = true;
  }
  if (server.title) title = server.title;
  if (!changed) return { conversation: null, pushed, title };
  merged.updatedAt = Math.max(merged.updatedAt, server.updatedAtMs);
  return { conversation: merged, pushed, title };
}

/** A chat that exists only on the portal, as this app keeps it. */
export function conversationFromServer(head: { conversationId: string; title: string; source: SyncSource; createdAtMs: number; updatedAtMs: number; meta?: Record<string, unknown> | null }, messages: SyncMessage[]): Conversation {
  const c: Conversation = {
    id: head.conversationId,
    title: head.title,
    messages: messages.map(fromSyncMessage),
    createdAt: head.createdAtMs,
    updatedAt: head.updatedAtMs,
    source: head.source,
  };
  if (typeof head.meta?.projectRoot === "string") c.projectRoot = head.meta.projectRoot;
  if (typeof head.meta?.permissionMode === "string") c.permissionMode = head.meta.permissionMode as Conversation["permissionMode"];
  const handoff = handoffFromMeta(head.meta);
  if (handoff) c.handoff = handoff;
  return c;
}

/** The handoff note in a synced chat's meta (workstream.ts), if it's well formed. */
export function handoffFromMeta(meta: Record<string, unknown> | null | undefined): Conversation["handoff"] | undefined {
  const h = meta?.handoff as { note?: unknown; at?: unknown } | undefined;
  if (typeof h?.note !== "string" || !h.note || typeof h.at !== "number" || !Number.isFinite(h.at)) return undefined;
  return { note: h.note.slice(0, 400), at: h.at };
}

/** Retry after a failed push: 5 s, 15 s, 1 min, then every 5 min. */
export function retryDelayMs(attempt: number): number {
  return [5_000, 15_000, 60_000][attempt] ?? 300_000;
}
