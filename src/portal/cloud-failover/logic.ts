// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Cloud failover, the pure parts (docs/cloud-workspaces.md): what a bit's or Code session's status
 * says, whether it can continue in the cloud, when it fails over, and the lease that keeps one
 * runner at a time. The service (service.ts) stores and acts on these; clients only show
 * `runner.text`. Nothing here ever says "offline".
 */

import { GITHUB_REPO_RE } from "../cloud-bots/types.js";

/** How long a Mac may be away before its scheduled work continues in the cloud (CLOUD_FAILOVER_GRACE_MINUTES). */
export const DEFAULT_GRACE_MS = 10 * 60_000;
/** How long a Mac may be away before a message from the web or the phone is answered in the cloud (CLOUD_FAILOVER_MESSAGE_GRACE_MINUTES). */
export const DEFAULT_MESSAGE_GRACE_MS = 2 * 60_000;
/** A cloud lease lasts this long unless renewed (the sweep renews it every 30 s while the Mac is away). */
export const LEASE_TTL_MS = 3 * 60_000;
/** A Mac hold never lasts longer than this, whatever a command says. */
export const MAX_HOLD_MS = 15 * 60_000;

export type RunnerState = "machine" | "cloud" | "grace" | "waiting";

/** Why a bit (or session) can't continue in the cloud, checked in this order. */
export type FailoverBlock =
  | "server_off"
  | "account_off"
  | "paused"
  | "needs_folder"
  | "view_only"
  | "no_github"
  | "no_token"
  | "github_off"
  | "budget"
  | "code_later";

/**
 * The status of a bit or session that can't continue in the cloud while its computer is away: never a
 * wait (owner, 2026-12-02). It opens and takes messages; they run on that computer once it's back.
 */
export const AWAY_PREFIX = "Runs when its computer is back";

export const BLOCK_TEXT: Record<FailoverBlock, string> = {
  server_off: "the cloud isn't on for this server",
  account_off: "cloud failover is off",
  paused: "paused",
  needs_folder: "it needs a folder",
  view_only: "it shares bits read-only",
  no_github: "this folder isn't on GitHub",
  no_token: "connect GitHub to continue in the cloud",
  github_off: "cloud GitHub isn't set up on this server",
  budget: "today's cloud budget is spent",
  code_later: "the cloud isn't on for this server",
};

export interface RunnerStatus {
  state: RunnerState;
  /** The one line clients show (never "offline"). */
  text: string;
  /** The Mac's last report (clients add "last heard …" as secondary detail). */
  lastHeardMs: number | null;
  /** grace: when the cloud takes over. */
  failoverAtMs?: number;
  reason?: FailoverBlock;
  /** Messages from the web go to the cloud (state cloud or grace). */
  canMessage: boolean;
}

/** owner/repo from "owner/repo", "https://github.com/owner/repo(.git)" or "git@github.com:owner/repo(.git)"; null otherwise. */
export function githubRepoOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (!v) return null;
  if (GITHUB_REPO_RE.test(v)) return v;
  const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(v);
  return m && GITHUB_REPO_RE.test(m[1]) ? m[1] : null;
}

export interface BlockInput {
  serverEnabled: boolean;
  accountEnabled: boolean;
  /** The bot summary's fields that matter (from the Mac's last report). */
  bot: { enabled: boolean; status?: string; repository?: string; remote?: string; setup?: unknown };
  machineControls: "on" | "view";
  hasGithubConnection: boolean;
  secretsEnabled: boolean;
  /** Today's cloud spend for this bit has reached its daily budget. */
  budgetSpent?: boolean;
}

/** Why this bit can't fail over, or null when it can. */
export function failoverBlock(i: BlockInput): FailoverBlock | null {
  if (!i.serverEnabled) return "server_off";
  if (!i.accountEnabled) return "account_off";
  if (!i.bot.enabled || i.bot.status === "paused") return "paused";
  if (i.bot.setup || i.bot.status === "needs_folder") return "needs_folder";
  if (i.machineControls !== "on") return "view_only";
  if (!githubRepoOf(i.bot.repository) && !githubRepoOf(i.bot.remote)) return "no_github";
  if (!i.hasGithubConnection) return "no_token";
  if (!i.secretsEnabled) return "github_off";
  if (i.budgetSpent) return "budget";
  return null;
}

