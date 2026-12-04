// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Every Code session's whole transcript in the account (owner, 2026-12-02: "These should be in the
 * cloud and not on the machine alone"). The app relay (app-relay-client.ts) runs this after each of
 * its syncs: a session the account sees from its phone and that has no desktop chat (started from
 * the web, the iPhone or a published terminal session; a desktop Code chat's copy is the chat
 * itself, synced by the app) gets an account conversation with the session's own id
 * (PUT /portal/api/conversations/:sessionId/sync, source "editor"), and every message of it: user
 * messages, replies with their tool steps, notes.
 *
 *   - Messages keep the transcript's ids, so a resend (a restart, a retry) adds nothing twice: the
 *     portal upserts by id and keeps a write only when it is newer. A message that changed here
 *     (its turn was undone) is sent again with a newer time.
 *   - The first run after an update backfills every existing session (newest messages first in
 *     the portal's limit, ACCOUNT_COPY_MAX_MESSAGES); what was sent is remembered in `stateFile`
 *     so later runs send only what changed.
 *   - The conversation's meta carries the session's settings (`codeSession`: model, mode, project
 *     name, branch), so every client shows them while this Mac is away.
 *   - End-to-end encrypted chats (docs/chat-e2e.md): the provider has no key and never gets one, so
 *     for an account with E2E on the portal refuses this plaintext copy (409 e2e_required) and the
 *     desktop app, which holds the key, sends the same copy sealed instead
 *     (desktop/src/lib/session-e2e-sync.ts, reading this provider's transcripts over the local API).
 *     This side asks again every few minutes, in case E2E was turned off.
 *   - Paths stay on the Mac: messages are the same scrubbed form the phone gets (code-remote.ts).
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AccountTranscript } from "./code-remote.js";
import type { RemoteMessage } from "./code-remote.js";

/** The portal's per-request limits (conversation-sync.ts): messages per batch and the body. */
const BATCH_MESSAGES = 100;
const BATCH_BYTES = 3 * 1024 * 1024;
/** Batches per run (the rest goes on the next run, ~2 s later). */
const BATCHES_PER_RUN = 8;
/** An account with end-to-end encrypted chats is asked again after this long. */
const E2E_RETRY_MS = 10 * 60_000;
const SYNC_ID = /^[A-Za-z0-9_-]{8,64}$/;

export type LocalGet = (method: "GET", url: string) => Promise<{ status: number; json: unknown }>;
export type PortalPut = (method: "PUT", url: string, token: string, body: unknown) => Promise<{ status: number; json: unknown }>;

export interface SessionSyncIdentity {
  portalUrl: string;
  token: string;
  accountId: string;
}

export interface SessionSyncDeps {
  local: LocalGet;
  portal: PortalPut;
  /** Where what was sent is remembered (null: in memory only). */
  stateFile?: string | null;
  now?: () => number;
  log?: (msg: string) => void;
}

/** One session as the app's snapshot lists it (code-remote.ts RemoteSessionSummary). */
export interface ListedSession {
  id: string;
  updatedAt: number;
  chatId?: string;
}

interface SessionState {
  /** The session's updatedAt when it was last fully sent. */
  at: number;
  /** Hash of the title and meta last sent. */
  head: string;
  /** Message id -> hash of what was sent. */
  msgs: Record<string, string>;
  /** The portal refused it for good (another account's id, or full): not sent again. */
  stop?: "not_found" | "full";
}

type State = Record<string, Record<string, SessionState>>;

const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);

/** The message id the portal keeps: the transcript's own, or one made from it when it doesn't fit. */
export function accountMessageId(id: string): string {
  return SYNC_ID.test(id) ? id : `m-${createHash("sha256").update(id).digest("hex").slice(0, 40)}`;
}

