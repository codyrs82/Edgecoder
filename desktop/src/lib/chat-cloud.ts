// Chat sync with your account (site-docs/guide/ide-integration.md, "Where chats are kept"): every saved Chat and Code conversation is
// written through to the portal (debounced, ~2 s), and newer server state is pulled on launch and
// when a chat opens. The portal holds the message list; this app's IndexedDB is its working copy.
// Nothing syncs while signed out, and a chat claimed by one account never goes to another.
// The decisions (what changed, how a pull merges) are in chat-sync.ts.
import {
  batches, changesToPush, conversationFromServer, fingerprint, handoffFromMeta, mergeFromServer, retryDelayMs, syncable, toSyncMessage,
  type SyncMessage, type SyncRecord, type SyncSource,
} from "./chat-sync";
import type { Conversation } from "./types";
import type { Envelope } from "./chat-e2e-crypto";
import type { ChatSyncCrypto } from "./chat-e2e";

export const PUSH_DEBOUNCE_MS = 2_000;

export interface ServerHead {
  conversationId: string;
  title: string;
  source: SyncSource | null;
  createdAtMs: number;
  updatedAtMs: number;
  /** Archived on the portal (any app); absent while in the main list. */
  archivedAtMs?: number;
}

/** A failed call's HTTP status (api.ts portalSyncCall; 0: no answer). */
export function statusOf(err: unknown): number | undefined {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : undefined;
}

/** One page of GET /portal/api/conversations/:id/sync. */
export interface PulledPage {
  /** e2eTitle/e2eMeta: end-to-end encrypted (docs/chat-e2e.md); `title` is then a placeholder. */
  conversation: ServerHead & { meta: Record<string, unknown> | null; e2eTitle?: Envelope | null; e2eMeta?: Envelope | null };
  messages: SyncMessage[];
  next: { createdAtMs: number; messageId: string } | null;
}

export interface ChatCloudDeps {
  api: {
    push(id: string, body: { source: SyncSource; title?: string; createdAtMs?: number; meta?: Record<string, unknown> | null; e2eTitle?: Envelope; e2eMeta?: Envelope | null; messages: SyncMessage[] }): Promise<{ applied: string[]; skipped: string[]; updatedAtMs: number }>;
    index(): Promise<{ conversations: ServerHead[]; complete: boolean }>;
    pull(id: string, after?: { createdAtMs: number; messageId: string }): Promise<PulledPage>;
    remove(id: string): Promise<void>;
  };
  local: {
    load(id: string): Promise<Conversation | undefined>;
    list(): Promise<Conversation[]>;
    /** Write without telling the sync (a pulled copy isn't pushed back). */
    write(c: Conversation): Promise<void>;
    /** Delete here only (deleted on another device). */
    remove(id: string): Promise<void>;
    getRecord(id: string): Promise<SyncRecord | undefined>;
    putRecord(r: SyncRecord): Promise<void>;
    removeRecord(id: string): Promise<void>;
  };
  /** Chats waiting to be pushed, and deletes waiting to reach the portal (kept across restarts). */
  queue: { load(): { push: string[]; remove: string[] }; save(q: { push: string[]; remove: string[] }): void };
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
  /** A pulled chat changed here (the open view may reload it). */
  onPulled?: (c: Conversation) => void;
  /**
   * End-to-end encryption (docs/chat-e2e.md, chat-e2e.ts). Without it nothing is encrypted, and
   * pulled messages that are encrypted are left out (never shown as empty).
   */
  crypto?: ChatSyncCrypto;
  /** Pulled messages or titles that couldn't be opened (wrong or unknown key, tampered with). */
  onUndecryptable?: (conversationId: string, count: number) => void;
}

type PushMode = "plain" | "locked" | { kid: string };

export class ChatCloud {
  private userId: string | null = null;
  private timers = new Map<string, unknown>();
  private retryTimer: unknown = null;
  private attempt = 0;
  private busy = new Map<string, Promise<void>>();
  /** Chats pushed since the last index was read (pullAll doesn't take them for deleted). */
  private pushedSince = new Set<string>();
  private lastStamp = 0;
  private q: { push: Set<string>; remove: Set<string> };
  private now: () => number;
  private setTimer: (fn: () => void, ms: number) => unknown;
  private clearTimer: (id: unknown) => void;

