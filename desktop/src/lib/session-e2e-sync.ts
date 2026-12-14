// Code sessions' account copies for accounts with end-to-end encrypted chats (docs/chat-e2e.md).
//
// The provider sends every Code session's transcript to the account (src/apps/ide/session-account-sync.ts),
// but it has no chat key and never gets one: for an E2E account the portal refuses its plaintext copy.
// This app holds the key (unwrapped in memory by chat-e2e.ts; the device key is non-extractable), so it
// sends the same copy sealed, exactly like a synced chat: one message envelope per message (content and
// extra together), the title and meta as field envelopes. It reads the transcripts from the local
// provider (GET /v1/ide/code/remote/transcript), so no key ever reaches the provider, its disk or its logs.
//
// It also applies what was sent from the iPhone or another desktop while this Mac was away
// (GET /portal/api/code/e2e-inbox): sealed messages run here as one turn, a sealed new title renames
// the session; then the portal is told (POST …/done). They go through the provider's inbox route
// (POST /v1/ide/code/remote/e2e-inbox), which checks them like any other remote message.
//
// Nothing happens unless the account has E2E on and this device holds the current key (pushMode gives
// a kid): with E2E off the provider sends the copy itself; locked, nothing is sent at all.
import type { ChatSyncCrypto } from "./chat-e2e";
import type { Envelope, TurnKeyWrap } from "./chat-e2e-crypto";
import type { SyncMessage } from "./chat-sync";

/** The portal's per-request limits (conversation-sync.ts), less room for the envelopes. */
const BATCH_MESSAGES = 100;
const BATCH_BYTES = 2_500_000;
/** Batches per run (the rest goes on the next run). */
const BATCHES_PER_RUN = 8;
const SYNC_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** The placeholder the portal returns in place of a sealed message's content. */
export const SESSION_E2E_PLACEHOLDER_PREFIX = "[End-to-end encrypted";

/** One transcript message as the provider gives it (code-remote.ts RemoteMessage, paths already scrubbed). */
export interface TranscriptMessage {
  id: string;
  role: "user" | "assistant" | "note";
  content: string;
  at: number;
  by?: string;
  turnId?: string;
  steps?: unknown[];
  changedFiles?: string[];
  undone?: boolean;
  plan?: boolean;
  answerAt?: number;
}

/** GET /v1/ide/code/remote/transcript (code-remote.ts AccountTranscript). */
export interface SessionTranscript {
  session: { id: string; title: string; model: string; mode: string; projectName: string; branch: string | null; origin: string; createdAt: number; updatedAt: number };
  messages: TranscriptMessage[];
}

/** A session as the provider's snapshot lists it. */
export interface ListedSession {
  id: string;
  updatedAt: number;
  chatId?: string;
}

/** GET /portal/api/code/e2e-inbox: one session's sealed messages and title, waiting for this Mac. */
export interface InboxItem {
  sessionId: string;
  agentId: string;
  conversationId: string;
  atMs: number;
  /** `stepUp`: the portal's assertion for a message sent with a step-up, bound to its id and envelope (the Mac checks it). */
  messages: Array<{ messageId: string; createdAtMs: number; e2e: Envelope; stepUp?: string }>;
  missing?: string[];
  title?: { e2e: Envelope; atMs: number };
}

interface SessionState {
  at: number;
  head: string;
  msgs: Record<string, string>;
  stop?: "not_found" | "full";
}
/** What was sent, per session (hashes only; kept on this device). */
export type SessionSyncState = Record<string, SessionState>;

export interface SessionE2ESyncDeps {
  crypto: Pick<ChatSyncCrypto, "pushMode" | "sealMessage" | "sealField" | "openMessage" | "openField">;
  local: {
    sessions(accountId: string): Promise<ListedSession[]>;
    transcript(accountId: string, sessionId: string): Promise<SessionTranscript | null>;
    /**
     * POST /v1/ide/code/remote/e2e-inbox on this Mac's provider: what waited, opened here, with the
     * sealed originals. The provider checks it like every other remote message ("Code from your
     * phone", the Full-access switch and step-up). `dropped`: refused for good (the session says why).
     */
    inbox(body: Record<string, unknown>): Promise<{ status?: string; error?: string; dropped?: boolean }>;
  };
  portal: {
    /** PUT /portal/api/conversations/:id/sync; throws with `status` (and `code`) on a refusal. */
    push(conversationId: string, body: Record<string, unknown>): Promise<unknown>;
    inbox(): Promise<{ items: InboxItem[] }>;
    done(sessionId: string, body: { messageIds: string[]; titleAtMs?: number }): Promise<unknown>;
  };
  state: { load(accountId: string): Promise<SessionSyncState | undefined>; save(accountId: string, s: SessionSyncState): Promise<void> };
  now?: () => number;
  /** Counts and statuses only: never content, never keys. */
  log?: (msg: string) => void;
}