export interface StatusInput {
  machineName: string;
  online: boolean;
  lastHeardMs: number | null;
  nowMs: number;
  graceMs: number;
  /** Why it can't fail over (null: it can). */
  block: FailoverBlock | null;
  /** A cloud runner holds the lease now. */
  cloudLease: boolean;
  /** Someone sent it a message from the web or the phone that's waiting: the shorter message grace applies. */
  pendingMessage?: boolean;
  /** CLOUD_FAILOVER_MESSAGE_GRACE_MINUTES (default 2 min; never longer than graceMs). */
  messageGraceMs?: number;
}

/** The grace period that applies: the message grace when a message is waiting, else the scheduled one. */
export function effectiveGraceMs(i: { graceMs: number; messageGraceMs?: number; pendingMessage?: boolean }): number {
  if (!i.pendingMessage) return i.graceMs;
  return Math.min(i.graceMs, i.messageGraceMs ?? DEFAULT_MESSAGE_GRACE_MS);
}

const minutesLeft = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));

/**
 * The one status line (see the table in docs/cloud-workspaces.md). It never names the machine
 * (owner, 2026-12-01): bits and sessions are account items; where one runs is at most "Desktop connected".
 */
export function runnerStatus(i: StatusInput): RunnerStatus {
  const lastHeardMs = i.lastHeardMs ?? null;
  // While the cloud holds the lease (also while handing back to a Mac that just came online).
  if (i.cloudLease) return { state: "cloud", text: "Running in the cloud", lastHeardMs, canMessage: true };
  if (i.online) return { state: "machine", text: "Desktop connected", lastHeardMs, canMessage: false };
  if (i.block) return { state: "waiting", text: `${AWAY_PREFIX}: ${BLOCK_TEXT[i.block]}`, lastHeardMs, reason: i.block, canMessage: false };
  const failoverAtMs = (lastHeardMs ?? i.nowMs) + effectiveGraceMs(i);
  if (i.nowMs < failoverAtMs) {
    return { state: "grace", text: `Continues in the cloud in ${minutesLeft(failoverAtMs - i.nowMs)} min`, lastHeardMs, failoverAtMs, canMessage: true };
  }
  // Past the grace period with nothing due yet: the cloud is on duty.
  return { state: "cloud", text: "Running in the cloud", lastHeardMs, canMessage: true };
}

/** A Code session's status: the same words; sessions can't fail over until Phase 2. */
export function sessionRunnerStatus(i: { machineName: string; online: boolean; lastHeardMs: number | null; nowMs: number }): RunnerStatus {
  return runnerStatus({ ...i, graceMs: DEFAULT_GRACE_MS, block: "code_later", cloudLease: false });
}

export interface DueInput {
  nowMs: number;
  lastHeardMs: number | null;
  graceMs: number;
  /** The next run the Mac reported (or the lease's own next due time after the cloud ran one). */
  nextDueMs?: number | null;
  /** Someone sent it a message the cloud hasn't answered. */
  pendingMessage: boolean;
  /** The grace period for a waiting message (default 2 min; never longer than graceMs). */
  messageGraceMs?: number;
}

/**
 * Whether the cloud should take over now: a message from the web or the phone once the Mac has been
 * away for the message grace period (2 min), a due scheduled run once it has been away for the full
 * grace period (10 min). Both count from the Mac's last report.
 */
export function failoverDue(i: DueInput): boolean {
  const awaySince = i.lastHeardMs ?? 0;
  if (i.pendingMessage && i.nowMs >= awaySince + effectiveGraceMs({ ...i, pendingMessage: true })) return true;
  if (i.nowMs < awaySince + i.graceMs) return false;
  return typeof i.nextDueMs === "number" && i.nextDueMs <= i.nowMs;
}

// ---- The lease ----

export interface Lease {
  holder: "cloud";
  epoch: number;
  sinceMs: number;
  untilMs: number;
  shadowBotId: string;
  machineName: string;
  /** The next scheduled run the cloud should do (moved on as it runs them); null: none. */
  nextDueMs: number | null;
  /** Handing back to the Mac: a hold was sent at this time. */
  holdSentAtMs?: number;
}