  constructor(private deps: ChatCloudDeps) {
    const q = deps.queue.load();
    this.q = { push: new Set(q.push), remove: new Set(q.remove) };
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  }

  get signedInAs(): string | null { return this.userId; }

  private saveQueue() {
    this.deps.queue.save({ push: [...this.q.push], remove: [...this.q.remove] });
  }

  /**
   * Signed in: claim this device's chats that never reached an account, push what waits, then pull
   * what changed elsewhere. A chat is an account item: one made here before sign-in (or never saved
   * again since) goes up too, so the web and the iPhone list it as well.
   */
  async start(userId: string): Promise<void> {
    this.userId = userId;
    this.attempt = 0;
    await this.claimUnsynced().catch(() => {});
    await this.flush();
    await this.pullAll().catch(() => {});
  }

  /**
   * Queue every local chat with messages that this account hasn't got yet: no sync record, or this
   * account's record with nothing pushed. A chat claimed by another account is left alone.
   */
  private async claimUnsynced(): Promise<void> {
    const user = this.userId;
    if (!user) return;
    for (const c of await this.deps.local.list()) {
      if (this.userId !== user) return;
      if (!syncable(c) || this.q.push.has(c.id)) continue;
      const rec = await this.deps.local.getRecord(c.id);
      if (rec && (rec.userId !== user || rec.full || Object.keys(rec.pushed).length > 0)) continue;
      await this.noteSaved(c);
    }
  }

  /**
   * Of these local chats, the ones claimed by another account (signed in only): lists show the
   * signed-in account's chats, so these are left out until that account signs in again.
   */
  async otherAccountIds(ids: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    const user = this.userId;
    if (!user) return out;
    for (const id of ids) {
      const rec = await this.deps.local.getRecord(id);
      if (rec && rec.userId !== user) out.add(id);
    }
    return out;
  }

  /** Signed out: nothing syncs (the queue is kept; each chat stays with its own account). */
  stop(): void {
    this.userId = null;
    for (const t of this.timers.values()) this.clearTimer(t);
    this.timers.clear();
    if (this.retryTimer != null) { this.clearTimer(this.retryTimer); this.retryTimer = null; }
  }

  /** A chat was saved here: claim it for this account (first time) and push it within ~2 s. */
  async noteSaved(c: Conversation): Promise<void> {
    const user = this.userId;
    if (!user || !syncable(c)) return;
    const rec = await this.deps.local.getRecord(c.id);
    if (rec && rec.userId !== user) return;
    if (!rec) await this.deps.local.putRecord({ id: c.id, userId: user, pushed: {} });
    this.schedulePush(c.id);
  }

  private schedulePush(id: string) {
    this.q.push.add(id);
    this.saveQueue();
    const t = this.timers.get(id);
    if (t != null) this.clearTimer(t);
    this.timers.set(id, this.setTimer(() => { this.timers.delete(id); void this.push(id); }, PUSH_DEBOUNCE_MS));
  }

  /** How to push now. A failure to tell counts as locked: plaintext is never sent by mistake. */
  private async mode(): Promise<PushMode> {
    if (!this.deps.crypto) return "plain";
    try {
      return await this.deps.crypto.pushMode();
    } catch {
      return "locked";
    }
  }

  /** A chat was deleted here: delete it on the portal too (queued while offline). */
  async noteDeleted(id: string): Promise<void> {
    const rec = await this.deps.local.getRecord(id);
    const t = this.timers.get(id);
    if (t != null) { this.clearTimer(t); this.timers.delete(id); }
    this.q.push.delete(id);
    await this.deps.local.removeRecord(id);
    // Only this account's own chats, and only ones the portal has seen.
    if (!rec || (this.userId && rec.userId !== this.userId) || Object.keys(rec.pushed).length === 0) {
      this.saveQueue();
      return;
    }
    this.q.remove.add(id);
    this.saveQueue();
    if (this.userId) await this.flush();
  }