/** A transcript message as the account's conversation keeps it (the portal's tail reads `extra`). */
export function accountMessage(m: RemoteMessage, updatedAtMs: number): { messageId: string; role: "user" | "assistant" | "system"; content: string; createdAtMs: number; updatedAtMs: number; extra: Record<string, unknown> } {
  return {
    messageId: accountMessageId(m.id),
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

/** The conversation's head: the session's title and its settings (no paths). */
export function accountHead(t: AccountTranscript): { title: string; createdAtMs: number; meta: Record<string, unknown> } {
  const s = t.session;
  return {
    title: (s.title || "New session").slice(0, 200),
    createdAtMs: Math.max(0, Math.floor(s.createdAt)),
    meta: { codeSession: { sessionId: s.id, model: s.model, mode: s.mode, projectName: s.projectName, branch: s.branch, origin: s.origin, fromMac: true } },
  };
}

export class SessionAccountSync {
  private state: State = {};
  private loaded = false;
  private running: Promise<void> | null = null;
  private e2eUntil = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly deps: SessionSyncDeps) {
    this.now = deps.now ?? Date.now;
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    const f = this.deps.stateFile;
    if (!f || !existsSync(f)) return;
    try {
      const v = JSON.parse(readFileSync(f, "utf8"));
      if (v && typeof v === "object" && !Array.isArray(v)) this.state = v as State;
    } catch {
      this.state = {};
    }
  }

  private save(): void {
    const f = this.deps.stateFile;
    if (!f) return;
    try {
      mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
      const tmp = `${f}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 });
      renameSync(tmp, f);
    } catch (e) {
      this.deps.log?.(`session sync: can't save state: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
    }
  }

  /** One pass (one at a time; a call meanwhile returns the running one). */
  run(id: SessionSyncIdentity, sessions: ListedSession[]): Promise<void> {
    if (this.running) return this.running;
    this.running = this.runOnce(id, sessions)
      .catch((e) => this.deps.log?.(`session sync: ${String((e as Error)?.message ?? e).slice(0, 160)}`))
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private async runOnce(id: SessionSyncIdentity, sessions: ListedSession[]): Promise<void> {
    this.load();
    if ((this.e2eUntil.get(id.accountId) ?? 0) > this.now()) return;
    const mine = (this.state[id.accountId] ??= {});
    let budget = BATCHES_PER_RUN;
    // Newest first: what was just used reaches the account first; the backfill follows.
    const due = sessions
      .filter((s) => typeof s?.id === "string" && !s.chatId && !mine[s.id]?.stop && mine[s.id]?.at !== s.updatedAt)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    for (const s of due) {
      if (budget <= 0) break;
      const r = await this.deps.local("GET", `/v1/ide/code/remote/transcript?${new URLSearchParams({ account: id.accountId, sessionId: s.id })}`).catch(() => null);
      if (!r || r.status !== 200 || !r.json || typeof r.json !== "object") continue;
      const t = r.json as AccountTranscript;
      const out = await this.sendSession(id, mine, t, budget);
      budget -= out.batches;
      if (out.stop === "e2e") {
        this.e2eUntil.set(id.accountId, this.now() + E2E_RETRY_MS);
        break;
      }
      if (out.stop === "auth") break;
      this.save();
    }
  }

  /** Sends what the portal lacks of one session, within `budget` batches. */
  private async sendSession(id: SessionSyncIdentity, mine: Record<string, SessionState>, t: AccountTranscript, budget: number): Promise<{ batches: number; stop?: "e2e" | "auth" }> {
    const sid = t.session.id;
    const st = (mine[sid] ??= { at: 0, head: "", msgs: {} });
    const head = accountHead(t);
    const headHash = hash(head);
    const nowMs = this.now();
    const changed: Array<ReturnType<typeof accountMessage>> = [];
    const hashes = new Map<string, string>();
    for (const m of t.messages ?? []) {
      const h = hash(m);
      const msgId = accountMessageId(m.id);
      const before = st.msgs[msgId];
      if (before === h) continue;
      // First time: its own time (a resend changes nothing). Changed since: newer than what was sent.
      changed.push(accountMessage(m, before ? Math.max(nowMs, m.at) : m.at));
      hashes.set(msgId, h);
    }
    let batches = 0;
    let sentHead = st.head === headHash;
    let i = 0;
    while (i < changed.length || !sentHead) {
      if (batches >= budget) return { batches };
      const batch: typeof changed = [];
      let bytes = 0;
      while (i < changed.length && batch.length < BATCH_MESSAGES) {
        const size = Buffer.byteLength(JSON.stringify(changed[i]));
        if (batch.length && bytes + size > BATCH_BYTES) break;
        batch.push(changed[i]);
        bytes += size;
        i++;
      }
      const body = { source: "editor", ...(sentHead ? {} : head), messages: batch };
      const r = await this.deps.portal("PUT", `${id.portalUrl}/portal/api/conversations/${encodeURIComponent(sid)}/sync`, id.token, body);
      batches++;
      if (r.status === 409 && (r.json as { error?: string } | null)?.error === "e2e_required") return { batches, stop: "e2e" };
      if (r.status === 401) return { batches, stop: "auth" };
      if (r.status === 404) {
        st.stop = "not_found";
        return { batches };
      }
      if (r.status === 413 && (r.json as { error?: string } | null)?.error === "conversation_full") {
        st.stop = "full";
        return { batches };
      }
      if (r.status !== 200) throw new Error(`sync ${r.status}`);
      for (const m of batch) st.msgs[m.messageId] = hashes.get(m.messageId)!;
      if (!sentHead) {
        st.head = headHash;
        sentHead = true;
      }
    }
    st.at = t.session.updatedAt;
    return { batches };
  }
}