const enc = new TextEncoder();
async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const hash = async (v: unknown) => (await sha256Hex(JSON.stringify(v))).slice(0, 16);

/** The message id the account keeps: the transcript's own, or one made from it (as the provider's copy does). */
export async function accountMessageId(id: string): Promise<string> {
  return SYNC_ID.test(id) ? id : `m-${(await sha256Hex(id)).slice(0, 40)}`;
}

/** A transcript message as the account's conversation keeps it (the same as session-account-sync.ts accountMessage). */
export async function accountMessage(m: TranscriptMessage, updatedAtMs: number): Promise<SyncMessage> {
  return {
    messageId: await accountMessageId(m.id),
    role: m.role === "note" ? "system" : m.role,
    content: m.content,
    createdAtMs: Math.max(0, Math.floor(m.at)),
    updatedAtMs: Math.max(0, Math.floor(updatedAtMs)),
    extra: {
      ranIn: "mac",
      ...(m.role === "note" ? { note: true } : {}),
      ...(m.by ? { by: m.by } : {}),
      ...(m.turnId ? { turnId: m.turnId } : {}),
      ...(m.steps?.length ? { steps: m.steps } : {}),
      ...(m.changedFiles?.length ? { changedFiles: m.changedFiles } : {}),
      ...(m.undone ? { undone: true } : {}),
      ...(m.plan ? { plan: true } : {}),
      ...(m.answerAt !== undefined ? { answerAt: m.answerAt } : {}),
    },
  };
}

/** The conversation's head (the same as session-account-sync.ts accountHead): sealed before it leaves. */
export function accountHead(t: SessionTranscript): { title: string; createdAtMs: number; meta: Record<string, unknown> } {
  const s = t.session;
  return {
    title: (s.title || "New session").slice(0, 200),
    createdAtMs: Math.max(0, Math.floor(s.createdAt)),
    meta: { codeSession: { sessionId: s.id, model: s.model, mode: s.mode, projectName: s.projectName, branch: s.branch, origin: s.origin, fromMac: true } },
  };
}

// ---- Readers (the account copy of a session on another Mac) ----

/** A message of a session's account copy as the portal returns it (code-failover.ts items()). */
export interface AccountItem {
  id: string;
  role: "user" | "assistant" | "event";
  content: string;
  at: number;
  e2e?: Envelope;
  e2eRole?: "user" | "assistant" | "system";
  [k: string]: unknown;
}

/** A web turn's key id (docs/chat-e2e.md "Web turns"). */
export const isWebTurnKid = (kid: unknown): boolean => typeof kid === "string" && kid.startsWith("w_");

/** Sealed by a device under a chat key: not a cloud turn's key (t_…, `w`) nor a web turn's (w_…, `pw`). */
export function sealedByDevice(env: Envelope | null | undefined): boolean {
  if (!env || typeof env.kid !== "string") return false;
  return !env.kid.startsWith("t_") && !env.kid.startsWith("w_") && env.w === undefined && env.pw === undefined;
}

/**
 * A sealed item opened here and read as the portal reads a plain one (code-failover.ts items()). One
 * that can't be opened (no key, tampered) stays as it came: the placeholder, never garbage.
 */
export async function openAccountItem(c: Pick<ChatSyncCrypto, "openMessage">, conversationId: string, item: AccountItem): Promise<AccountItem> {
  if (!item.e2e || !item.e2eRole) return item;
  let opened: SyncMessage;
  // A web turn (docs/chat-e2e.md "Web turns"): opened with this device's key, and marked as sent from the web.
  const web = isWebTurnKid(item.e2e.kid);
  try {
    opened = await c.openMessage(conversationId, { messageId: item.id, role: item.e2eRole, content: "", createdAtMs: item.at, updatedAtMs: item.e2e.t ?? item.at, e2e: item.e2e }, { webTurns: true });
  } catch {
    return item;
  }
  const x = opened.extra ?? null;
  const content = opened.content;
  return {
    id: item.id,
    role: item.e2eRole === "system" || x?.note === true ? "event" : item.e2eRole,
    content: content.length > 4_000 ? `${content.slice(0, 3_999)}…` : content,
    at: item.at,
    ...(x?.ranIn === "cloud" ? { by: "remote", ranIn: "cloud" } : {}),
    ...(typeof x?.turnId === "string" ? { turnId: x.turnId } : {}),
    ...(Array.isArray(x?.steps) ? { steps: (x!.steps as unknown[]).slice(0, 50) } : {}),
    ...(web && item.e2eRole === "user" ? { by: "web" } : typeof x?.by === "string" && item.e2eRole === "user" ? { by: x.by } : {}),
    ...(Array.isArray(x?.changedFiles) ? { changedFiles: (x!.changedFiles as unknown[]).filter((f): f is string => typeof f === "string").slice(0, 50) } : {}),
    ...(x?.undone === true ? { undone: true } : {}),
    ...(x?.plan === true ? { plan: true } : {}),
    ...(typeof x?.answerAt === "number" && content.length <= 4_000 ? { answerAt: x.answerAt } : {}),
  };
}

