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

export const PUSH_DEBOUNCE_MS = 2_000;

export interface ServerHead {
  conversationId: string;
  title: string;
  source: SyncSource | null;
  createdAtMs: number;
  updatedAtMs: number;
}

/** A failed call's HTTP status (api.ts portalSyncCall; 0: no answer). */
export function statusOf(err: unknown): number | undefined {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : undefined;
}

/** One page of GET /portal/api/conversations/:id/sync. */
export interface PulledPage {
  conversation: ServerHead & { meta: Record<string, unknown> | null };
  messages: SyncMessage[];
  next: { createdAtMs: number; messageId: string } | null;
}

export interface ChatCloudDeps {
  api: {
    push(id: string, body: { source: SyncSource; title?: string; createdAtMs?: number; meta?: Record<string, unknown> | null; messages: SyncMessage[] }): Promise<{ applied: string[]; skipped: string[]; updatedAtMs: number }>;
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
}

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

  /** Signed in: push what waits, then pull what changed elsewhere. */
  async start(userId: string): Promise<void> {
    this.userId = userId;
    this.attempt = 0;
    await this.flush();
    await this.pullAll().catch(() => {});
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
    this.q.push.add(c.id);
    this.saveQueue();
    const t = this.timers.get(c.id);
    if (t != null) this.clearTimer(t);
    this.timers.set(c.id, this.setTimer(() => { this.timers.delete(c.id); void this.push(c.id); }, PUSH_DEBOUNCE_MS));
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
        const r = await this.deps.api.push(id, {
          source,
          ...(first && changes.title !== undefined ? { title: changes.title } : {}),
          ...(first && changes.meta !== undefined ? { meta: changes.meta } : {}),
          ...(first ? { createdAtMs: c.createdAt } : {}),
          messages: groups[i],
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
      this.scheduleRetry();
    }
  }

  /** Pull everything newer on the portal; chats deleted elsewhere go here too. */
  async pullAll(): Promise<void> {
    const user = this.userId;
    if (!user) return;
    this.pushedSince.clear();
    const idx = await this.deps.api.index();
    if (this.userId !== user) return;
    const seen = new Set<string>();
    for (const h of idx.conversations) {
      seen.add(h.conversationId);
      if (!h.source) continue; // made in the web app: not one of this app's chats
      const rec = await this.deps.local.getRecord(h.conversationId);
      if (rec && rec.userId !== user) continue;
      const local = await this.deps.local.load(h.conversationId);
      if (local && rec?.serverUpdatedAt !== undefined && h.updatedAtMs <= rec.serverUpdatedAt) continue;
      await this.pullOne(h.conversationId).catch(() => {});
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
    const local = await this.deps.local.load(id);
    if (!local) {
      if (!head.source) return null;
      const c = conversationFromServer({ ...head, source: head.source }, messages);
      const pushed = Object.fromEntries(c.messages.map((m) => [m.id, fingerprint(toSyncMessage(m, 0))]));
      await this.deps.local.write(c);
      await this.deps.local.putRecord({ id, userId: user, pushed, title: c.title, meta: JSON.stringify(head.meta ?? null), serverUpdatedAt: head.updatedAtMs });
      this.deps.onPulled?.(c);
      return c;
    }
    rec ??= { id, userId: user, pushed: {} };
    const merged = mergeFromServer(local, { title: head.title, updatedAtMs: head.updatedAtMs, messages }, rec);
    await this.deps.local.putRecord({ ...rec, serverUpdatedAt: head.updatedAtMs, pushed: merged.pushed, title: merged.title });
    if (!merged.conversation) return null;
    // A newer handoff note from the other device (workstream.ts) comes with its messages.
    const handoff = handoffFromMeta(head.meta);
    if (handoff && handoff.at > (merged.conversation.handoff?.at ?? 0)) merged.conversation.handoff = handoff;
    await this.deps.local.write(merged.conversation);
    this.deps.onPulled?.(merged.conversation);
    return merged.conversation;
  }
}