export interface FailoverAccountState {
  v: 1;
  /** The account's own switch (on unless turned off). */
  enabled: boolean;
  /** The last epoch handed out (each new lease is one more). */
  epoch: number;
  leases: Record<string, Lease>;
  /** Code sessions in the cloud (Phase 2), by their synced conversation id (cloud-workspaces/code-failover.ts). */
  code?: Record<string, CodeLease>;
  /** Messages from the web or the phone waiting for a Code session's grace period, by conversation id. */
  codeQueue?: Record<string, CodeQueued>;
  /** Code sessions started in the cloud (no Mac), by their conversation id (= session id). */
  cloudSessions?: Record<string, CloudSession>;
  /** Settings changed while a Code session's Mac was away, by conversation id: applied on the Mac when it's back. */
  codeSettings?: Record<string, CodeSettingsQueued>;
  /**
   * End-to-end encrypted sessions (docs/chat-e2e.md): what was sent from another device while the
   * session's Mac was away, by conversation id. Only the Mac's desktop app can open it (the provider
   * there has no key): it reads this (GET /portal/api/code/e2e-inbox), applies it, and clears it.
   */
  codeE2E?: Record<string, CodeE2EQueued>;
}

/** Messages and a rename waiting for an end-to-end encrypted session's Mac. Ciphertext only. */
export interface CodeE2EQueued {
  agentId: string;
  sessionId: string;
  atMs: number;
  /** Sealed user messages already in the session's conversation (their envelopes are read from there). */
  /**
   * `stepUp`: it was sent from a session with a fresh step-up (or needed one), so the inbox carries a
   * signed assertion for it and the Mac runs it even if the session is in Full access (A3 for sealed messages).
   */
  messages: Array<{ messageId: string; createdAtMs: number; stepUp?: true }>;
  /** The new title, sealed (a field envelope, as the conversation's e2eTitle). */
  title?: { e2e: Record<string, unknown>; atMs: number };
}

/** Messages waiting per end-to-end encrypted session (as many as are kept for a Mac in the clear). */
export const MAX_E2E_FOR_MAC = 20;

/** A Code session's settings changed from the web or the iPhone while its Mac was away. */
export interface CodeSettingsQueued {
  agentId: string;
  sessionId: string;
  atMs: number;
  settings: { title?: string; model?: string; mode?: string; confirmFull?: true };
}

/** A Code session that belongs to no machine: a GitHub repository and branch, run in a cloud workspace. */
export interface CloudSession {
  repo: string;
  branch: string | null;
  title: string;
  mode: string;
  createdAtMs: number;
  updatedAtMs: number;
  /**
   * Started end-to-end encrypted (docs/chat-e2e.md "Sessions started in the cloud"): its messages
   * come sealed with a turn key and its title is sealed; `title` stays empty. Older cloud sessions
   * (none) keep plaintext turns even after the account turns E2E on.
   */
  e2e?: true;
}

/** A Code session's cloud lease (Phase 2): one runner at a time, as for bits. */
export interface CodeLease {
  holder: "cloud";
  epoch: number;
  sinceMs: number;
  untilMs: number;
  agentId: string;
  sessionId: string;
  machineName: string;
  repo: string;
  /** The branch the Mac last reported (null: the default branch), and the cloud's own. */
  branch: string | null;
  workBranch: string;
  /** The session's mode on the Mac (Full access runs as Auto). */
  mode: string;
  turns: number;
  commits: number;
  /** A message is waiting (the newest one's time). */
  pendingAtMs: number | null;
  /** The first cloud message ("Continuing from …") is in the conversation. */
  noted?: boolean;
  /** A turn running on some portal machine (renewed while it works). */
  turn?: { id: string; startedAtMs: number; untilMs: number; activity?: string } | null;
  /** The Mac is back (or the owner pressed Stop): the running turn stops at its next step. */
  cancel?: boolean;
  /** A file change waiting for the owner (Manual mode). */
  approval?: { callId: string; tool: string; detail: string; askedAtMs: number; answer?: boolean } | null;
}

export interface CodeQueued {
  agentId: string;
  sessionId: string;
  atMs: number;
  /** Messages the cloud couldn't run (the session is blocked): sent to its Mac when it's back. */
  forMac?: string[];
  /** For each of forMac: whether the session that sent it had a fresh step-up (A3). Missing: no. */
  forMacStepUp?: boolean[];
}