/**
 * A session snapshot or messages page from the account copy, opened (its items and sealed title).
 * Returns the same object shape; untouched when nothing in it is sealed.
 */
export async function openAccountRead<T>(c: Pick<ChatSyncCrypto, "openMessage" | "openField">, raw: T): Promise<T> {
  const r = raw as { conversationId?: unknown; tail?: unknown; items?: unknown; session?: { title?: unknown; e2eTitle?: unknown } } | null;
  if (!r || typeof r !== "object" || typeof r.conversationId !== "string") return raw;
  const conv = r.conversationId;
  const open = async (list: unknown) => Array.isArray(list) ? Promise.all(list.map((i) => (i && typeof i === "object" && (i as AccountItem).e2e ? openAccountItem(c, conv, i as AccountItem) : i))) : list;
  const out: Record<string, unknown> = { ...(r as object) };
  if (Array.isArray(r.tail)) out.tail = await open(r.tail);
  if (Array.isArray(r.items)) out.items = await open(r.items);
  if (r.session && typeof r.session === "object" && r.session.e2eTitle) {
    const title = await c.openField(conv, "title", r.session.e2eTitle as Envelope).catch(() => null);
    out.session = { ...r.session, ...(typeof title === "string" && title ? { title } : {}) };
  }
  return out as T;
}

/**
 * A message for an end-to-end encrypted session whose Mac is away, sealed here (the portal keeps it
 * for that Mac's app). null: this device can't seal (E2E off, or no key): send it as usual.
 */
export async function sealAwayMessage(c: Pick<ChatSyncCrypto, "pushMode" | "sealMessage">, conversationId: string, text: string, now = Date.now()): Promise<{ messageId: string; createdAtMs: number; envelope: Envelope } | null> {
  const mode = await c.pushMode().catch(() => "locked" as const);
  if (typeof mode !== "object") return null;
  const messageId = `cq-${crypto.randomUUID()}`;
  const createdAtMs = Math.floor(now);
  const sealed = await c.sealMessage(conversationId, { messageId, role: "user", content: text, createdAtMs, updatedAtMs: createdAtMs, extra: null });
  return { messageId, createdAtMs, envelope: sealed.e2e! };
}

/** How much history a cloud turn gets (the portal's HISTORY_MESSAGES and limits, e2e-turn.ts turnHistory). */
const CLOUD_TURN_HISTORY = 40;
const CLOUD_TURN_MESSAGE_CHARS = 32_000;
const CLOUD_TURN_TOTAL_CHARS = 400_000;

/**
 * What the cloud needs to run this message (docs/chat-e2e.md "Cloud turns"): the session's recent
 * history as opened here (user and assistant turns, newest last, ending with `text`) and a one-time
 * turn key wrapped under the current chat key. null: this device can't make one.
 */
export async function cloudTurnFor(
  c: Pick<ChatSyncCrypto, "turnKey">,
  conversationId: string,
  tail: Array<{ role: string; content: string }>,
  text: string,
): Promise<{ turnKid: string; turnKey: string; wrap: TurnKeyWrap; history: Array<{ role: "user" | "assistant"; content: string }> } | null> {
  if (!c.turnKey) return null;
  const earlier = tail
    .filter((m): m is { role: "user" | "assistant"; content: string } => (m.role === "user" || m.role === "assistant") && !!m.content && !m.content.startsWith(SESSION_E2E_PLACEHOLDER_PREFIX))
    .map((m) => ({ role: m.role, content: m.content.slice(0, CLOUD_TURN_MESSAGE_CHARS) }));
  const history = [...earlier, { role: "user" as const, content: text.slice(0, CLOUD_TURN_MESSAGE_CHARS) }].slice(-CLOUD_TURN_HISTORY);
  while (history.length > 1 && history.reduce((n, m) => n + m.content.length, 0) > CLOUD_TURN_TOTAL_CHARS) history.shift();
  const key = await c.turnKey(conversationId).catch(() => null);
  return key ? { ...key, history } : null;
}

