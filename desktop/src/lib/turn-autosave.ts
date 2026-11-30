// Saving a chat while its reply streams, so a crash, quit or update restart loses at most a couple
// of seconds (EditorChatPanel, ChatView). The reply in progress is saved as an assistant message
// marked `inProgress`; the turn's end replaces it (same id). A chat reopened with such a message was
// cut off mid-turn: it shows "Interrupted" with Continue.
import type { ChatMessage, Conversation, ReplyUsage, ToolEvent } from "./types";

/** Saves at most this often while a reply streams; tool calls and approvals save at once. */
export const AUTOSAVE_INTERVAL_MS = 2_000;

/** What Continue sends after an interrupted reply. */
export const CONTINUE_MESSAGE = "Continue where you left off. Your last reply was cut off (the app restarted).";

/** The note an interrupted reply keeps once the chat moves on. */
export const INTERRUPTED_NOTICE = "Interrupted: the app closed before this reply finished.";

/** The streaming reply as the view has it. */
export interface StreamingTurn {
  /** The assistant message's id for this turn (kept when the turn ends). */
  id: string;
  startedAt: number;
  text: string;
  toolEvents?: ToolEvent[];
  turnId?: string;
  changedFiles?: string[];
  usage?: ReplyUsage;
}

/** The reply so far as an assistant message marked in progress. */
export function partialMessage(turn: StreamingTurn): ChatMessage {
  const m: ChatMessage = { id: turn.id, role: "assistant", content: turn.text, timestamp: turn.startedAt, inProgress: true };
  if (turn.toolEvents?.length) m.toolEvents = turn.toolEvents.map((e) => ({ ...e }));
  if (turn.turnId) m.turnId = turn.turnId;
  if (turn.changedFiles?.length) m.changedFiles = [...turn.changedFiles];
  if (turn.usage) m.usage = { ...turn.usage };
  return m;
}

/**
 * A plain copy of the chat with the reply so far as its last message (the live chat isn't
 * changed). With no reply yet (nothing streamed), just the chat: its user message is saved.
 */
export function snapshotWithPartial(convo: Conversation, turn: StreamingTurn | null): Conversation {
  const plain = JSON.parse(JSON.stringify(convo)) as Conversation;
  if (!turn || (!turn.text && !turn.toolEvents?.length)) return plain;
  const partial = JSON.parse(JSON.stringify(partialMessage(turn))) as ChatMessage;
  const i = plain.messages.findIndex((m) => m.id === turn.id);
  if (i >= 0) plain.messages[i] = partial;
  else plain.messages.push(partial);
  plain.updatedAt = Math.max(plain.updatedAt, Date.now());
  return plain;
}

/** The chat was saved mid-reply and that reply never finished: its last message is in progress. */
export function interruptedReply(convo: Pick<Conversation, "messages">): ChatMessage | null {
  const last = convo.messages.at(-1);
  return last?.role === "assistant" && last.inProgress ? last : null;
}

/**
 * Settle replies left in progress (before a new message, or on Continue): each keeps what it had,
 * with a note that it was interrupted. Tool calls that were waiting for an answer can't be
 * answered any more. Returns whether anything changed.
 */
export function settleInterrupted(convo: Conversation): boolean {
  let changed = false;
  for (const m of convo.messages) {
    if (!m.inProgress) continue;
    delete m.inProgress;
    m.notice = [m.notice, INTERRUPTED_NOTICE].filter(Boolean).join("\n");
    if (m.toolEvents) m.toolEvents = m.toolEvents.map((e) => (e.approval_status === "pending" ? { ...e, approval_status: "rejected" } : e));
    changed = true;
  }
  return changed;
}

/** Whether a stream event should be saved right away (a tool call, its result, an approval). */
export function urgentEvent(type: string | undefined): boolean {
  return type === "tool_call" || type === "tool_result" || type === "shell_output" || type === "file_change" || type === "approval" || type === "plan" || type === "turn";
}

export interface Autosaver {
  /** The turn changed: save within the interval (urgent: now). */
  touch(urgent?: boolean): void;
  /** Save now (the user's message, before anything streams). */
  flush(): Promise<void>;
  /** No more saves for this turn; resolves when any save on its way has landed. */
  stop(): Promise<void>;
}

/**
 * Throttled saves of `snapshot()` through `save`. Saves run one after another, so a slow one can't
 * land after a later one; after stop(), none start.
 */
export function createAutosaver(
  snapshot: () => Conversation | null,
  save: (c: Conversation) => Promise<void>,
  opts: { intervalMs?: number; now?: () => number; setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (id: unknown) => void } = {},
): Autosaver {
  const interval = opts.intervalMs ?? AUTOSAVE_INTERVAL_MS;
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  let chain: Promise<void> = Promise.resolve();
  let timer: unknown = null;
  let lastAt = -Infinity;
  let stopped = false;

  const run = (): Promise<void> => {
    if (timer != null) { clearTimer(timer); timer = null; }
    if (stopped) return chain;
    lastAt = now();
    chain = chain.then(async () => {
      if (stopped) return;
      const c = snapshot();
      if (c) await save(c).catch(() => {});
    });
    return chain;
  };

  return {
    touch(urgent = false) {
      if (stopped) return;
      const wait = urgent ? 0 : Math.max(0, lastAt + interval - now());
      if (wait === 0) void run();
      else if (timer == null) timer = setTimer(() => { timer = null; void run(); }, wait);
    },
    flush: () => run(),
    stop() {
      stopped = true;
      if (timer != null) { clearTimer(timer); timer = null; }
      return chain;
    },
  };
}