export function emptyAccountState(): FailoverAccountState {
  return { v: 1, enabled: true, epoch: 0, leases: {} };
}

/** A stored row as a state (anything malformed starts empty). */
export function parseAccountState(raw: unknown): FailoverAccountState {
  const s = raw && typeof raw === "object" ? (raw as Partial<FailoverAccountState>) : {};
  const leases: Record<string, Lease> = {};
  if (s.leases && typeof s.leases === "object") {
    for (const [k, l] of Object.entries(s.leases)) {
      if (l && typeof l === "object" && (l as Lease).holder === "cloud" && Number.isFinite((l as Lease).epoch) && typeof (l as Lease).shadowBotId === "string") leases[k] = l as Lease;
    }
  }
  const code: Record<string, CodeLease> = {};
  if (s.code && typeof s.code === "object") {
    for (const [k, l] of Object.entries(s.code)) {
      if (l && typeof l === "object" && l.holder === "cloud" && Number.isFinite(l.epoch) && typeof l.agentId === "string" && typeof l.sessionId === "string" && typeof l.workBranch === "string") code[k] = l;
    }
  }
  const codeQueue: Record<string, CodeQueued> = {};
  if (s.codeQueue && typeof s.codeQueue === "object") {
    for (const [k, q] of Object.entries(s.codeQueue)) {
      if (q && typeof q === "object" && typeof q.agentId === "string" && typeof q.sessionId === "string" && Number.isFinite(q.atMs)) {
        const forMac = Array.isArray(q.forMac) ? q.forMac.filter((t: unknown): t is string => typeof t === "string").slice(-20) : [];
        const all = Array.isArray(q.forMac) ? q.forMac.filter((t: unknown): t is string => typeof t === "string") : [];
        const flags = Array.isArray(q.forMacStepUp) ? all.map((_: string, i: number) => q.forMacStepUp![i] === true).slice(-20) : [];
        codeQueue[k] = { agentId: q.agentId, sessionId: q.sessionId, atMs: q.atMs, ...(forMac.length ? { forMac } : {}), ...(forMac.length && flags.length ? { forMacStepUp: flags } : {}) };
      }
    }
  }
  const cloudSessions: Record<string, CloudSession> = {};
  if (s.cloudSessions && typeof s.cloudSessions === "object") {
    for (const [k, c] of Object.entries(s.cloudSessions)) {
      if (c && typeof c === "object" && typeof c.repo === "string" && typeof c.title === "string" && Number.isFinite(c.createdAtMs)) cloudSessions[k] = c;
    }
  }
  const codeSettings: Record<string, CodeSettingsQueued> = {};
  if (s.codeSettings && typeof s.codeSettings === "object") {
    for (const [k, q] of Object.entries(s.codeSettings)) {
      if (!q || typeof q !== "object" || typeof q.agentId !== "string" || typeof q.sessionId !== "string" || !Number.isFinite(q.atMs) || !q.settings || typeof q.settings !== "object") continue;
      const st = q.settings;
      const settings = {
        ...(typeof st.title === "string" ? { title: st.title.slice(0, 120) } : {}),
        ...(typeof st.model === "string" ? { model: st.model.slice(0, 200) } : {}),
        ...(typeof st.mode === "string" ? { mode: st.mode } : {}),
        ...(st.confirmFull === true ? { confirmFull: true as const } : {}),
      };
      codeSettings[k] = { agentId: q.agentId, sessionId: q.sessionId, atMs: q.atMs, settings };
    }
  }
  const codeE2E: Record<string, CodeE2EQueued> = {};
  if (s.codeE2E && typeof s.codeE2E === "object") {
    for (const [k, q] of Object.entries(s.codeE2E)) {
      if (!q || typeof q !== "object" || typeof q.agentId !== "string" || typeof q.sessionId !== "string" || !Number.isFinite(q.atMs)) continue;
      const messages = (Array.isArray(q.messages) ? q.messages : [])
        .filter((m): m is { messageId: string; createdAtMs: number; stepUp?: true } => !!m && typeof m.messageId === "string" && Number.isFinite(m.createdAtMs))
        .map((m) => ({ messageId: m.messageId, createdAtMs: m.createdAtMs, ...(m.stepUp === true ? { stepUp: true as const } : {}) }))
        .slice(-MAX_E2E_FOR_MAC);
      const title = q.title && typeof q.title === "object" && q.title.e2e && typeof q.title.e2e === "object" && Number.isFinite(q.title.atMs) ? { e2e: q.title.e2e, atMs: q.title.atMs } : undefined;
      if (!messages.length && !title) continue;
      codeE2E[k] = { agentId: q.agentId, sessionId: q.sessionId, atMs: q.atMs, messages, ...(title ? { title } : {}) };
    }
  }
  return {
    v: 1,
    enabled: s.enabled !== false,
    epoch: Number.isFinite(s.epoch) ? Number(s.epoch) : 0,
    leases,
    ...(Object.keys(code).length ? { code } : {}),
    ...(Object.keys(codeQueue).length ? { codeQueue } : {}),
    ...(Object.keys(cloudSessions).length ? { cloudSessions } : {}),
    ...(Object.keys(codeSettings).length ? { codeSettings } : {}),
    ...(Object.keys(codeE2E).length ? { codeE2E } : {}),
  };
}