/**
 * The first message of a new end-to-end encrypted cloud session (docs/chat-e2e.md "Sessions started
 * in the cloud"): the portal made the session first (its id is in every AAD), so the message is
 * sealed here under the current key, with a one-time turn key and no earlier history, as the "message"
 * command's arguments; and the session's title, sealed (the portal keeps none in the clear), as the
 * "settings" command's. null: this device can't seal (no key yet).
 */
export async function sealedFirstMessage(
  c: Pick<ChatSyncCrypto, "pushMode" | "sealMessage" | "sealField" | "turnKey">,
  sessionId: string,
  text: string,
  title: string,
  now = Date.now(),
): Promise<{ message: { sessionId: string; e2e: { messageId: string; createdAtMs: number; envelope: Envelope }; cloud: NonNullable<Awaited<ReturnType<typeof cloudTurnFor>>> }; title: { sessionId: string; e2eTitle: Envelope } | null } | null> {
  const e2e = await sealAwayMessage(c, sessionId, text, now);
  if (!e2e) return null;
  const cloud = await cloudTurnFor(c, sessionId, [], text);
  if (!cloud) return null;
  const name = title.replace(/\s+/g, " ").trim().slice(0, 120);
  const e2eTitle = name ? await c.sealField(sessionId, "title", name).catch(() => null) : null;
  return { message: { sessionId, e2e, cloud }, title: e2eTitle ? { sessionId, e2eTitle } : null };
}

const statusOf = (err: unknown) => (err as { status?: unknown } | null)?.status;
const codeOf = (err: unknown) => (err as { code?: unknown } | null)?.code;

