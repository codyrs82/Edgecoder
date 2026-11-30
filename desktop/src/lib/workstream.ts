// Continuity between Code chats (docs: site-docs/guide/ide-integration.md, "Workstream briefing").
//
// At the end of each Code turn the chat keeps a handoff note: where it left off, the reply's last
// paragraph cut to ~200 characters (Conversation.handoff). It syncs with the chat to your account
// (chat-sync.ts chatMeta). Each Code turn sends the project's other chats (this Mac's and the ones
// synced from your other devices) with their notes, and the provider adds them to the lead's
// workstream briefing (src/apps/ide/workstream-briefing.ts), with the repository's open PRs.

import type { Conversation } from "./types";

export const HANDOFF_MAX_CHARS = 200;
/** At most this many other chats go with a turn (the briefing shows the newest few). */
export const MAX_OTHER_CHATS = 20;

function oneLine(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

function clip(s: string, max: number): string {
  const t = oneLine(s);
  return t.length <= max ? t : `${t.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

/**
 * "Where I left off": the reply's last paragraph (usually its summary or next step) as one line of
 * at most `max` characters; code blocks and markdown decoration are dropped. Same rules as the
 * provider's handoffNote.
 */
export function handoffNote(reply: string | undefined | null, max = HANDOFF_MAX_CHARS): string {
  if (!reply) return "";
  const text = reply
    .replace(/```[\s\S]*?(```|$)/g, "\n\n")
    .replace(/\n\n_\(stopped\)_\s*$/, "")
    .trim();
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => oneLine(p.replace(/^\s*(#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/gm, "").replace(/\*\*|__|`/g, "")))
    .filter((p) => p.length > 0);
  const last = paragraphs[paragraphs.length - 1] ?? "";
  const pick = last.length < 24 && paragraphs.length > 1 ? `${paragraphs[paragraphs.length - 2]} ${last}` : last;
  const stopped = /_\(stopped\)_\s*$/.test(reply.trim());
  return clip(stopped ? `(stopped) ${pick}` : pick, max);
}

/** Keep the turn's handoff note on the chat (an empty reply leaves the last one). */
export function recordHandoff(c: Conversation, reply: string, at = Date.now()): void {
  const note = handoffNote(reply);
  if (note) c.handoff = { note, at };
}

/** The chat's handoff: the one it kept, else made from its last reply (older chats). */
export function handoffOf(c: Conversation): string {
  if (c.handoff?.note) return c.handoff.note;
  const last = [...c.messages].reverse().find((m) => m.role === "assistant");
  return handoffNote(last?.content);
}

export interface OtherChat {
  id: string;
  title: string;
  at: number;
  note?: string;
}

/** The project's other Code chats, newest first, for the turn's briefing. */
export function otherChatsFor(all: Conversation[], projectRoot: string, chatId: string | undefined, max = MAX_OTHER_CHATS): OtherChat[] {
  return all
    .filter((c) => c.source === "editor" && c.projectRoot === projectRoot && c.id !== chatId && c.messages.length > 0)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, max)
    .map((c) => {
      const note = handoffOf(c);
      return { id: c.id, title: clip(c.title || "Untitled", 200), at: c.updatedAt, ...(note ? { note } : {}) };
    });
}