export const leaseKey = (agentId: string, botId: string) => `${agentId}/${botId}`;

export function leaseLive(lease: Lease | undefined, nowMs: number): boolean {
  return !!lease && lease.untilMs > nowMs;
}

/**
 * The cloud takes (or renews) the lease for one bit. A live lease is renewed with the same epoch; an
 * expired or missing one is taken with a new epoch. Returns the new state (the input isn't changed).
 */
export function acquireLease(
  state: FailoverAccountState,
  key: string,
  input: { nowMs: number; ttlMs?: number; shadowBotId: string; machineName: string; nextDueMs: number | null },
): { state: FailoverAccountState; lease: Lease; fresh: boolean } {
  const ttl = input.ttlMs ?? LEASE_TTL_MS;
  const cur = state.leases[key];
  if (cur && leaseLive(cur, input.nowMs)) {
    const lease = { ...cur, untilMs: input.nowMs + ttl };
    return { state: { ...state, leases: { ...state.leases, [key]: lease } }, lease, fresh: false };
  }
  const epoch = state.epoch + 1;
  const lease: Lease = { holder: "cloud", epoch, sinceMs: input.nowMs, untilMs: input.nowMs + ttl, shadowBotId: input.shadowBotId, machineName: input.machineName, nextDueMs: input.nextDueMs };
  return { state: { ...state, epoch, leases: { ...state.leases, [key]: lease } }, lease, fresh: true };
}

/** Changes a lease in place of the state (only when it's still the same epoch). */
export function updateLease(state: FailoverAccountState, key: string, epoch: number, patch: Partial<Omit<Lease, "holder" | "epoch">>): FailoverAccountState {
  const cur = state.leases[key];
  if (!cur || cur.epoch !== epoch) return state;
  return { ...state, leases: { ...state.leases, [key]: { ...cur, ...patch } } };
}

/** Lets the lease go (only that epoch: a newer lease isn't released by an old handback). */
export function releaseLease(state: FailoverAccountState, key: string, epoch: number): FailoverAccountState {
  const cur = state.leases[key];
  if (!cur || cur.epoch !== epoch) return state;
  const leases = { ...state.leases };
  delete leases[key];
  return { ...state, leases };
}

/**
 * The next due time after the cloud ran the one due at `dueMs`: an "every N" schedule moves on by N
 * (past now), a check-in by its interval, other schedules (daily, cron) by a day; a start or a
 * follow-up happens once.
 */
export function nextDueAfter(input: { kind: string; dueMs: number; nowMs: number; everyMs?: number | null; heartbeatMinutes?: number | null }): number | null {
  const step =
    input.kind === "schedule"
      ? input.everyMs && input.everyMs > 0
        ? input.everyMs
        : 24 * 60 * 60_000
      : input.kind === "heartbeat"
        ? Math.max(5, input.heartbeatMinutes ?? 60) * 60_000
        : 0;
  if (!step) return null;
  let next = input.dueMs + step;
  if (next <= input.nowMs) next += Math.ceil((input.nowMs - next + 1) / step) * step;
  return next;
}