export class SessionE2ESync {
  private running: Promise<void> | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: SessionE2ESyncDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** One pass for this account (one at a time; a call meanwhile returns the running one). */
  run(accountId: string): Promise<void> {
    if (this.running) return this.running;
    this.running = this.runOnce(accountId)
      .catch((e) => this.deps.log?.(`session e2e sync: ${String(statusOf(e) ?? "error")}`))
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private async runOnce(accountId: string): Promise<void> {
    const mode = await this.deps.crypto.pushMode();
    // Off: the provider sends the copy itself. Locked (no key yet): nothing, never plaintext.
    if (typeof mode !== "object") return;
    const sessions = await this.deps.local.sessions(accountId).catch(() => null);
    if (!sessions) return;
    const state = (await this.deps.state.load(accountId).catch(() => undefined)) ?? {};
    let budget = BATCHES_PER_RUN;
    const due = sessions
      .filter((s) => typeof s?.id === "string" && !s.chatId && !state[s.id]?.stop && state[s.id]?.at !== s.updatedAt)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    for (const s of due) {
      if (budget <= 0) break;
      const t = await this.deps.local.transcript(accountId, s.id).catch(() => null);
      if (!t) continue;
      const out = await this.sendSession(state, t, budget);
      budget -= out.batches;
      await this.deps.state.save(accountId, state).catch(() => undefined);
      if (out.stop) break;
    }
    await this.applyInbox(accountId, new Set(sessions.map((s) => s.id)));
  }

  /** Sends what the portal lacks of one session, sealed, within `budget` batches. */
  private async sendSession(state: SessionSyncState, t: SessionTranscript, budget: number): Promise<{ batches: number; stop?: boolean }> {
    const sid = t.session.id;
    const st = (state[sid] ??= { at: 0, head: "", msgs: {} });
    const head = accountHead(t);
    const headHash = await hash(head);
    const nowMs = Math.floor(this.now());
    const changed: SyncMessage[] = [];
    const hashes = new Map<string, string>();
    for (const m of t.messages ?? []) {
      const h = await hash(m);
      const msgId = await accountMessageId(m.id);
      if (st.msgs[msgId] === h) continue;
      // Always newer than any earlier copy: a plaintext one the provider sent before E2E was on is replaced.
      changed.push(await accountMessage(m, Math.max(nowMs, m.at)));
      hashes.set(msgId, h);
    }
    let batches = 0;
    let sentHead = st.head === headHash;
    let i = 0;
    while (i < changed.length || !sentHead) {
      if (batches >= budget) return { batches };
      const batch: SyncMessage[] = [];
      let bytes = 0;
      while (i < changed.length && batch.length < BATCH_MESSAGES) {
        const sealed = await this.deps.crypto.sealMessage(sid, changed[i]);
        const size = JSON.stringify(sealed).length;
        if (batch.length && bytes + size > BATCH_BYTES) break;
        batch.push(sealed);
        bytes += size;
        i++;
      }
      const body: Record<string, unknown> = { source: "editor", codeSession: true, messages: batch };
      if (!sentHead) {
        body.createdAtMs = head.createdAtMs;
        body.e2eTitle = await this.deps.crypto.sealField(sid, "title", head.title);
        body.e2eMeta = await this.deps.crypto.sealField(sid, "meta", head.meta);
      }
      batches++;
      try {
        await this.deps.portal.push(sid, body);
      } catch (err) {
        const status = statusOf(err);
        if (status === 404) {
          st.stop = "not_found";
          return { batches };
        }
        if (status === 413 && codeOf(err) === "conversation_full") {
          st.stop = "full";
          return { batches };
        }
        // Signed out, offline, or refused (e2e_required: the key changed under us): next run.
        this.deps.log?.(`session e2e sync: push ${String(status ?? "failed")}`);
        return { batches, stop: true };
      }
      for (const m of batch) st.msgs[m.messageId] = hashes.get(m.messageId)!;
      if (!sentHead) {
        st.head = headHash;
        sentHead = true;
      }
    }
    st.at = t.session.updatedAt;
    return { batches };
  }

  /** What was sent while this Mac was away, opened and applied to its sessions here, then cleared on the portal. */
  private async applyInbox(accountId: string, mine: Set<string>): Promise<void> {
    const r = await this.deps.portal.inbox().catch(() => null);
    for (const item of r?.items ?? []) {
      if (!mine.has(item.sessionId)) continue;
      const done: { messageIds: string[]; titleAtMs?: number } = { messageIds: [...(item.missing ?? [])] };
      if (item.title) {
        const title = await this.deps.crypto.openField(item.conversationId, "title", item.title.e2e).catch(() => null);
        if (typeof title !== "string" || !title.trim()) done.titleAtMs = item.title.atMs; // can't be opened: dropped
        else {
          const a = await this.deps.local.inbox({ requestedBy: accountId, sessionId: item.sessionId, title: title.replace(/\s+/g, " ").trim().slice(0, 120) }).catch(() => null);
          if (a?.status === "done" || a?.dropped === true) done.titleAtMs = item.title.atMs;
        }
      }
      if (item.messages.length) {
        const texts: string[] = [];
        const ids: string[] = [];
        const sealed: Array<{ messageId: string; envelope: Envelope; stepUp?: string }> = [];
        for (const m of [...item.messages].sort((a, b) => a.createdAtMs - b.createdAtMs)) {
          ids.push(m.messageId);
          // Only what a device sealed under a chat key runs here: never a cloud reply's turn key (t_…)
          // or a web turn's (w_…), which the portal or anyone with a device's public key could make.
          if (!sealedByDevice(m.e2e)) {
            this.deps.log?.("session e2e sync: a waiting message wasn't sealed by a device: dropped");
            continue;
          }
          const opened = await this.deps.crypto.openMessage(item.conversationId, { messageId: m.messageId, role: "user", content: "", createdAtMs: m.createdAtMs, updatedAtMs: m.e2e.t ?? m.createdAtMs, e2e: m.e2e }).catch(() => null);
          if (opened?.content.trim()) {
            texts.push(opened.content);
            sealed.push({ messageId: m.messageId, envelope: m.e2e, ...(m.stepUp ? { stepUp: m.stepUp } : {}) });
          } else this.deps.log?.("session e2e sync: a waiting message couldn't be opened");
        }
        // One turn for what waited (as the portal does for a plain session's messages).
        const a = texts.length ? await this.deps.local.inbox({ requestedBy: accountId, sessionId: item.sessionId, text: texts.join("\n\n").slice(0, 32_000), sealed }).catch(() => null) : { status: "done" };
        if (a?.status === "done" || a?.dropped === true) done.messageIds.push(...ids);
        else if (a?.status === "refused") this.deps.log?.(`session e2e sync: waiting messages refused (${String(a.error ?? "refused")})`);
      }
      if (done.messageIds.length || done.titleAtMs !== undefined) await this.deps.portal.done(item.sessionId, done).catch(() => undefined);
    }
  }
}