  /** Push everything queued now (on start, on reconnect, on retry). */
  async flush(): Promise<void> {
    if (!this.userId) return;
    for (const id of [...this.q.remove]) {
      try {
        await this.deps.api.remove(id);
        this.q.remove.delete(id);
      } catch (err) {
        if (statusOf(err) === 404) this.q.remove.delete(id);
        else { this.saveQueue(); this.scheduleRetry(); return; }
      }
    }
    this.saveQueue();
    for (const id of [...this.q.push]) await this.push(id);
  }

  private scheduleRetry() {
    if (this.retryTimer != null || !this.userId) return;
    const ms = retryDelayMs(this.attempt++);
    this.retryTimer = this.setTimer(() => { this.retryTimer = null; void this.flush(); }, ms);
  }

  /** Push one chat's changes (one push per chat at a time). */
  push(id: string): Promise<void> {
    const running = this.busy.get(id);
    if (running) return running.then(() => this.push(id));
    const p = this.pushOnce(id).finally(() => this.busy.delete(id));
    this.busy.set(id, p);
    return p;
  }

  private async pushOnce(id: string): Promise<void> {
    const user = this.userId;
    if (!user) return;
    const c = await this.deps.local.load(id);
    const rec = await this.deps.local.getRecord(id);
    const done = () => { this.q.push.delete(id); this.saveQueue(); };
    if (!c || !syncable(c) || !rec || rec.userId !== user || rec.full) return done();
    const mode = await this.mode();
    // E2E on, but this device can't encrypt yet (waiting for approval): kept queued, never sent plain.
    if (mode === "locked") return void this.scheduleRetry();
    const e2e = mode !== "plain";
    if ((rec.e2e === true) !== e2e) {
      // Turned on (or off): everything is sent again in the new form (docs/chat-e2e.md, migration).
      rec.pushed = {};
      delete rec.title;
      delete rec.meta;
      if (e2e) rec.e2e = true;
      else delete rec.e2e;
      await this.deps.local.putRecord(rec);
    }
    const crypto = e2e ? this.deps.crypto! : null;
    // Each push is newer than the last (two in one millisecond would tie, and a tie doesn't win).
    this.lastStamp = Math.max(this.now(), this.lastStamp + 1);
    const changes = changesToPush(c, rec, this.lastStamp);
    if (!changes.messages.length && changes.title === undefined && changes.meta === undefined) return done();
    const source: SyncSource = c.source === "editor" ? "editor" : "chat";
    const groups = batches(changes.messages);
    if (!groups.length) groups.push([]);
    try {
      for (let i = 0; i < groups.length; i++) {
        const first = i === 0;
        const head: { title?: string; meta?: Record<string, unknown> | null; e2eTitle?: Envelope; e2eMeta?: Envelope | null } = {};
        if (first && changes.title !== undefined) {
          if (crypto) head.e2eTitle = await crypto.sealField(id, "title", changes.title);
          else head.title = changes.title;
        }
        if (first && changes.meta !== undefined) {
          if (crypto) head.e2eMeta = changes.meta ? await crypto.sealField(id, "meta", changes.meta) : null;
          else head.meta = changes.meta;
        }
        // Fingerprints are of the plain message (what this app compares); only the sealed copy is sent.
        const sent = crypto ? await Promise.all(groups[i].map((m) => crypto.sealMessage(id, m))) : groups[i];
        const r = await this.deps.api.push(id, {
          source,
          ...head,
          ...(first ? { createdAtMs: c.createdAt } : {}),
          messages: sent,
        });
        // Applied, or the portal already has a newer write: either way it isn't sent again.
        const fp = new Map(groups[i].map((m) => [m.messageId, m]));
        for (const mid of [...r.applied, ...r.skipped]) {
          const m = fp.get(mid);
          if (m) rec.pushed[mid] = fingerprint(m);
        }
        if (first && changes.title !== undefined) rec.title = changes.title;
        if (first && changes.meta !== undefined) rec.meta = JSON.stringify(changes.meta);
        rec.serverUpdatedAt = r.updatedAtMs;
        await this.deps.local.putRecord(rec);
      }
      this.attempt = 0;
      this.pushedSince.add(id);
      done();
    } catch (err) {
      if (statusOf(err) === 404) {
        // Pushed before and now gone: deleted on another device. Never pushed: someone else's id.
        if (Object.keys(rec.pushed).length > 0) {
          await this.deps.local.remove(id);
          await this.deps.local.removeRecord(id);
        }
        return done();
      }
      if (statusOf(err) === 413) {
        rec.full = true;
        await this.deps.local.putRecord(rec);
        return done();
      }
      if (statusOf(err) === 401) return; // signed out on the portal: kept for the next sign-in
      // 409 e2e_required: E2E was turned on from another device; read the account's state again first.
      if (statusOf(err) === 409) await this.deps.crypto?.refresh().catch(() => {});
      this.scheduleRetry();
    }
  }

  /**
   * Pull everything newer on the portal; chats deleted elsewhere go here too. Chats made on the web
   * or the phone (no source) come too, so the sidebar lists what the web's does; a chat this app
   * already runs through the portal (portalConversationId) isn't pulled a second time. Archived
   * (from any app) follows the portal.
   */
  async pullAll(): Promise<void> {
    const user = this.userId;
    if (!user) return;
    this.pushedSince.clear();
    const idx = await this.deps.api.index();
    if (this.userId !== user) return;
    const portalRun = new Set((await this.deps.local.list()).map((c) => c.portalConversationId).filter((x): x is string => !!x));
    // E2E on: a web chat stays plain on the portal (the web runs it), so it isn't brought here to be sealed.
    const takesWebChats = (await this.mode()) === "plain";
    const seen = new Set<string>();
    for (const h of idx.conversations) {
      seen.add(h.conversationId);
      if (portalRun.has(h.conversationId)) continue;
      if (!h.source && !takesWebChats) continue;
      const rec = await this.deps.local.getRecord(h.conversationId);
      if (rec && rec.userId !== user) continue;
      const local = await this.deps.local.load(h.conversationId);
      if (!(local && rec?.serverUpdatedAt !== undefined && h.updatedAtMs <= rec.serverUpdatedAt)) await this.pullOne(h.conversationId).catch(() => {});
      await this.applyArchived(h.conversationId, typeof h.archivedAtMs === "number").catch(() => {});
    }
    if (!idx.complete) return;
    for (const c of await this.deps.local.list()) {
      // Pushed while the index was read (a new chat) or waiting to be: not deleted elsewhere.
      if (seen.has(c.id) || this.q.push.has(c.id) || this.busy.has(c.id) || this.pushedSince.has(c.id)) continue;
      const rec = await this.deps.local.getRecord(c.id);
      if (rec?.userId === user && Object.keys(rec.pushed).length > 0) {
        await this.deps.local.remove(c.id);
        await this.deps.local.removeRecord(c.id);
      }
    }
  }

  /** The portal's archived state on this copy (written without a push: archiving isn't a message change). */
  private async applyArchived(id: string, archived: boolean): Promise<void> {
    const local = await this.deps.local.load(id);
    if (!local || !!local.archived === archived) return;
    const c: Conversation = { ...local };
    if (archived) c.archived = true;
    else delete c.archived;
    await this.deps.local.write(c);
    this.deps.onPulled?.(c);
  }

  /** Open what the portal sent: encrypted messages and title decrypted, the rest as it came. */
  private async open(id: string, head: PulledPage["conversation"], messages: SyncMessage[]): Promise<OpenedPull> {
    const crypto = this.deps.crypto;
    const mode = await this.mode();
    const e2e = mode !== "plain";
    const out: SyncMessage[] = [];
    const reseal = new Set<string>();
    let bad = 0;
    for (const m of messages) {
      if (m.e2e) {
        if (!crypto) { bad++; continue; }
        try { out.push(await crypto.openMessage(id, m)); } catch { bad++; }
        continue;
      }
      out.push(m);
      if (e2e) reseal.add(m.messageId);
    }
    let title: string | null = head.title;
    let meta = head.meta;
    let resealHead = false;
    if (head.e2eTitle) {
      title = null;
      if (crypto) {
        try {
          const t = await crypto.openField(id, "title", head.e2eTitle);
          if (typeof t === "string") title = t;
        } catch { bad++; }
      } else bad++;
    } else if (e2e) resealHead = true;
    if (head.e2eMeta) {
      meta = null;
      if (crypto) {
        try {
          const v = await crypto.openField(id, "meta", head.e2eMeta);
          if (v && typeof v === "object" && !Array.isArray(v)) meta = v as Record<string, unknown>;
        } catch { bad++; }
      } else bad++;
    } else if (e2e && head.meta) resealHead = true;
    if (bad) this.deps.onUndecryptable?.(id, bad);
    return { messages: out, title, meta, e2e, reseal, resealHead };
  }

  /**
   * Bring one chat up to date from the portal (on open): the merged chat when anything changed
   * here, else null. Signed out, or another account's chat: null.
   */
  async pullOne(id: string): Promise<Conversation | null> {
    const user = this.userId;
    if (!user) return null;
    let rec = await this.deps.local.getRecord(id);
    if (rec && rec.userId !== user) return null;
    const messages: SyncMessage[] = [];
    let after: { createdAtMs: number; messageId: string } | undefined;
    let head: (ServerHead & { meta: Record<string, unknown> | null }) | undefined;
    for (let page = 0; page < 20; page++) {
      let r;
      try {
        r = await this.deps.api.pull(id, after);
      } catch (err) {
        if (statusOf(err) === 404) return null;
        throw err;
      }
      head = r.conversation;
      messages.push(...r.messages);
      if (!r.next) break;
      after = r.next;
    }
    if (!head || this.userId !== user) return null;
    const opened = await this.open(id, head, messages);
    if (this.userId !== user) return null;
    const local = await this.deps.local.load(id);
    if (!local) {
      // Made on the web or the phone (no source): a Chat chat here; continuing it here syncs it back.
      const c = conversationFromServer({ ...head, source: head.source ?? "chat", title: opened.title ?? "Encrypted chat", meta: opened.meta }, opened.messages);
      if (!head.source) c.origin = "web";
      // Still plain on the portal while E2E is on: left out of `pushed`, so they go up encrypted.
      const pushed = Object.fromEntries(c.messages.filter((m) => !opened.reseal.has(m.id)).map((m) => [m.id, fingerprint(toSyncMessage(m, 0))]));
      await this.deps.local.write(c);
      await this.deps.local.putRecord({
        id, userId: user, pushed, serverUpdatedAt: head.updatedAtMs,
        ...(opened.resealHead ? {} : { title: c.title, meta: JSON.stringify(opened.meta ?? null) }),
        ...(opened.e2e ? { e2e: true } : {}),
      });
      if (opened.reseal.size || opened.resealHead) this.schedulePush(id);
      this.deps.onPulled?.(c);
      return c;
    }
    rec ??= { id, userId: user, pushed: {} };
    const merged = mergeFromServer(local, { title: opened.title ?? "", updatedAtMs: head.updatedAtMs, messages: opened.messages }, rec);
    for (const mid of opened.reseal) delete merged.pushed[mid];
    await this.deps.local.putRecord({
      ...rec, serverUpdatedAt: head.updatedAtMs, pushed: merged.pushed,
      ...(opened.resealHead ? { title: undefined, meta: undefined } : { title: merged.title }),
    });
    if (opened.reseal.size || opened.resealHead) this.schedulePush(id);
    if (!merged.conversation) return null;
    // A newer handoff note from the other device (workstream.ts) comes with its messages.
    const handoff = handoffFromMeta(head.meta);
    if (handoff && handoff.at > (merged.conversation.handoff?.at ?? 0)) merged.conversation.handoff = handoff;
    await this.deps.local.write(merged.conversation);
    this.deps.onPulled?.(merged.conversation);
    return merged.conversation;
  }
}

export interface OpenedPull {
  /** The plain messages (encrypted ones opened; ones that couldn't be opened left out). */
  messages: SyncMessage[];
  /** The title and meta (null title: couldn't be read). */
  title: string | null;
  meta: Record<string, unknown> | null;
  /** E2E is on for this account. */
  e2e: boolean;
  /** Messages still plain on the portal while E2E is on (to be pushed again, encrypted). */
  reseal: Set<string>;
  /** The title or meta is still plain on the portal while E2E is on. */
  resealHead: boolean;
}
