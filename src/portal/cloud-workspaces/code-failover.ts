// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Code sessions continue in a cloud workspace while their Mac is away (docs/cloud-workspaces.md,
 * Phase 2). Off unless CLOUD_FAILOVER_ENABLED and CLOUD_WORKSPACES_ENABLED are both on.
 *
 * The rule (owner, 2026-12-15): a session runs whether or not its computer is online. While its Mac
 * is away every turn, from any device, runs in a cloud workspace after at most the short grace
 * period. Only billing and abuse limits stop it (logic.ts codeBlock), said in one line with the fix;
 * the message is kept. No GitHub connection, no remote, or a repository that can't be cloned runs
 * without the repository (the reply's first line says so, with Connect GitHub). An end-to-end
 * encrypted session runs with the sending device's turn key (e2e-turn.ts). A session never synced
 * starts its account copy with the first message.
 *
 * - A message from the web or the iPhone to a session whose Mac is away is added to the session's
 *   synced conversation (#689) and waits for the message grace period; then the cloud takes the
 *   session's lease (the bits' compare-and-set row, `cloudfailover:<userId>`, under `code`) and runs
 *   the turn here in the portal, with the tools in the session's own workspace (manager.ts).
 *   Turns are appended to the same conversation with `ranIn: "cloud"`.
 * - While the cloud holds the lease the web and the iPhone read the session from that conversation
 *   (snapshot, messages) and answer its approvals here; nothing reaches the Mac.
 * - The Mac comes back: a running turn stops at its next step, then the conversation gets the
 *   hand-back ("Continued in the cloud: N turns, M commits on edgecoder/cloud/<id>", which the
 *   desktop shows with Pull), the workspace is destroyed and the lease deleted. The desktop also
 *   asks for the lease before running a turn after being away (leaseAsk), so there's no gap.
 * - Sessions can also start in the cloud, with no Mac (createCloudSession: a GitHub repository and
 *   branch, or no repository at all: an empty git repository, nothing pushed until the owner
 *   chooses a repo with attachRepo). They're listed under the `cloud-workspaces` "machine", run at
 *   once (no grace period) and are never handed back by the sweep; a Mac can still take one over
 *   through the lease ask.
 * - A workspace is made only for a turn, for verified, funded accounts, within the caps (logic.ts codeBlock).
 */

import { cleanSpendOrigin } from "../../common/spend-origin.js";
import { siteOrigin } from "../pages/seo.js";
import { randomUUID } from "node:crypto";
import type { RemoteToolStep } from "../../common/bot-relay.js";
import { taskTitle, type BackgroundTask } from "../../common/background-tasks.js";
import type { CloudInference } from "../cloud-bots/runner.js";
import { LEASE_TTL_MS, runnerStatus, type CodeLease, type CodeQueued, type FailoverAccountState, type RunnerStatus } from "../cloud-failover/logic.js";
import { FAILOVER_KEY_PREFIX, type FailoverConfig, type KeyedRows } from "../cloud-failover/service.js";
import { parseAccountState, emptyAccountState, DEFAULT_MESSAGE_GRACE_MS, MAX_E2E_FOR_MAC } from "../cloud-failover/logic.js";
import { runCloudTurn, type TurnOutcome } from "./agent.js";
import { boundTurn, type TurnDecision } from "../run-routing.js";
import { createHash } from "node:crypto";
import {
  CLOUD_SESSIONS_AGENT_ID, MAX_CLOUD_SESSIONS, cloudMode, cloudStartText, codeBlock, codeBlockLine, continuingText, handbackText, projectRepo, workBranchFor, type CodeBlock, CODE_BLOCK_TEXT, utcDay,
} from "./logic.js";
import type { CloudSession } from "../cloud-failover/logic.js";
import { promptCacheKey } from "../../common/prompt-cache-key.js";
import type { WorkspaceManager } from "./manager.js";
import type { WorkspaceRow } from "./store.js";
import { sealTurnMessage, turnHistory, turnKeyFrom, webTurnKeyFrom, type TurnKey } from "./e2e-turn.js";

/** One more message kept for a Mac, with whether its session had a fresh step-up (oldest dropped together). */
function keptForMac(prev: CodeQueued | undefined, base: { agentId: string; sessionId: string; atMs: number }, text: string, stepUp: boolean): CodeQueued {
  const before = prev?.forMac ?? [];
  const flags = before.map((_, i) => prev?.forMacStepUp?.[i] === true);
  return { agentId: base.agentId, sessionId: base.sessionId, atMs: prev?.atMs ?? base.atMs, forMac: [...before, text].slice(-MAX_FOR_MAC), forMacStepUp: [...flags, stepUp].slice(-MAX_FOR_MAC) };
}

/**
 * The first line older portals wrote into a Mac session's account copy. Never shown now: the Mac
 * sends the session's whole transcript to the same conversation (session-account-sync.ts).
 */
export const EARLIER_ON_MAC_TEXT = "Earlier messages in this session are on its Mac.";
/** Messages an account-copy read returns by default, and at most. */
export const ACCOUNT_PAGE = 50;
const ACCOUNT_PAGE_MAX = 200;
/** Messages kept for a Mac at most (oldest dropped). */
const MAX_FOR_MAC = 20;
/**
 * A message the cloud can't run now (a billing or abuse limit): the limit and its fix, and that the
 * message is kept (it runs in the cloud once the limit is lifted, or on its Mac if that's back first).
 */
export function keptText(block: CodeBlock): string {
  return `${codeBlockLine(block)} Your message is kept.`;
}

/**
 * The first line of a reply that ran without the session's repository: not cloned (no GitHub
 * connection, no access), with the Connect GitHub link; or its Mac's folder has no GitHub remote.
 */
export function noRepoText(portalUrl: string, onGitHub = true): string {
  if (!onGitHub) return "The repo isn't in the cloud yet: this folder isn't on GitHub, so this ran without its files.";
  return `The repo isn't in the cloud yet, so this ran without its files. [Connect GitHub](${portalUrl.replace(/\/$/, "")}/portal/settings#profile) to work on it here.`;
}

/** The cloud turn as a background task: "Cloud", stopped with the turn's Stop. */
export function cloudTurnTask(turn: { id: string; startedAtMs: number; activity?: string }, stopping: boolean): BackgroundTask {
  return {
    id: turn.id,
    kind: "cloud",
    title: taskTitle(turn.activity ? `Cloud workspace: ${turn.activity}` : "Cloud workspace turn"),
    startedAt: turn.startedAtMs,
    state: "running",
    ...(stopping ? {} : { stop: "turn" as const }),
  };
}

/** A machine's Code view as the portal builds it (routes/code.ts codeMachineView), the fields used here. */
export interface CodeMachineLike {
  agentId: string;
  name: string;
  online: boolean;
  controls: "off" | "view" | "on";
  updatedAtMs: number;
  projects: Array<{ projectId: string; name?: string; parent?: string; branch?: string; remote?: string; ahead?: number; dirty?: boolean }>;
  sessions: Array<{ sessionId: string; projectId: string; title: string; status: string; updatedAtMs: number; pendingApprovals: number; startedFrom: string; mode?: string; model?: string; chatId?: string }>;
}
type SessionLike = CodeMachineLike["sessions"][number];

/** The synced conversations (conversation-sync.ts), as this service uses them. */
export interface ConversationAccess {
  owner(conversationId: string): Promise<string | null>;
  isE2E(conversationId: string): Promise<boolean>;
  /** The account turned end-to-end encryption on for its chats. */
  accountE2E(userId: string): Promise<boolean>;
  /** Make an empty conversation (a Code session started in the cloud). */
  create(userId: string, conversationId: string, title: string): Promise<void>;
  /** The newest messages, oldest first (an end-to-end encrypted one with its envelope; its content is a placeholder). */
  latest(userId: string, conversationId: string, max: number): Promise<AccessMessage[]>;
  append(userId: string, conversationId: string, messages: Array<{ messageId: string; role: "user" | "assistant" | "system"; content: string; createdAtMs: number; extra?: Record<string, unknown> | null; inProgress?: boolean }>): Promise<void>;
  /** A page of messages before `beforeId` (oldest first) and whether there are more before it. */
  page?(userId: string, conversationId: string, max: number, beforeId: string): Promise<{ messages: AccessMessage[]; more: boolean }>;
  /** The conversation's title and meta (null: none, or not this account's); an end-to-end encrypted title as its envelope. */
  head?(userId: string, conversationId: string): Promise<{ title: string; meta: Record<string, unknown> | null; e2eTitle?: Record<string, unknown> | null } | null>;
  /** End-to-end encrypted sessions: a sealed title (made by a device with the key). */
  setE2ETitle?(userId: string, conversationId: string, e2eTitle: Record<string, unknown>): Promise<void>;
  /** End-to-end encrypted sessions: a sealed user message (made by a device with the key). */
  appendE2E?(userId: string, conversationId: string, m: { messageId: string; createdAtMs: number; e2e: Record<string, unknown>; role?: "user" | "assistant" | "system" }): Promise<void>;
  /** The envelopes of these messages (created at or after `fromMs`). */
  envelopes?(userId: string, conversationId: string, ids: string[], fromMs: number): Promise<Array<{ messageId: string; createdAtMs: number; e2e: Record<string, unknown> }>>;
  /**
   * The account's active end-to-end encryption devices (id and P-256 public key), oldest first: a
   * web turn's key is wrapped to each (docs/chat-e2e.md "Web turns").
   */
  e2eDevices?(userId: string): Promise<Array<{ deviceId: string; publicKey: string }>>;
  /** Change the conversation's title and/or meta (a session's settings while its Mac is away). */
  setHead?(userId: string, conversationId: string, head: { title?: string; meta?: Record<string, unknown> }): Promise<void>;
}

/** A stored message as the failover reads it. */
export interface AccessMessage {
  messageId: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAtMs: number;
  extra: Record<string, unknown> | null;
  /** End-to-end encrypted (docs/chat-e2e.md): the envelope as stored; `content` is a placeholder. */
  e2e?: Record<string, unknown>;
}

/** A sealed message sent while an end-to-end encrypted session's Mac is away (made on a device with the key). */
export interface E2EQueuedMessage {
  messageId: string;
  createdAtMs: number;
  e2e: Record<string, unknown>;
}

/** The one line for an end-to-end encrypted session the cloud can't run right now: the billing or abuse limit and its fix. */
export function e2eAwayText(block: CodeBlock): string {
  return codeBlockLine(block);
}

export interface CodeFailoverDeps {
  failover: FailoverConfig;
  workspacesEnabled: boolean;
  rows: KeyedRows;
  manager: WorkspaceManager | null;
  conversations: ConversationAccess;
  githubToken: (userId: string) => Promise<string | null>;
  secretsEnabled: boolean;
  /** Verified email and a balance of at least CLOUD_WORKSPACES_MIN_BALANCE_CSATS. */
  account: (userId: string) => Promise<{ verified: boolean; funded: boolean }>;
  inference: CloudInference;
  caps: { sessionCSatsPerDay: number; accountCSatsPerDay: number; maxPerAccount: number; maxTotal: number };
  /** Plans (src/portal/plans/): the account's daily cloud cap and workspaces at once by its plan; null: `caps`. */
  capsFor?: (userId: string) => Promise<{ accountCSatsPerDay: number; maxPerAccount: number } | null>;
  /** Phase 2b: turns get run_shell (the workspace runs it sandboxed). */
  shell?: boolean;
  /** After a fix, a failed command re-runs once in Auto (docs/failure-digest.md). */
  fixRerun?: boolean;
  /**
   * CODE_E2E_ANYWHERE (docs/chat-e2e.md "Sessions started in the cloud", "Web turns"): end-to-end
   * encrypted accounts can start Code sessions in the cloud, and the web can send to encrypted
   * sessions while no Mac runs them. On unless CODE_E2E_ANYWHERE=off (setup.ts).
   */
  e2eAnywhere?: boolean;
  /** Where the Connect GitHub link points (PORTAL_PUBLIC_URL). */
  portalUrl?: string;
  now?: () => number;
  log?: { info: (o: object, msg: string) => void; warn: (o: object, msg: string) => void };
}

export interface CodeFailoverIo {
  /** The account's machines with their Code snapshots (the coordinators' view). */
  machinesFor(userId: string): Promise<CodeMachineLike[]>;
  /** One command to a machine (routes/code.ts sendCommand): messages kept for a Mac while it was away. */
  send?(userId: string, agentId: string, action: string, args: Record<string, unknown>, opts?: { stepUp: boolean }): Promise<{ status: number; body: unknown }>;
}

export interface Answer {
  status: number;
  body: Record<string, unknown>;
}

const APPROVAL_WAIT_MS = 10 * 60_000;
const HISTORY_MESSAGES = 40;
const HISTORY_CHARS = 60_000;
const TAIL_MESSAGES = 12;
const CLOUD_CMD_PREFIX = "cloud-";
/** A turn stopped (or not started) because a charge for workspace time found the wallet empty. */
export const WALLET_SPENT_TEXT = "Your cSats balance is spent. Add cSats to continue in the cloud.";
/** The project name a cloud session with no repository is listed under. */
export const NO_REPO_NAME = "No repo yet";
export const NO_REPO_PUSH_TEXT = "Committed in the cloud. Choose a repo to push it.";

/** A cloud session's "project": its repository and branch, as a 16-hex id like the Mac's. */
export function cloudProjectId(c: Pick<CloudSession, "repo" | "branch">): string {
  return createHash("sha256").update(`cloud\n${c.repo}\n${c.branch ?? ""}`).digest("hex").slice(0, 16);
}

/** The conversation a session syncs to: its desktop chat, else its own id. */
export const sessionKeyOf = (s: { sessionId: string; chatId?: string }) => s.chatId || s.sessionId;

/** A Mac session's own mode as its account copy shows it (Full access included: it's the Mac's, not the cloud's). */
function sessionMode(mode: unknown): string {
  return mode === "full" ? "full" : cloudMode(mode);
}

/** A session's settings as the account keeps them (settingsOf). */
interface SessionSettings {
  title?: string;
  model?: string;
  mode?: string;
  changedAway?: boolean;
  /** End-to-end encrypted session copy; its sealed title (a field envelope). */
  e2e?: boolean;
  e2eTitle?: Record<string, unknown>;
  /** End-to-end encrypted and the cloud can run it: devices send their message with a turn key (e2e-turn.ts). */
  e2eCloud?: boolean;
  /** ...and the web can send to it too (a web turn: e2e-turn.ts webTurnKeyFrom; CODE_E2E_ANYWHERE). */
  e2eWeb?: boolean;
  /** End-to-end encrypted, its Mac away, and a billing or abuse limit stops the cloud now: which (devices say it and its fix). */
  e2eCloudBlock?: CodeBlock;
}

/** What a device sent to run one turn of an end-to-end encrypted session here (memory only, e2e-turn.ts). */
interface E2ETurn {
  key: TurnKey;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  atMs: number;
  /** A web turn: its history is only what the web could read, so sealed messages kept for the Mac stay kept. */
  web?: boolean;
}

/** How long a device's turn key and history wait here for their turn. */
const E2E_TURN_TTL_MS = 10 * 60_000;
/** A waiting end-to-end encrypted turn whose key isn't on this machine: another may still claim it; past this, it's lost. */
const E2E_TURN_LOST_MS = 2 * 60_000;

/** A plain message for an end-to-end encrypted session (the web, or an app too old to seal it). */
export const E2E_PLAIN_REFUSED = "This session is end-to-end encrypted, so only the EdgeCoder app can send to it. Send it from the app on your phone, tablet or Mac (update the app if it's out of date).";

/** A plaintext first message for a new encrypted cloud session (an app too old to seal it). */
export const E2E_FIRST_MESSAGE_TEXT = "Your sessions are end-to-end encrypted: update the app to start one in the cloud.";

/** Said when an end-to-end encrypted message can't be kept here (an older portal setup). */
const AWAY_MESSAGE_E2E = "This server can't keep end-to-end encrypted messages; update it.";

class StopTurn extends Error {}

export class CodeFailover {
  private readonly now: () => number;
  private io: CodeFailoverIo | null = null;
  private sweeping = false;
  private readonly sent = new Map<string, number[]>();
  /** Turns running on this portal machine, by conversation id. */
  private readonly running = new Map<string, Promise<void>>();
  /** End-to-end encrypted turns waiting on this machine (never stored), by conversation id. */
  private readonly e2eTurns = new Map<string, E2ETurn>();
  /** Whether an account has an active E2E device (snapshots' `e2eWeb` flag), for half a minute. */
  private readonly e2eDevicesSeen = new Map<string, { atMs: number; any: boolean }>();
  /** What an end-to-end encrypted turn asks approval for (kept here, not in the account row), by call id. */
  private readonly e2eApprovalDetail = new Map<string, string>();
  /** Per-conversation facts that rarely change (synced, e2e), for a minute. */
  private readonly convCache = new Map<string, { atMs: number; owner: string | null; e2e: boolean }>();
  private readonly accountCache = new Map<string, { atMs: number; verified: boolean; funded: boolean; github: boolean }>();

  constructor(private readonly d: CodeFailoverDeps) {
    this.now = d.now ?? Date.now;
  }

  get enabled(): boolean {
    return this.d.failover.enabled && this.d.workspacesEnabled && !!this.d.manager?.available;
  }

  private get messageGraceMs(): number {
    return Math.min(this.d.failover.graceMs, this.d.failover.messageGraceMs ?? DEFAULT_MESSAGE_GRACE_MS);
  }

  /** A session's next turn (run-routing.ts, the one rule): its Mac while connected, else the cloud once a waiting message's grace is over. */
  private turnFor(m: CodeMachineLike, nowMs: number): TurnDecision {
    return boundTurn({ agentId: m.agentId, online: m.online, lastHeardMs: m.updatedAtMs || null, nowMs, graceMs: this.d.failover.graceMs, messageGraceMs: this.messageGraceMs, pendingMessage: true });
  }

  attach(io: CodeFailoverIo): void {
    this.io = io;
  }

  /** Wait for this machine's turns (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.allSettled([...this.running.values()]);
  }

  // ---- The account's row ----

  private key(userId: string) {
    return FAILOVER_KEY_PREFIX + userId;
  }

  private async load(userId: string): Promise<{ state: FailoverAccountState; version: number | null }> {
    const row = await this.d.rows.getKeyedRow(this.key(userId)).catch(() => null);
    return row ? { state: parseAccountState(row.state), version: row.version } : { state: emptyAccountState(), version: null };
  }

  /** Change the row with compare-and-set, retried a few times; returns the saved state or null. */
  private async mutate(userId: string, fn: (s: FailoverAccountState) => FailoverAccountState | null): Promise<FailoverAccountState | null> {
    for (let i = 0; i < 5; i++) {
      const { state, version } = await this.load(userId);
      const next = fn(state);
      if (!next) return null;
      const v = await this.d.rows.compareAndSetKeyedRow(this.key(userId), version, next, this.now()).catch(() => null);
      if (v !== null) return next;
    }
    return null;
  }

  private async lease(userId: string, key: string): Promise<CodeLease | null> {
    return (await this.load(userId)).state.code?.[key] ?? null;
  }

  private patchLease(userId: string, key: string, epoch: number, patch: Partial<CodeLease>): Promise<FailoverAccountState | null> {
    return this.mutate(userId, (s) => {
      const cur = s.code?.[key];
      if (!cur || cur.epoch !== epoch) return null;
      return { ...s, code: { ...s.code, [key]: { ...cur, ...patch } } };
    });
  }

  // ---- Status ----

  private async conv(conversationId: string): Promise<{ owner: string | null; e2e: boolean }> {
    const hit = this.convCache.get(conversationId);
    if (hit && this.now() - hit.atMs < 60_000) return hit;
    const [owner, e2e] = await Promise.all([this.d.conversations.owner(conversationId).catch(() => null), this.d.conversations.isE2E(conversationId).catch(() => false)]);
    const v = { atMs: this.now(), owner, e2e };
    // No copy yet: asked again next time (its Mac may send it any moment).
    if (owner === null) return v;
    this.convCache.set(conversationId, v);
    if (this.convCache.size > 5_000) this.convCache.delete(this.convCache.keys().next().value!);
    return v;
  }

  /** Whether a session's account copy is (or, with none yet, would be) end-to-end encrypted. */
  private async sessionE2E(userId: string, key: string): Promise<boolean> {
    const c = await this.conv(key);
    return c.owner === null ? await this.d.conversations.accountE2E(userId).catch(() => true) : c.e2e;
  }

  /**
   * Whether a session's turns are sealed: a Mac session's account copy is end-to-end encrypted, or a
   * cloud session was started encrypted (older cloud sessions keep plaintext turns: their copy was
   * plaintext from the start, whatever the account's setting is now).
   */
  private async sealedSession(userId: string, key: string, m: CodeMachineLike, state?: FailoverAccountState): Promise<boolean> {
    if (m.agentId === CLOUD_SESSIONS_AGENT_ID) return !!(state ?? (await this.load(userId)).state).cloudSessions?.[key]?.e2e;
    return this.sessionE2E(userId, key);
  }

  /**
   * A charge for workspace time found the wallet empty (billing.ts) and the balance isn't back yet.
   * Checked against a fresh balance, so a top-up clears it at once.
   */
  private async walletSpent(userId: string): Promise<boolean> {
    const billing = this.d.manager?.billing;
    if (!billing || !(await billing.walletSpent(userId).catch(() => false))) return false;
    const fresh = await this.d.account(userId).catch(() => null);
    if (!fresh?.funded) return true;
    this.accountCache.delete(userId);
    await billing.clearWalletSpent(userId).catch(() => undefined);
    return false;
  }

  private async eligible(userId: string): Promise<{ verified: boolean; funded: boolean; github: boolean }> {
    const hit = this.accountCache.get(userId);
    if (hit && this.now() - hit.atMs < 60_000) return hit;
    const [a, token] = await Promise.all([this.d.account(userId).catch(() => ({ verified: false, funded: false })), this.d.githubToken(userId).catch(() => null)]);
    const v = { ...a, github: !!token };
    this.accountCache.set(userId, { atMs: this.now(), ...v });
    if (this.accountCache.size > 5_000) this.accountCache.delete(this.accountCache.keys().next().value!);
    return v;
  }

  /** The caps for an account: its plan's (Plans), else the service's. */
  private async caps(userId: string): Promise<CodeFailoverDeps["caps"]> {
    const plan = await this.d.capsFor?.(userId).catch(() => null);
    return plan ? { ...this.d.caps, ...plan } : this.d.caps;
  }

  /**
   * Why this session's turn can't run in the cloud now, or null: a billing or abuse limit (or the
   * cloud off on this server, or another account's conversation). Nothing about the session itself
   * stops it (logic.ts codeBlock): no GitHub, no remote, end-to-end encryption, never synced, the
   * account's failover switch and the Mac's phone controls all run.
   */
  async blockFor(userId: string, state: FailoverAccountState, _m: CodeMachineLike, s: SessionLike): Promise<CodeBlock | null> {
    if (!this.enabled) return "server_off";
    const key = sessionKeyOf(s);
    const mgr = this.d.manager!;
    const [c, acct, walletSpent, spent, counts, live, busy, caps] = await Promise.all([
      this.conv(key), this.eligible(userId), this.walletSpent(userId), mgr.spentToday(userId, key), mgr.counts(userId), mgr.store.liveForSession(userId, key), this.busyWorkspaces(userId, key, state), this.caps(userId),
    ]);
    return codeBlock({
      failoverEnabled: true, workspacesEnabled: true, synced: c.owner === userId || c.owner === null,
      verified: acct.verified, funded: acct.funded, walletSpent, sessionSpentToday: spent.session, accountSpentToday: spent.account,
      // The account's cap counts only workspaces with a turn running: idle ones make room (manager.ts open).
      accountActive: busy, totalActive: counts.total, hasWorkspace: !!live, config: caps,
    });
  }

  /** Whether a workspace's session has a turn running now (it can't be evicted to make room). */
  private turnRunning(state: FailoverAccountState, sessionKey: string): boolean {
    const t = state.code?.[sessionKey]?.turn;
    return !!t && t.untilMs > this.now();
  }

  /** The account's other live workspaces with a turn running now. */
  private async busyWorkspaces(userId: string, key: string, state: FailoverAccountState): Promise<number> {
    const live = await this.d.manager!.store.listLiveForUser(userId).catch(() => []);
    return live.filter((w) => w.sessionKey !== key && (this.turnRunning(state, w.sessionKey) || this.running.has(w.sessionKey))).length;
  }

  /** `runner` for each session of these machines (by session id); the sessions' checks run side by side. */
  async statuses(userId: string, machines: CodeMachineLike[]): Promise<Map<string, RunnerStatus>> {
    const out = new Map<string, RunnerStatus>();
    const { state } = await this.load(userId);
    const nowMs = this.now();
    const all = machines.flatMap((m) => m.sessions.map((s) => ({ m, s })));
    const found = await Promise.all(all.map(async ({ m, s }) => {
      const key = sessionKeyOf(s);
      const lease = state.code?.[key];
      if (m.agentId === CLOUD_SESSIONS_AGENT_ID) {
        // A session that belongs to no Mac: it runs in the cloud whenever there's work.
        const running = !!lease?.turn && lease.turn.untilMs > nowMs;
        return [s.sessionId, { state: "cloud", text: running ? "Running in the cloud" : "In the cloud", lastHeardMs: null, canMessage: true }] as const;
      }
      // End-to-end encrypted or not, the cloud runs it (an encrypted one with the sending device's turn
      // key, e2e-turn.ts); only a billing or abuse limit is said, in one line with its fix.
      const block = m.online || lease ? null : await this.blockFor(userId, state, m, s).catch(() => "server_off" as const);
      const st = runnerStatus({
        machineName: m.name, online: m.online, lastHeardMs: m.updatedAtMs || null, nowMs, graceMs: this.messageGraceMs, messageGraceMs: this.messageGraceMs,
        pendingMessage: !!state.codeQueue?.[key] || !!state.codeE2E?.[key]?.messages.length, block: block ? "code_later" : null, cloudLease: !!lease && this.enabled,
      });
      // The limit and its fix (CodeBlock). Messages are still taken: kept, and run once it's lifted.
      return [s.sessionId, block ? { ...st, text: codeBlockLine(block), reason: block as never, canMessage: true } : st] as const;
    }));
    for (const [id, st] of found) out.set(id, st as RunnerStatus);
    return out;
  }

  // ---- Commands from the web and the iPhone ----

  /**
   * A command for a session while its Mac is away (or while the cloud holds it). null: not the
   * cloud's (the caller sends it to the Mac as before).
   */
  async command(userId: string, m: CodeMachineLike, action: string, args: Record<string, unknown>): Promise<Answer | null> {
    const sessionId = typeof args.sessionId === "string" ? args.sessionId : null;
    const s = sessionId ? m.sessions.find((x) => x.sessionId === sessionId) : undefined;
    if (!s) return null;
    const key = sessionKeyOf(s);
    const id = (kind: string) => `${CLOUD_CMD_PREFIX}${kind}-${s.sessionId}`;
    // Reading a session never waits for its Mac: while it's away the account's copy answers at once
    // (its synced conversation; none yet: the session with no messages), whether or not the cloud can run it.
    if ((action === "snapshot" || action === "messages") && !m.online && m.agentId !== CLOUD_SESSIONS_AGENT_ID) {
      const owner = (await this.conv(key)).owner;
      if (owner !== null && owner !== userId) return null;
      return { status: 202, body: { commandId: id(action === "snapshot" ? "snap" : "msgs") } };
    }
    // Settings (title, model, mode) while its Mac is away: kept on the account's copy at once and
    // applied on the Mac when it's back (sweepAccount); cloud turns use them meanwhile.
    if (action === "settings" && !m.online && m.agentId !== CLOUD_SESSIONS_AGENT_ID) return this.settingsAway(userId, m, s, args);
    // A sealed message for an end-to-end encrypted session whose Mac is away: kept (sealed) for its
    // Mac's desktop app, the only thing there that can open it. Never run here.
    // (Not a turn decision: an online Mac takes the message itself, so the client sends it as usual.)
    // With `cloud` (a turn key and the history, e2e-turn.ts) the cloud runs it when it can.
    // A web turn (CODE_E2E_ANYWHERE): the web's message for an encrypted session no Mac is running.
    if (action === "message" && args.webTurn && typeof args.webTurn === "object") {
      if (m.online && m.agentId !== CLOUD_SESSIONS_AGENT_ID) return { status: 409, body: { error: "agent_connected", message: "Its computer is back: send it again." } };
      return this.e2eWebTurn(userId, m, s, typeof args.text === "string" ? args.text : "", args.webTurn as Record<string, unknown>);
    }
    // A sealed message for an encrypted cloud session (CODE_E2E_ANYWHERE): run with the device's turn key; no Mac to keep it for.
    if (action === "message" && args.e2e && typeof args.e2e === "object" && m.agentId === CLOUD_SESSIONS_AGENT_ID) {
      if (!this.d.e2eAnywhere || !(await this.sealedSession(userId, key, m))) return { status: 409, body: { error: "e2e_off", message: "This session isn't end-to-end encrypted." } };
      if (!args.cloud || typeof args.cloud !== "object") return { status: 409, body: { error: "update_app", message: "Update the app to send to this session." } };
      return this.e2eMessageCloud(userId, m, s, args.e2e as E2EQueuedMessage, args.cloud as Record<string, unknown>, false);
    }
    if (action === "message" && args.e2e && typeof args.e2e === "object" && m.agentId !== CLOUD_SESSIONS_AGENT_ID) {
      if (!m.online) {
        if (args.cloud && typeof args.cloud === "object") return this.e2eMessageCloud(userId, m, s, args.e2e as E2EQueuedMessage, args.cloud as Record<string, unknown>, args.stepUp === true);
        return this.e2eMessageAway(userId, m, s, args.e2e as E2EQueuedMessage, args.stepUp === true);
      }
      return { status: 409, body: { error: "agent_connected", message: "Its computer is back: send it again." } };
    }
    if (!this.enabled) return null;
    const { state } = await this.load(userId);
    const lease = state.code?.[key];
    if (this.turnFor(m, this.now()).where === "desktop") {
      if (!lease) return null;
      // The Mac is back: hand back first; while the cloud's turn is still stopping, wait.
      if (lease.turn && lease.turn.untilMs > this.now()) {
        await this.patchLease(userId, key, lease.epoch, { cancel: true });
        if (action === "message") return { status: 409, body: { error: "cloud_running", message: "A turn is finishing in the cloud. Try again in a moment." } };
        return null;
      }
      await this.handBack(userId, key, lease, m).catch(() => undefined);
      return null;
    }
    // This session only (not every session of the machine).
    const status = (await this.statuses(userId, [{ ...m, sessions: [s] }])).get(s.sessionId);
    if (!lease && !status?.canMessage) return null;
    // It can't continue in the cloud: a message is kept for its Mac; anything else goes to the Mac (which is away).
    if (!lease && status?.reason && action !== "message") return null;
    switch (action) {
      case "snapshot":
      case "messages":
        return { status: 202, body: { commandId: id(action === "snapshot" ? "snap" : "msgs") } };
      case "message":
        return this.message(userId, m, s, String(args.text ?? ""), typeof args.via === "string" ? args.via : "web", args.stepUp === true);
      case "approve": {
        if (!lease?.approval || lease.approval.callId !== args.callId) return { status: 409, body: { error: "no_approval", message: "Nothing is waiting for that approval." } };
        await this.patchLease(userId, key, lease.epoch, { approval: { ...lease.approval, answer: args.approved === true } });
        return { status: 202, body: { commandId: id("done") } };
      }
      case "cancel": {
        if (lease) await this.patchLease(userId, key, lease.epoch, { cancel: true });
        return { status: 202, body: { commandId: id("done") } };
      }
      case "stop_task": {
        // The one background task here is the cloud turn: stopping it is the turn's Stop.
        const turn = lease?.turn && lease.turn.untilMs > this.now() ? lease.turn : null;
        if (!turn || turn.id !== args.taskId) return { status: 409, body: { error: "no_task", message: "That task isn't running." } };
        await this.patchLease(userId, key, lease!.epoch, { cancel: true });
        return { status: 202, body: { commandId: id("done") } };
      }
      default:
        return { status: 409, body: { error: "in_cloud", message: "This session is running in the cloud; change it on the Mac when it's back." } };
    }
  }

  private async settingsAway(userId: string, m: CodeMachineLike, s: SessionLike, args: Record<string, unknown>): Promise<Answer | null> {
    const key = sessionKeyOf(s);
    const c = await this.conv(key);
    if (c.owner !== null && c.owner !== userId) return null;
    const e2e = c.owner === null ? await this.d.conversations.accountE2E(userId).catch(() => true) : c.e2e;
    const title = typeof args.title === "string" && args.title.trim() ? args.title.replace(/\s+/g, " ").trim().slice(0, 120) : undefined;
    const e2eTitle = args.e2eTitle && typeof args.e2eTitle === "object" ? (args.e2eTitle as Record<string, unknown>) : undefined;
    const model = typeof args.model === "string" && args.model ? args.model.slice(0, 200) : undefined;
    const mode = typeof args.mode === "string" && ["ask", "auto-edits", "plan", "auto", "full"].includes(args.mode) ? args.mode : undefined;
    if (mode === "full" && args.confirmFull !== true) return { status: 409, body: { error: "confirm_full", message: "Full access runs every command without asking, except hard refusals. Confirm it to turn it on." } };
    // End-to-end encrypted: the title only sealed (a device with the key made it); the model and mode
    // are kept in the clear (the Mac's session list already names them, and its provider applies them).
    if (e2e) return this.settingsAwayE2E(userId, m, s, { title, e2eTitle, model, mode });
    if (e2eTitle) return { status: 409, body: { error: "e2e_off", message: "This session isn't end-to-end encrypted." } };
    if (!this.d.conversations.setHead) return { status: 409, body: { error: "agent_not_connected", message: "Change this once its computer is back online." } };
    if (!title && !model && !mode) return { status: 202, body: { commandId: `${CLOUD_CMD_PREFIX}done-${s.sessionId}` } };
    if (c.owner === null) {
      await this.d.conversations.create(userId, key, s.title);
      this.convCache.delete(key);
    }
    const head = await this.d.conversations.head?.(userId, key).catch(() => null);
    const prev = (head?.meta?.codeSession && typeof head.meta.codeSession === "object" ? head.meta.codeSession : {}) as Record<string, unknown>;
    await this.d.conversations.setHead(userId, key, {
      ...(title ? { title } : {}),
      meta: { ...(head?.meta ?? {}), codeSession: { ...prev, sessionId: s.sessionId, ...(model ? { model } : {}), ...(mode ? { mode } : {}) } },
    });
    const nowMs = this.now();
    await this.mutate(userId, (st) => {
      const cur = st.codeSettings?.[key];
      const settings = { ...(cur?.settings ?? {}), ...(title ? { title } : {}), ...(model ? { model } : {}), ...(mode ? { mode } : {}), ...(mode === "full" ? { confirmFull: true as const } : {}) };
      if (mode && mode !== "full") delete settings.confirmFull;
      const lease = st.code?.[key];
      return {
        ...st,
        codeSettings: { ...st.codeSettings, [key]: { agentId: m.agentId, sessionId: s.sessionId, atMs: nowMs, settings } },
        // A turn the cloud runs next uses the new mode.
        ...(lease && mode ? { code: { ...st.code, [key]: { ...lease, mode } } } : {}),
      };
    });
    this.d.log?.info({ userId, sessionId: s.sessionId, model: !!model, mode, title: !!title }, "code_settings_away");
    return { status: 202, body: { commandId: `${CLOUD_CMD_PREFIX}done-${s.sessionId}` } };
  }

  /** Settings while an end-to-end encrypted session's Mac is away: a sealed title, the model and mode in the clear. */
  private async settingsAwayE2E(userId: string, m: CodeMachineLike, s: SessionLike, a: { title?: string; e2eTitle?: Record<string, unknown>; model?: string; mode?: string }): Promise<Answer> {
    const key = sessionKeyOf(s);
    if (a.title) return { status: 409, body: { error: "e2e_required", message: "This session is end-to-end encrypted: rename it in the EdgeCoder app." } };
    if (!a.e2eTitle && !a.model && !a.mode) return { status: 202, body: { commandId: `${CLOUD_CMD_PREFIX}done-${s.sessionId}` } };
    if (a.e2eTitle) {
      if (!this.d.conversations.setE2ETitle) return { status: 409, body: { error: "agent_not_connected", message: "Change this once its computer is back online." } };
      await this.d.conversations.setE2ETitle(userId, key, a.e2eTitle);
      this.convCache.delete(key);
    }
    const nowMs = this.now();
    await this.mutate(userId, (st) => {
      const next: FailoverAccountState = { ...st };
      if (a.model || a.mode) {
        const cur = st.codeSettings?.[key];
        const settings = { ...(cur?.settings ?? {}), ...(a.model ? { model: a.model } : {}), ...(a.mode ? { mode: a.mode } : {}), ...(a.mode === "full" ? { confirmFull: true as const } : {}) };
        if (a.mode && a.mode !== "full") delete settings.confirmFull;
        delete settings.title;
        next.codeSettings = { ...st.codeSettings, [key]: { agentId: m.agentId, sessionId: s.sessionId, atMs: nowMs, settings } };
      }
      if (a.e2eTitle) {
        const cur = st.codeE2E?.[key];
        next.codeE2E = { ...st.codeE2E, [key]: { agentId: m.agentId, sessionId: s.sessionId, atMs: cur?.atMs ?? nowMs, messages: cur?.messages ?? [], title: { e2e: a.e2eTitle, atMs: nowMs } } };
      }
      return next;
    });
    this.d.log?.info({ userId, sessionId: s.sessionId, model: !!a.model, mode: a.mode, title: !!a.e2eTitle, e2e: true }, "code_settings_away");
    return { status: 202, body: { commandId: `${CLOUD_CMD_PREFIX}done-${s.sessionId}` } };
  }

  /** A sealed message for an end-to-end encrypted session whose Mac is away: into its conversation (sealed) and kept for its Mac's app. */
  private async e2eMessageAway(userId: string, m: CodeMachineLike, s: SessionLike, msg: E2EQueuedMessage, stepUp = false): Promise<Answer> {
    const nowMs = this.now();
    const recent = (this.sent.get(userId) ?? []).filter((t) => nowMs - t < 60_000);
    if (recent.length >= 20) return { status: 429, body: { error: "rate_limited", message: "Too many messages; try again in a minute." } };
    this.sent.set(userId, [...recent, nowMs]);
    const key = sessionKeyOf(s);
    const c = await this.conv(key);
    if (c.owner !== null && c.owner !== userId) return { status: 409, body: { error: "no_sync", message: "This session belongs to another account." } };
    if (!(await this.sessionE2E(userId, key))) return { status: 409, body: { error: "e2e_off", message: "This session isn't end-to-end encrypted." } };
    if (!this.d.conversations.appendE2E) return { status: 409, body: { error: "agent_not_connected", message: AWAY_MESSAGE_E2E } };
    const { state } = await this.load(userId);
    if ((state.codeE2E?.[key]?.messages.length ?? 0) >= MAX_E2E_FOR_MAC) return { status: 429, body: { error: "queue_full", message: `${MAX_E2E_FOR_MAC} messages are waiting for its computer; send more once it's back.` } };
    await this.d.conversations.appendE2E(userId, key, msg);
    this.convCache.delete(key);
    await this.mutate(userId, (st) => {
      const cur = st.codeE2E?.[key];
      const messages = [...(cur?.messages ?? []).filter((x) => x.messageId !== msg.messageId), { messageId: msg.messageId, createdAtMs: msg.createdAtMs, ...(stepUp ? { stepUp: true as const } : {}) }].slice(-MAX_E2E_FOR_MAC);
      return { ...st, codeE2E: { ...st.codeE2E, [key]: { agentId: m.agentId, sessionId: s.sessionId, atMs: cur?.atMs ?? nowMs, messages, ...(cur?.title ? { title: cur.title } : {}) } } };
    });
    this.d.log?.info({ userId, sessionId: s.sessionId }, "code_e2e_message_kept");
    return { status: 202, body: { commandId: `${CLOUD_CMD_PREFIX}msg-${s.sessionId}` } };
  }

  /**
   * A sealed message for an end-to-end encrypted session whose Mac is away, with what the cloud
   * needs to run it (e2e-turn.ts): the device's turn key, that key wrapped under the chat key, and
   * the session's recent history. The sealed copy is stored (and kept for the Mac, which runs it if
   * it's back first); the key and history stay in memory on this machine until the turn starts.
   * When a billing or abuse limit stops the cloud now, it's kept all the same (for the Mac, and its
   * turn for the cloud once the limit is lifted while the key is still here); devices say the limit.
   */
  private async e2eMessageCloud(userId: string, m: CodeMachineLike, s: SessionLike, msg: E2EQueuedMessage, cloud: Record<string, unknown>, stepUp = false): Promise<Answer> {
    const turnKey = turnKeyFrom(cloud.turnKid, cloud.turnKey, cloud.wrap);
    const history = turnHistory(cloud.history, HISTORY_MESSAGES);
    if (!turnKey || !history) return { status: 400, body: { error: "bad_request", message: "That message couldn't be read; try again." } };
    const key = sessionKeyOf(s);
    const { state } = await this.load(userId);
    const blocked = !this.enabled ? ("server_off" as const) : state.code?.[key] ? null : await this.blockFor(userId, state, m, s).catch(() => "server_off" as const);
    // A cloud session has no Mac to keep it for: it runs here or not at all.
    if (m.agentId === CLOUD_SESSIONS_AGENT_ID) {
      if (blocked) return { status: 409, body: { error: blocked, message: `Can't run it in the cloud: ${CODE_BLOCK_TEXT[blocked]}.` } };
      const added = await this.appendSealedForCloud(userId, key, msg);
      if (added) return added;
    } else {
      const kept = await this.e2eMessageAway(userId, m, s, msg, stepUp);
      if (kept.status !== 202 || blocked === "server_off" || blocked === "workspaces_off" || blocked === "no_sync") return kept;
    }
    return this.queueSealedTurn(userId, m, s, { key: turnKey, history, atMs: this.now() }, "code_e2e_message_cloud");
  }

  /** A sealed message into an encrypted session's conversation, for the cloud only (nothing kept for a Mac). null: added. */
  private async appendSealedForCloud(userId: string, key: string, msg: E2EQueuedMessage): Promise<Answer | null> {
    const nowMs = this.now();
    const recent = (this.sent.get(userId) ?? []).filter((t) => nowMs - t < 60_000);
    if (recent.length >= 20) return { status: 429, body: { error: "rate_limited", message: "Too many messages; try again in a minute." } };
    this.sent.set(userId, [...recent, nowMs]);
    const c = await this.conv(key);
    if (c.owner !== null && c.owner !== userId) return { status: 409, body: { error: "no_sync", message: "This session belongs to another account." } };
    if (!this.d.conversations.appendE2E) return { status: 409, body: { error: "e2e_off", message: AWAY_MESSAGE_E2E } };
    await this.d.conversations.appendE2E(userId, key, msg);
    this.convCache.delete(key);
    return null;
  }

  /** A turn's key and history kept here (memory only) and the turn queued; the cloud takes it when it's due. */
  private async queueSealedTurn(userId: string, m: CodeMachineLike, s: SessionLike, turn: E2ETurn, event: string): Promise<Answer> {
    const key = sessionKeyOf(s);
    const nowMs = turn.atMs;
    for (const [k, t] of this.e2eTurns) if (nowMs - t.atMs > E2E_TURN_TTL_MS) this.e2eTurns.delete(k);
    this.e2eTurns.set(key, turn);
    await this.mutate(userId, (st0) => {
      // A cloud session: newest first in the list (its title stays sealed).
      const cs = st0.cloudSessions?.[key];
      const st = cs ? { ...st0, cloudSessions: { ...st0.cloudSessions, [key]: { ...cs, updatedAtMs: nowMs } } } : st0;
      const lease = st.code?.[key];
      if (lease) return { ...st, code: { ...st.code, [key]: { ...lease, pendingAtMs: nowMs } } };
      return { ...st, codeQueue: { ...st.codeQueue, [key]: { agentId: m.agentId, sessionId: s.sessionId, atMs: st.codeQueue?.[key]?.atMs ?? nowMs } } };
    });
    this.d.log?.info({ userId, sessionId: s.sessionId }, event);
    if (this.turnFor(m, nowMs).where === "cloud") {
      await this.takeOver(userId, m, s).catch((err) => this.d.log?.warn({ err: (err as Error).message }, "cloud_code_takeover_failed"));
    }
    return { status: 202, body: { commandId: `${CLOUD_CMD_PREFIX}msg-${s.sessionId}` } };
  }

  /**
   * A web turn (docs/chat-e2e.md "Web turns"; CODE_E2E_ANYWHERE): the web app holds no chat key, so
   * it sends its message in the clear with a one-time turn key it made (`w_…`, kept in the tab to
   * read the turn back) and the history it could read. The message is sealed here under that key,
   * the key is wrapped to each of the account's active devices (`pw`), and the turn runs in the
   * cloud only: it's never kept for a Mac (a Mac runs only what a device with the chat key sealed).
   * Nothing of it is stored in the clear; the key and history stay in memory as for a device's turn.
   */
  private async e2eWebTurn(userId: string, m: CodeMachineLike, s: SessionLike, text: string, web: Record<string, unknown>): Promise<Answer> {
    if (!this.d.e2eAnywhere) return { status: 409, body: { error: "e2e", message: E2E_PLAIN_REFUSED } };
    const key = sessionKeyOf(s);
    const { state } = await this.load(userId);
    if (!(await this.sealedSession(userId, key, m, state))) return { status: 409, body: { error: "e2e_off", message: "This session isn't end-to-end encrypted." } };
    const body = text.trim() ? text.slice(0, 32_000) : "";
    const history = turnHistory(web.history ?? [{ role: "user", content: body }], HISTORY_MESSAGES);
    if (!body || !history || history[history.length - 1].content !== body) return { status: 400, body: { error: "bad_request", message: "That message couldn't be read; try again." } };
    // In order: the web can't read sealed messages waiting for the Mac or another turn waiting here,
    // so its turn would run ahead of them without them (docs/chat-e2e.md "Web turns").
    const nowMs = this.now();
    const waiting = this.e2eTurns.get(key);
    if ((state.codeE2E?.[key]?.messages?.length ?? 0) > 0 || (waiting && nowMs - waiting.atMs <= E2E_TURN_TTL_MS)) {
      return { status: 409, body: { error: "e2e_waiting", message: "A message sent from the app is still waiting; send this from the app, or once it has run." } };
    }
    const blocked = !this.enabled ? ("server_off" as const) : state.code?.[key] ? null : await this.blockFor(userId, state, m, s).catch(() => "server_off" as const);
    if (blocked) return { status: 409, body: { error: blocked, message: `Can't run it in the cloud: ${CODE_BLOCK_TEXT[blocked]}.` } };
    if (this.rateLimited(userId, nowMs)) return { status: 429, body: { error: "rate_limited", message: "Too many messages; try again in a minute." } };
    // Wrapped to the account's devices as they are now (never a cached list: a removed device gets none).
    const devices = await this.d.conversations.e2eDevices?.(userId).catch(() => []) ?? [];
    if (!devices.length) return { status: 409, body: { error: "no_devices", message: "Approve a device for end-to-end encryption first." } };
    const turnKey = webTurnKeyFrom(web.turnKid, web.turnKey, key, devices);
    if (!turnKey) return { status: 400, body: { error: "bad_request", message: "That message couldn't be read; try again." } };
    const messageId = `web-${randomUUID()}`;
    const e2e = sealTurnMessage(turnKey, key, { messageId, role: "user", updatedAtMs: nowMs, content: body, extra: { via: "web" } });
    const added = await this.appendSealedForCloud(userId, key, { messageId, createdAtMs: nowMs, e2e });
    if (added) return added;
    return this.queueSealedTurn(userId, m, s, { key: turnKey, history, atMs: nowMs, web: true }, "code_e2e_web_turn");
  }

  /** Whether this account sent 20 messages in the last minute (without counting this one). */
  private rateLimited(userId: string, nowMs: number): boolean {
    return (this.sent.get(userId) ?? []).filter((t) => nowMs - t < 60_000).length >= 20;
  }

  /** Whether the account has an active E2E device (the `e2eWeb` flag); cached for half a minute. */
  private async anyE2EDevice(userId: string): Promise<boolean> {
    const nowMs = this.now();
    const hit = this.e2eDevicesSeen.get(userId);
    if (hit && nowMs - hit.atMs < 30_000) return hit.any;
    const any = ((await this.d.conversations.e2eDevices?.(userId).catch(() => null)) ?? []).length > 0;
    this.e2eDevicesSeen.set(userId, { atMs: nowMs, any });
    if (this.e2eDevicesSeen.size > 10_000) this.e2eDevicesSeen.delete(this.e2eDevicesSeen.keys().next().value!);
    return any;
  }

  /**
   * What waits for end-to-end encrypted sessions' Macs (GET /portal/api/code/e2e-inbox): each
   * session's sealed messages (envelopes from its conversation) and sealed new title. The desktop
   * app on that Mac opens them, applies them, and clears them (e2eInboxDone).
   */
  async e2eInbox(userId: string): Promise<Array<{ sessionId: string; agentId: string; conversationId: string; atMs: number; messages: Array<E2EQueuedMessage & { stepUp?: true }>; missing: string[]; title?: { e2e: Record<string, unknown>; atMs: number } }>> {
    const { state } = await this.load(userId);
    const out = [];
    for (const [key, q] of Object.entries(state.codeE2E ?? {})) {
      const ids = q.messages.map((x) => x.messageId);
      const found = ids.length && this.d.conversations.envelopes
        ? await this.d.conversations.envelopes(userId, key, ids, Math.min(...q.messages.map((x) => x.createdAtMs))).catch(() => [])
        : [];
      const have = new Set(found.map((x) => x.messageId));
      out.push({
        sessionId: q.sessionId, agentId: q.agentId, conversationId: key, atMs: q.atMs,
        messages: q.messages.flatMap((x) => found.filter((f) => f.messageId === x.messageId).map((f) => (x.stepUp ? { ...f, stepUp: true as const } : f))),
        missing: ids.filter((id) => !have.has(id)),
        ...(q.title ? { title: q.title } : {}),
      });
    }
    return out;
  }

  /** The Mac's app applied these (or couldn't open them): no longer kept. False: nothing of it was waiting. */
  async e2eInboxDone(userId: string, sessionId: string, done: { messageIds: string[]; titleAtMs?: number }): Promise<boolean> {
    const ids = new Set(done.messageIds);
    const saved = await this.mutate(userId, (st) => {
      const entry = Object.entries(st.codeE2E ?? {}).find(([, q]) => q.sessionId === sessionId);
      if (!entry) return null;
      const [key, q] = entry;
      const messages = q.messages.filter((x) => !ids.has(x.messageId));
      const title = q.title && q.title.atMs !== done.titleAtMs ? q.title : undefined;
      if (messages.length === q.messages.length && !!title === !!q.title) return null;
      const codeE2E = { ...st.codeE2E };
      if (messages.length || title) codeE2E[key] = { agentId: q.agentId, sessionId: q.sessionId, atMs: q.atMs, messages, ...(title ? { title } : {}) };
      else delete codeE2E[key];
      return { ...st, codeE2E };
    });
    return saved !== null;
  }

  /** The result of a cloud command id (GET /portal/api/code/commands/cloud-…). */
  async result(userId: string, commandId: string, findSession: (sessionId: string) => Promise<{ machine: CodeMachineLike; session: SessionLike } | null>): Promise<Answer | null> {
    const m = /^cloud-(snap|msgs|msg|done)-([0-9a-f-]{36})$/.exec(commandId);
    if (!m) return null;
    if (m[1] === "done") return { status: 200, body: { status: "done", result: { ok: true } } };
    if (m[1] === "msg") return { status: 200, body: { status: "done", result: { queued: true, cloud: true } } };
    const found = await findSession(m[2]);
    if (!found) return { status: 404, body: { error: "unknown_command" } };
    const key = sessionKeyOf(found.session);
    const owner = (await this.conv(key)).owner;
    if (owner !== userId && owner !== null) return { status: 404, body: { error: "unknown_command" } };
    const { state } = await this.load(userId);
    const lease = state.code?.[key] ?? null;
    // No account copy yet (its Mac hasn't sent it): the session, no messages.
    const items = owner === null ? [] : await this.tail(userId, key, m[1] === "snap" ? TAIL_MESSAGES : ACCOUNT_PAGE);
    if (m[1] === "msgs") return { status: 200, body: { status: "done", result: { conversationId: key, items } } };
    // Settings and the e2e flags even with no account copy yet (as accountRead): else a device reads an
    // encrypted session as plain and sends in the clear (refused), and misses settings changed while away.
    const settings = await this.withE2ECloud(userId, state, found.machine, found.session, await this.settingsOf(userId, key, state));
    return { status: 200, body: { status: "done", result: this.snapshot(found.machine, found.session, lease, items, this.queuedFor(state, key), settings) } };
  }

  /**
   * A session read from the account's copy (GET /portal/api/code/sessions/:id/account): at once,
   * whether its Mac is online or not. No `beforeId`: the session with its newest messages (the
   * snapshot clients render first; the Mac, when online, adds its live state). `beforeId`: the page
   * before that message, oldest first, with `more` when there are earlier ones.
   */
  async accountRead(userId: string, m: CodeMachineLike, s: SessionLike, opts: { beforeId?: string; limit?: number } = {}): Promise<Answer> {
    const key = sessionKeyOf(s);
    const owner = (await this.conv(key)).owner;
    if (owner !== null && owner !== userId) return { status: 404, body: { error: "unknown_session" } };
    const limit = Math.max(1, Math.min(opts.limit ?? ACCOUNT_PAGE, ACCOUNT_PAGE_MAX));
    if (owner === null) {
      if (opts.beforeId) return { status: 200, body: { conversationId: key, items: [], more: false } };
      // No account copy yet (its Mac never synced one): still the session's settings and state. Without
      // them a device never learns the session is end-to-end encrypted (an e2e account's sessions are),
      // so it sends in the clear and is refused, and never sees a model changed while its Mac is away.
      const { state } = await this.load(userId);
      const lease = state.code?.[key] ?? null;
      const settings = await this.withE2ECloud(userId, state, m, s, await this.settingsOf(userId, key, state));
      return { status: 200, body: { ...this.snapshot(m, s, lease, [], this.queuedFor(state, key), settings), more: false, synced: false } };
    }
    if (opts.beforeId) {
      if (!this.d.conversations.page) return { status: 200, body: { conversationId: key, items: [], more: false } };
      const p = await this.d.conversations.page(userId, key, limit, opts.beforeId);
      return { status: 200, body: { conversationId: key, items: this.items(p.messages), more: p.more } };
    }
    const { state } = await this.load(userId);
    // One more than shown: whether there are earlier ones.
    const msgs = await this.d.conversations.latest(userId, key, limit + 1);
    const more = msgs.length > limit;
    const items = this.items(more ? msgs.slice(1) : msgs);
    const lease = state.code?.[key] ?? null;
    return { status: 200, body: { ...this.snapshot(m, s, lease, items, this.queuedFor(state, key), await this.withE2ECloud(userId, state, m, s, await this.settingsOf(userId, key, state))), more, synced: true } };
  }

  /**
   * An end-to-end encrypted session whose Mac is away: whether the cloud would run a message sent
   * with a turn key (e2eMessageCloud), so devices with the key send one.
   */
  private async withE2ECloud(userId: string, state: FailoverAccountState, m: CodeMachineLike, s: SessionLike, settings: SessionSettings): Promise<SessionSettings> {
    if (!settings.e2e || !this.d.conversations.appendE2E) return settings;
    const cloudOwned = m.agentId === CLOUD_SESSIONS_AGENT_ID;
    if (cloudOwned && !this.d.e2eAnywhere) return settings;
    // (Only while its Mac is away: an online Mac takes the message itself.)
    if (m.online === true && !cloudOwned) return settings;
    // Devices always seal with a turn key while its Mac is away (e2eCloud): the cloud runs it now, or
    // keeps it while a billing or abuse limit stops it (e2eCloudBlock, which devices say with its fix).
    const block: CodeBlock | null = !this.enabled ? "server_off" : state.code?.[sessionKeyOf(s)] ? null : await this.blockFor(userId, state, m, s).catch(() => "server_off" as const);
    // The web can send too when some device could open what it sends (a web turn's key is wrapped to the account's devices).
    const web = !block && !!this.d.e2eAnywhere && (await this.anyE2EDevice(userId));
    return { ...settings, e2eCloud: true, ...(web ? { e2eWeb: true } : {}), ...(block ? { e2eCloudBlock: block } : {}) };
  }


  /** The session's settings as the account keeps them: changed while its Mac was away, else what the Mac last sent. */
  private async settingsOf(userId: string, key: string, state: FailoverAccountState): Promise<SessionSettings> {
    const head = await this.d.conversations.head?.(userId, key).catch(() => null);
    const cs = head?.meta?.codeSession as { model?: unknown; mode?: unknown } | undefined;
    const queued = state.codeSettings?.[key]?.settings;
    const model = queued?.model ?? (typeof cs?.model === "string" ? cs.model : undefined);
    const mode = queued?.mode ?? (typeof cs?.mode === "string" ? cs.mode : undefined);
    // A cloud session is sealed only if it started so (an older one keeps plaintext turns).
    const cloudSession = state.cloudSessions?.[key];
    // (Behind CODE_E2E_ANYWHERE: with it off, a cloud session reads as before.)
    const e2e = cloudSession && this.d.e2eAnywhere ? !!cloudSession.e2e : head?.e2eTitle ? true : await this.sessionE2E(userId, key).catch(() => false);
    const changedAway = !!queued || !!state.codeE2E?.[key]?.title;
    return {
      ...(queued?.title ? { title: queued.title } : {}), ...(model ? { model } : {}), ...(mode ? { mode } : {}), ...(changedAway ? { changedAway: true } : {}),
      // End-to-end encrypted: the real title sealed (devices with the key open it), and the session marked so.
      ...(e2e ? { e2e: true } : {}), ...(head?.e2eTitle ? { e2eTitle: head.e2eTitle } : {}),
    };
  }

  /** Whether something waits for the session (a message the cloud or its Mac will run). */
  private queuedFor(state: FailoverAccountState, key: string): boolean {
    return !!state.codeQueue?.[key] || !!state.codeE2E?.[key]?.messages.length;
  }

  private async tail(userId: string, key: string, n: number) {
    return this.items(await this.d.conversations.latest(userId, key, n));
  }

  /** The account copy's messages as clients read them (code-remote.ts RemoteMessage); older portals' "earlier on its Mac" line left out. */
  private items(msgs: AccessMessage[]) {
    return msgs.filter((x) => x.extra?.cloudNotice !== "earlier").map((x) => x.e2e ? {
      // End-to-end encrypted: the envelope as stored, and the role it was sealed with (in its AAD).
      // Devices with the key open it and read the rest from its extra; the web shows the placeholder.
      id: x.messageId, role: x.role === "system" ? ("event" as const) : x.role, content: x.content, at: x.createdAtMs, e2e: x.e2e, e2eRole: x.role,
    } : ({
      id: x.messageId,
      role: x.role === "system" ? ("event" as const) : x.role,
      content: x.content.length > 4_000 ? `${x.content.slice(0, 3_999)}…` : x.content,
      at: x.createdAtMs,
      // ranIn: the clients' "Ran in the cloud" note (run-routing.ts ranNote).
      ...(x.extra?.ranIn === "cloud" ? { by: "remote" as const, ranIn: "cloud" as const } : {}),
      ...(typeof x.extra?.turnId === "string" ? { turnId: x.extra.turnId } : {}),
      ...(Array.isArray(x.extra?.steps) ? { steps: (x.extra!.steps as RemoteToolStep[]).slice(0, 50) } : {}),
      // From the Mac's transcript (session-account-sync.ts): who sent it, the turn's files, where the answer starts.
      ...(typeof x.extra?.by === "string" && x.role === "user" ? { by: x.extra.by } : {}),
      ...(Array.isArray(x.extra?.changedFiles) ? { changedFiles: (x.extra!.changedFiles as unknown[]).filter((f): f is string => typeof f === "string").slice(0, 50) } : {}),
      ...(x.extra?.undone === true ? { undone: true } : {}),
      ...(x.extra?.plan === true ? { plan: true } : {}),
      ...(typeof x.extra?.answerAt === "number" && x.content.length <= 4_000 ? { answerAt: x.extra.answerAt } : {}),
    }));
  }

  /** The session as the web and the iPhone read it (code-remote.ts RemoteSessionSnapshot), from the conversation. */
  private snapshot(m: CodeMachineLike, s: SessionLike, lease: CodeLease | null, tail: unknown[], queued: boolean, settings: SessionSettings = {}) {
    const nowMs = this.now();
    const turn = lease?.turn && lease.turn.untilMs > nowMs ? lease.turn : null;
    const waiting = lease?.approval && lease.approval.answer === undefined ? lease.approval : null;
    return {
      // Settings from the account's copy (changed from anywhere while its Mac was away, else the Mac's last).
      session: { id: s.sessionId, title: settings.title ?? s.title, projectId: s.projectId, model: settings.model ?? s.model ?? "auto", mode: lease || m.agentId === CLOUD_SESSIONS_AGENT_ID ? cloudMode(settings.mode ?? s.mode) : sessionMode(settings.mode ?? s.mode), ...(settings.changedAway ? { settingsPending: true } : {}), ...(settings.e2e ? { e2e: true } : {}), ...(settings.e2eTitle ? { e2eTitle: settings.e2eTitle } : {}), ...(settings.e2eCloud ? { e2eCloud: true } : {}), ...(settings.e2eWeb ? { e2eWeb: true } : {}), ...(settings.e2eCloudBlock ? { e2eCloudBlock: settings.e2eCloudBlock, e2eAway: e2eAwayText(settings.e2eCloudBlock) } : {}), running: !!turn, pending: waiting ? 1 : 0, queued: queued || lease?.pendingAtMs ? 1 : 0, updatedAt: nowMs,
        // In the cloud: a cloud session, or one the cloud holds; otherwise only read from the account's copy (its Mac away or slow).
        ...(lease || m.agentId === CLOUD_SESSIONS_AGENT_ID ? { cloud: true } : { accountCopy: true }),
        tasks: true, ...(turn ? { runningTasks: 1 } : {}) },
      seq: nowMs,
      // The conversation its messages are sealed for (end-to-end encrypted ones name it in their AAD).
      conversationId: sessionKeyOf(s),
      running: turn ? { turnId: turn.id, text: turn.activity ? `${turn.activity}…` : "", steps: [] } : null,
      pending: waiting ? [{ callId: waiting.callId, tool: waiting.tool, detail: waiting.detail || this.e2eApprovalDetail.get(waiting.callId) || "", approvable: true }] : [],
      queue: [],
      tail,
      machineName: m.name,
      // Background tasks (src/common/background-tasks.ts): the turn running in the cloud workspace.
      tasks: turn ? [cloudTurnTask(turn, lease?.cancel === true)] : [],
      now: nowMs,
    };
  }

  /** A message from the web or the phone: into the conversation, then run when the grace period is over. */
  private async message(userId: string, m: CodeMachineLike, s: SessionLike, text: string, via: string, stepUp = false): Promise<Answer> {
    const nowMs = this.now();
    const recent = (this.sent.get(userId) ?? []).filter((t) => nowMs - t < 60_000);
    if (recent.length >= 20) return { status: 429, body: { error: "rate_limited", message: "Too many messages; try again in a minute." } };
    this.sent.set(userId, [...recent, nowMs]);
    if (this.sent.size > 10_000) this.sent.delete(this.sent.keys().next().value!);
    const key = sessionKeyOf(s);
    const cloudOwned = m.agentId === CLOUD_SESSIONS_AGENT_ID;
    // A billing or abuse limit stops the cloud now: kept (for the cloud once it's lifted, or its Mac if back first: sweepAccount).
    const { state: before } = await this.load(userId);
    // End-to-end encrypted first: whatever else blocks it, nothing of it may be stored here in the clear.
    // (Also while the cloud holds it: an encrypted session's messages come sealed, with a turn key: e2eMessageCloud.)
    const e2e = cloudOwned ? !!before.cloudSessions?.[key]?.e2e : await this.sessionE2E(userId, key).catch(() => true);
    const blocked = e2e ? ("e2e" as const) : !cloudOwned && !before.code?.[key] ? await this.blockFor(userId, before, m, s).catch(() => "server_off" as const) : null;
    // Nothing of an encrypted chat (or another account's) is stored here in the clear.
    if (blocked === "e2e" || blocked === "no_sync") return { status: 409, body: { error: blocked, message: blocked === "e2e" ? E2E_PLAIN_REFUSED : "This session belongs to another account." } };
    // A Mac session with no synced conversation (started from the web or the iPhone): the account's copy starts here.
    // (Its Mac sends the session's earlier messages to the same conversation: session-account-sync.ts.)
    if (!cloudOwned && (await this.conv(key)).owner === null) {
      await this.d.conversations.create(userId, key, s.title);
      this.convCache.delete(key);
    }
    const forMac = blocked ? (before.codeQueue?.[key]?.forMac ?? []) : [];
    await this.d.conversations.append(userId, key, [{ messageId: `cloud-${randomUUID()}`, role: "user", content: text.slice(0, 32_000), createdAtMs: nowMs, extra: { ...(blocked ? {} : { ranIn: "cloud" }), via: via === "iphone" ? "iphone" : "web" } }]);
    if (blocked && !forMac.length) {
      await this.d.conversations.append(userId, key, [{ messageId: `cloud-${randomUUID()}`, role: "system", content: keptText(blocked), createdAtMs: nowMs + 1, extra: { cloudNotice: "for_mac" } }]).catch(() => undefined);
    }
    if (blocked) {
      await this.mutate(userId, (st) => ({
        ...st,
        codeQueue: { ...st.codeQueue, [key]: keptForMac(st.codeQueue?.[key], { agentId: m.agentId, sessionId: s.sessionId, atMs: nowMs }, text.slice(0, 32_000), stepUp) },
      }));
      return { status: 202, body: { commandId: `${CLOUD_CMD_PREFIX}msg-${s.sessionId}` } };
    }
    await this.mutate(userId, (st0) => {
      // A cloud session: newest first in the list, and named after its first message.
      const cs = st0.cloudSessions?.[key];
      const st = cs ? { ...st0, cloudSessions: { ...st0.cloudSessions, [key]: { ...cs, updatedAtMs: nowMs, title: cs.title || text.replace(/\s+/g, " ").trim().slice(0, 80) } } } : st0;
      const lease = st.code?.[key];
      if (lease) return { ...st, code: { ...st.code, [key]: { ...lease, pendingAtMs: nowMs } } };
      return { ...st, codeQueue: { ...st.codeQueue, [key]: { agentId: m.agentId, sessionId: s.sessionId, atMs: st.codeQueue?.[key]?.atMs ?? nowMs } } };
    });
    if (this.turnFor(m, nowMs).where === "cloud") {
      await this.takeOver(userId, m, s).catch((err) => this.d.log?.warn({ err: (err as Error).message }, "cloud_code_takeover_failed"));
    }
    return { status: 202, body: { commandId: `${CLOUD_CMD_PREFIX}msg-${s.sessionId}` } };
  }

  // ---- Taking over, running turns, handing back ----

  private async takeOver(userId: string, m: CodeMachineLike, s: SessionLike): Promise<void> {
    const key = sessionKeyOf(s);
    const { state } = await this.load(userId);
    if (!state.code?.[key] && (await this.blockFor(userId, state, m, s))) return;
    const project = m.projects.find((p) => p.projectId === s.projectId);
    // No GitHub remote: the turn runs without a repository (an empty project).
    const repo = projectRepo(project?.remote) ?? "";
    const nowMs = this.now();
    const saved = await this.mutate(userId, (st) => {
      const queued = st.codeQueue?.[key];
      const cur = st.code?.[key];
      const codeQueue = { ...st.codeQueue };
      delete codeQueue[key];
      // pendingAtMs counts from now, when the turn can run (not when the message was sent): an end-to-end
      // encrypted turn's key is in memory on the portal machine that took the message, and another
      // machine's sweep may take over first (after the grace period, or once a billing limit is
      // lifted). That machine leaves the turn to the one with the key, and calls it lost
      // (e2eTurnLost) only if no machine has started it E2E_TURN_LOST_MS after this.
      if (cur) return { ...st, codeQueue, code: { ...st.code, [key]: { ...cur, untilMs: nowMs + LEASE_TTL_MS, pendingAtMs: cur.pendingAtMs ?? (queued ? nowMs : null) } } };
      const epoch = st.epoch + 1;
      const lease: CodeLease = {
        holder: "cloud", epoch, sinceMs: nowMs, untilMs: nowMs + LEASE_TTL_MS, agentId: m.agentId, sessionId: s.sessionId, machineName: m.name,
        repo, branch: project?.branch ?? null, workBranch: workBranchFor(s.sessionId), mode: st.codeSettings?.[key]?.settings.mode ?? s.mode ?? "ask", turns: 0, commits: 0, pendingAtMs: nowMs,
      };
      return { ...st, epoch, codeQueue, code: { ...st.code, [key]: lease } };
    });
    if (!saved) return;
    this.d.log?.info({ userId, agentId: m.agentId, sessionId: s.sessionId, epoch: saved.code![key].epoch }, "cloud_code_takeover");
    this.startTurn(userId, key, m);
  }

  private startTurn(userId: string, key: string, m: CodeMachineLike): void {
    if (this.running.has(key)) return;
    const p = this.runTurn(userId, key, m)
      .catch((err) => this.d.log?.warn({ err: (err as Error).message.slice(0, 200) }, "cloud_code_turn_crashed"))
      .finally(() => this.running.delete(key));
    this.running.set(key, p);
  }

  /** sealed: an end-to-end encrypted turn's key: stored sealed (e2e-turn.ts), never in the clear. */
  private async say(userId: string, key: string, role: "assistant" | "system", content: string, extra: Record<string, unknown>, sealed?: TurnKey): Promise<void> {
    const messageId = `cloud-${randomUUID()}`;
    const createdAtMs = this.now();
    if (sealed) {
      if (!this.d.conversations.appendE2E) throw new Error("conversation e2e_unsupported");
      const e2e = sealTurnMessage(sealed, key, { messageId, role, updatedAtMs: createdAtMs, content, extra: { ranIn: "cloud", ...extra } });
      await this.d.conversations.appendE2E(userId, key, { messageId, createdAtMs, e2e, role });
      return;
    }
    await this.d.conversations.append(userId, key, [{ messageId, role, content, createdAtMs, extra: { ranIn: "cloud", ...extra } }]);
  }

  /** One turn for the waiting message(s), on this portal machine. */
  private async runTurn(userId: string, key: string, m: CodeMachineLike): Promise<void> {
    const turnId = randomUUID();
    const startMs = this.now();
    // End-to-end encrypted: only the machine that has the turn key runs it (e2e-turn.ts).
    const e2e = await this.sealedSession(userId, key, m).catch(() => m.agentId !== CLOUD_SESSIONS_AGENT_ID);
    const sealed = e2e ? this.e2eTurns.get(key) : undefined;
    if (e2e && !sealed) return this.e2eTurnLost(userId, key, startMs);
    // Claim the turn: only when none is running anywhere and a message waits.
    const claimed = await this.mutate(userId, (st) => {
      const cur = st.code?.[key];
      if (!cur || cur.pendingAtMs === null || cur.cancel || (cur.turn && cur.turn.untilMs > startMs)) return null;
      const next = { ...st, code: { ...st.code, [key]: { ...cur, turn: { id: turnId, startedAtMs: startMs, untilMs: startMs + LEASE_TTL_MS } } } };
      // The cloud runs what was kept for the Mac: no longer kept (its sealed title still is).
      // (Not for a web turn: the web couldn't read those messages, so they weren't in its history.)
      if (sealed && !sealed.web && st.codeE2E?.[key]) {
        const q = st.codeE2E[key];
        const codeE2E = { ...st.codeE2E };
        if (q.title) codeE2E[key] = { ...q, messages: [] };
        else delete codeE2E[key];
        next.codeE2E = codeE2E;
      }
      return next;
    });
    const lease = claimed?.code?.[key];
    if (!lease) return;
    // This turn's key and history: dropped here (a newer message's stay for the next turn).
    if (sealed && this.e2eTurns.get(key) === sealed) this.e2eTurns.delete(key);
    const tk = sealed?.key;
    const asked = new Set<string>();
    const epoch = lease.epoch;
    const mgr = this.d.manager!;
    const ac = new AbortController();
    let workspace: WorkspaceRow | null = null;
    let spent = 0;
    let outcome: TurnOutcome | null = null;
    let stopped = "";
    const finish = async (patch: Partial<CodeLease>) => {
      await this.mutate(userId, (st) => {
        const cur = st.code?.[key];
        if (!cur || cur.epoch !== epoch) return null;
        // A message that came in during the turn keeps it pending for the next one.
        const pendingAtMs = cur.pendingAtMs !== null && cur.pendingAtMs > startMs ? cur.pendingAtMs : null;
        return { ...st, code: { ...st.code, [key]: { ...cur, ...patch, pendingAtMs, turn: null, approval: null, cancel: false } } };
      });
    };
    try {
      // The repository is cloned with the account's GitHub connection, or without one (a public
      // repository). When it can't be (private and no connection, no access), the turn runs anyway,
      // without it: the reply's first line says so, with Connect GitHub.
      const token = lease.repo ? await this.d.githubToken(userId).catch(() => null) : null;
      // Before a workspace is made or started: a charge for workspace time found the wallet empty.
      if (await this.walletSpent(userId)) throw new StopTurn(WALLET_SPENT_TEXT);
      const { state: now } = await this.load(userId);
      const evictable = (w: WorkspaceRow) => !this.turnRunning(now, w.sessionKey) && !this.running.has(w.sessionKey);
      const openArgs = { userId, sessionKey: key, repo: lease.repo, branch: lease.branch, workBranch: lease.workBranch, leaseEpoch: epoch, token, repoless: true, evictable };
      let opened = await mgr.open(openArgs);
      // A workspace that started without the repository, now that GitHub is connected: made anew with
      // it, unless it holds commits of its own (they'd be lost).
      if (opened.ok && !opened.created && lease.repo && token && !opened.workspace.repo) {
        const st = await mgr.call<{ commits?: number }>(opened.workspace, "/v1/git/status", {}).catch(() => null);
        if (st && !st.commits) {
          await mgr.destroy(opened.workspace.id);
          opened = await mgr.open(openArgs);
        }
      }
      if (!opened.ok) throw new StopTurn(opened.message);
      workspace = opened.workspace;
      if (opened.cloneFailed) this.d.log?.info({ userId, sessionKey: key, token: !!token }, "cloud_code_repo_not_cloned");
      if (!lease.noted) {
        const projectId = m.sessions.find((x) => sessionKeyOf(x) === key)?.projectId;
        const project = m.projects.find((p) => p.projectId === projectId);
        const first = lease.agentId === CLOUD_SESSIONS_AGENT_ID
          ? cloudStartText({ repo: lease.repo || null, branch: lease.branch, mode: lease.mode })
          : !workspace.repo
          ? "Continuing in the cloud while its computer is away, without the repo (it isn't in the cloud yet)."
          : continuingText({ machineName: lease.machineName, branch: lease.branch, ahead: project?.ahead, dirty: project?.dirty, mode: lease.mode });
        await this.say(userId, key, "system", first, { cloudNotice: "continuing", workBranch: lease.workBranch }, tk);
        await this.patchLease(userId, key, epoch, { noted: true });
      }
      const spentBefore = await mgr.spentToday(userId, key);
      const accountCap = (await this.caps(userId)).accountCSatsPerDay;
      const budgetLeft = () => Math.min(this.d.caps.sessionCSatsPerDay - spentBefore.session, accountCap - spentBefore.account) - spent;
      if (budgetLeft() <= 0) throw new StopTurn("Today's cloud budget is spent. It resets at 00:00 UTC.");
      const opened2 = await this.d.inference.open({ userId, compute: "auto", signal: ac.signal, maxCSats: () => Math.max(0, budgetLeft()) });
      if ("error" in opened2) throw new StopTurn(opened2.error);
      // End-to-end encrypted: the history the device opened and sent; otherwise the account's copy (never an envelope).
      const history = sealed ? sealed.history : modelHistory((await this.d.conversations.latest(userId, key, HISTORY_MESSAGES)).filter((x) => !x.e2e));
      const ws = workspace;
      // The session has a repository the workspace doesn't (not cloned): said first, with the fix.
      const withoutRepo = !ws.repo && (!!lease.repo || lease.agentId !== CLOUD_SESSIONS_AGENT_ID);
      let lastBeat = 0;
      const check = async (activity?: string) => {
        if (ac.signal.aborted) throw new StopTurn(stopped || "Stopped.");
        const nowMs = this.now();
        if (nowMs - lastBeat < 5_000 && !activity) return;
        lastBeat = nowMs;
        const cur = await this.lease(userId, key);
        if (!cur || cur.epoch !== epoch) {
          stopped = "The session went back to its Mac.";
          ac.abort();
          throw new StopTurn(stopped);
        }
        if (cur.cancel) {
          stopped = "Stopped.";
          ac.abort();
          throw new StopTurn(stopped);
        }
        if (budgetLeft() <= 0) {
          stopped = "Today's cloud budget is spent.";
          ac.abort();
          throw new StopTurn(stopped);
        }
        // A charge for the workspace's time found the wallet empty (any portal machine's sweep).
        if (await mgr.billing?.walletSpent(userId)) {
          stopped = WALLET_SPENT_TEXT;
          ac.abort();
          throw new StopTurn(stopped);
        }
        // (An encrypted session's activity names its files and commands: not kept in the account row.)
        await this.patchLease(userId, key, epoch, { untilMs: nowMs + LEASE_TTL_MS, turn: { id: turnId, startedAtMs: startMs, untilMs: nowMs + LEASE_TTL_MS, ...(activity && !tk ? { activity } : {}) } });
      };
      const approve = async (call: { callId: string; tool: string; detail: string }) => {
        // An encrypted session's command stays on this machine (the snapshot adds it back here).
        if (tk) {
          this.e2eApprovalDetail.set(call.callId, call.detail);
          asked.add(call.callId);
        }
        await this.patchLease(userId, key, epoch, { approval: { ...call, ...(tk ? { detail: "" } : {}), askedAtMs: this.now() } });
        const until = this.now() + APPROVAL_WAIT_MS;
        while (this.now() < until) {
          await new Promise((r) => setTimeout(r, 2_000));
          await check();
          const cur = await this.lease(userId, key);
          const a = cur?.approval;
          if (a && a.callId === call.callId && a.answer !== undefined) {
            await this.patchLease(userId, key, epoch, { approval: null });
            return a.answer;
          }
        }
        await this.patchLease(userId, key, epoch, { approval: null });
        return false;
      };
      const backend = opened2.backend;
      outcome = await runCloudTurn({
        cacheKey: promptCacheKey("cloud-session", `${userId}:${key}`),
        // The portal names the session from its own chats when the Activity is read (wallet-activity.ts).
        origin: cleanSpendOrigin({ kind: "cloud-code", id: key }),
        history,
        mode: cloudMode(lease.mode),
        fullAccess: lease.mode === "full",
        machineName: lease.machineName,
        repo: ws.repo,
        ...(withoutRepo && lease.repo ? { repoMissing: lease.repo } : {}),
        branch: lease.workBranch,
        workspace: { call: (route, body) => mgr.call(ws, route, body) },
        backend: async function* (req, signal) {
          for await (const p of backend(req, signal)) {
            if ("done" in p) spent += p.cSatsSpent ?? 0;
            yield p;
          }
        },
        approve,
        check,
        signal: ac.signal,
        shell: !!this.d.shell,
        fixRerun: this.d.fixRerun !== false,
        cloudNative: lease.agentId === CLOUD_SESSIONS_AGENT_ID,
      });
      // Commit and push what the turn changed (the push helper takes only edgecoder/cloud/*).
      let commits = 0;
      if (outcome.changed && !ac.signal.aborted) {
        // (Not an encrypted session's words: the commit goes to GitHub.)
        const firstLine = (!tk && history.filter((h) => h.role === "user").pop()?.content.split("\n")[0].slice(0, 72)) || "Changes from EdgeCoder in the cloud";
        const c = await mgr.call<{ committed: boolean }>(ws, "/v1/git/commit", { message: `${firstLine}\n\nMade in the cloud while its computer was away.` }).catch((err) => ({ committed: false, error: (err as Error).message }));
        // The repository may have been chosen during the turn (attachRepo); the workspace has an origin only if it was cloned or attached.
        const repoNow = (await mgr.store.get(ws.id).catch(() => null))?.repo ?? ws.repo;
        const pushToken = repoNow ? token ?? (await this.d.githubToken(userId).catch(() => null)) : null;
        if (c.committed && !pushToken) {
          commits = 1;
          outcome.text += `\n\n_${repoNow ? "Committed in the cloud; connect GitHub to push it." : withoutRepo ? "Committed in the cloud. It's pushed once the repo is in the cloud." : NO_REPO_PUSH_TEXT}_`;
        } else if (c.committed) {
          const pushed = await mgr.call<{ commits: number }>(ws, "/v1/git/push", { token: pushToken }).catch((err) => ({ commits: -1, error: (err as Error).message }));
          if (pushed.commits >= 0) commits = 1;
          else outcome.text += `\n\n_The changes are committed in the cloud but couldn't be pushed: ${(pushed as { error?: string }).error ?? "push failed"}._`;
        } else if ((c as { error?: string }).error) outcome.text += `\n\n_The changes couldn't be committed: ${(c as { error?: string }).error}._`;
      }
      const body = outcome.text || (outcome.failed ? `I couldn't finish this turn in the cloud: ${outcome.failed}` : stopped ? `_${stopped}_` : "");
      const reply = body && withoutRepo ? `${noRepoText(this.d.portalUrl ?? siteOrigin(), !!lease.repo)}\n\n${body}` : body;
      if (reply) await this.say(userId, key, "assistant", reply, { turnId, steps: outcome.steps, usage: { cSats: Number(spent.toFixed(3)) } }, tk);
      await mgr.addModelCost(ws.id, spent);
      const cur = await this.lease(userId, key);
      await finish({ turns: (cur?.turns ?? lease.turns) + 1, commits: (cur?.commits ?? lease.commits) + commits });
    } catch (err) {
      const why = err instanceof StopTurn ? err.message : "The turn failed.";
      if (!(err instanceof StopTurn)) this.d.log?.warn({ err: (err as Error).message.slice(0, 200) }, "cloud_code_turn_failed");
      if (!outcome) await this.say(userId, key, "assistant", `I couldn't continue in the cloud: ${why}`, { turnId, failed: true }, tk).catch(() => undefined);
      if (workspace && spent > 0) await mgr.addModelCost(workspace.id, spent).catch(() => undefined);
      await finish({}).catch(() => undefined);
    } finally {
      for (const callId of asked) this.e2eApprovalDetail.delete(callId);
    }
  }

  /**
   * An end-to-end encrypted turn waits, but its key isn't on this machine: another machine took the
   * message and will run it, unless it's been waiting too long (that machine restarted and the key
   * went with it). Then it's dropped with a note to send it again (no words of it are stored here).
   */
  private async e2eTurnLost(userId: string, key: string, nowMs: number): Promise<void> {
    const lease = await this.lease(userId, key);
    if (!lease || lease.pendingAtMs === null || (lease.turn && lease.turn.untilMs > nowMs) || nowMs - lease.pendingAtMs < E2E_TURN_LOST_MS) return;
    const saved = await this.mutate(userId, (st) => {
      const cur = st.code?.[key];
      if (!cur || cur.epoch !== lease.epoch || cur.pendingAtMs !== lease.pendingAtMs) return null;
      return { ...st, code: { ...st.code, [key]: { ...cur, pendingAtMs: null } } };
    });
    if (!saved) return;
    this.d.log?.warn({ userId }, "cloud_code_e2e_turn_lost");
    await this.say(userId, key, "system", "Your last message didn't run (the server restarted). Send it again.", { cloudNotice: "e2e_lost" }).catch(() => undefined);
  }

  /** The Mac is back: hand-back message (with the branch), workspace destroyed, lease deleted. */
  private async handBack(userId: string, key: string, lease: CodeLease, m: CodeMachineLike | null): Promise<{ turns: number; commits: number; branch: string } | null> {
    const released = await this.mutate(userId, (st) => {
      const cur = st.code?.[key];
      if (!cur || cur.epoch !== lease.epoch || (cur.turn && cur.turn.untilMs > this.now())) return null;
      const code = { ...st.code };
      delete code[key];
      return { ...st, code };
    });
    if (!released) return null;
    await this.d.manager?.destroyForSession(userId, key).catch((err) => this.d.log?.warn({ err: (err as Error).message }, "cloud_workspace_destroy_failed"));
    const summary = { turns: lease.turns, commits: lease.commits, branch: lease.workBranch };
    if (lease.turns > 0) {
      await this.say(userId, key, "system", handbackText(summary), {
        cloudNotice: "handback",
        cloudHandback: { epoch: lease.epoch, turns: lease.turns, commits: lease.commits, branch: lease.workBranch, repo: lease.repo, ...(m ? { machine: m.name } : {}) },
      }).catch(() => undefined);
    }
    this.d.log?.info({ userId, sessionId: lease.sessionId, epoch: lease.epoch, turns: lease.turns, commits: lease.commits }, "cloud_code_handback");
    return summary;
  }

  /**
   * The desktop asks before it runs a turn after being away: ok (with the hand-back when the cloud
   * had the session), or 409 while a cloud turn is still stopping.
   */
  async leaseAsk(userId: string, conversationId: string): Promise<Answer> {
    if (!this.d.failover.enabled) return { status: 200, body: { ok: true } };
    const { state } = await this.load(userId);
    if (state.codeQueue?.[conversationId]) {
      await this.mutate(userId, (st) => {
        if (!st.codeQueue?.[conversationId]) return null;
        const codeQueue = { ...st.codeQueue };
        delete codeQueue[conversationId];
        return { ...st, codeQueue };
      });
    }
    const lease = state.code?.[conversationId];
    if (!lease) return { status: 200, body: { ok: true } };
    if (lease.turn && lease.turn.untilMs > this.now()) {
      await this.patchLease(userId, conversationId, lease.epoch, { cancel: true });
      return { status: 409, body: { error: "cloud_running", message: "A turn is finishing in the cloud. Try again in a moment.", retryAfterMs: 5_000 } };
    }
    const handback = await this.handBack(userId, conversationId, lease, null);
    if (!handback) return { status: 409, body: { error: "cloud_running", message: "A turn is finishing in the cloud. Try again in a moment.", retryAfterMs: 5_000 } };
    return { status: 200, body: { ok: true, handback: handback.turns > 0 ? { ...handback, repo: lease.repo, text: handbackText(handback) } : null } };
  }

  // ---- The sweep ----

  /** Settings changed while a Mac was away: applied there now that it's back (before any message kept for it). */
  private async applySettings(userId: string, state: FailoverAccountState, byAgent: Map<string, CodeMachineLike>): Promise<void> {
    if (!this.io) return;
    for (const [key, q] of Object.entries(state.codeSettings ?? {})) {
      const m = byAgent.get(q.agentId);
      const s = m?.sessions.find((x) => x.sessionId === q.sessionId);
      if (m && s && !m.online) continue;
      if (m && s && this.io.send) {
        const r = await this.io.send(userId, m.agentId, "settings", { sessionId: s.sessionId, ...q.settings }).catch(() => ({ status: 502, body: {} }));
        if (r.status === 409 && (r.body as { error?: string })?.error === "agent_not_connected") continue;
        if (r.status !== 200 && r.status !== 202) this.d.log?.warn({ userId, sessionId: s.sessionId, status: r.status }, "code_settings_send_failed");
      }
      await this.mutate(userId, (st) => {
        if (!st.codeSettings?.[key] || st.codeSettings[key].atMs !== q.atMs) return null;
        const codeSettings = { ...st.codeSettings };
        delete codeSettings[key];
        return { ...st, codeSettings };
      });
    }
  }

  async sweepAccount(userId: string): Promise<void> {
    if (!this.io) return;
    const { state, version } = await this.load(userId);
    if (version === null || (!state.code && !state.codeQueue && !state.codeSettings)) return;
    const machines = [...(await this.io.machinesFor(userId)), this.cloudMachine(state)];
    const byAgent = new Map(machines.map((m) => [m.agentId, m]));
    const nowMs = this.now();
    await this.applySettings(userId, state, byAgent);
    if (!this.enabled) return;
    for (const [key, lease] of Object.entries(state.code ?? {})) {
      const m = byAgent.get(lease.agentId) ?? null;
      const s = m?.sessions.find((x) => sessionKeyOf(x) === key);
      if (!m || !s || this.turnFor(m, nowMs).where === "desktop") {
        // Back (or gone): stop a running turn, then hand back.
        if (lease.turn && lease.turn.untilMs > nowMs) await this.patchLease(userId, key, lease.epoch, { cancel: true });
        else await this.handBack(userId, key, lease, m);
        continue;
      }
      const renewed = await this.patchLease(userId, key, lease.epoch, { untilMs: nowMs + LEASE_TTL_MS });
      const cur = renewed?.code?.[key];
      if (cur && cur.pendingAtMs !== null && !(cur.turn && cur.turn.untilMs > nowMs) && !cur.cancel) this.startTurn(userId, key, m);
      if (cur?.cancel && !(cur.turn && cur.turn.untilMs > nowMs)) await this.patchLease(userId, key, lease.epoch, { cancel: false });
    }
    for (const [key, q] of Object.entries(state.codeQueue ?? {})) {
      const m = byAgent.get(q.agentId);
      const s = m?.sessions.find((x) => x.sessionId === q.sessionId);
      if (!m || !s || this.turnFor(m, nowMs).where === "desktop") {
        // Messages the cloud couldn't run go to the Mac now that it's back (one turn); tried again next sweep if it went away again.
        if (m && s && q.forMac?.length && this.io.send) {
          // A session in Full access runs a message without asking: only those sent with a step-up go
          // (A3); the others are named in a note, to be sent again. Older rows have no flags: none was.
          const flags = q.forMac.map((_, i) => q.forMacStepUp?.[i] === true);
          const full = s.mode === "full";
          const texts = full ? q.forMac.filter((_, i) => flags[i]) : q.forMac;
          const dropped = q.forMac.length - texts.length;
          if (texts.length) {
            const r = await this.io.send(userId, m.agentId, "message", { sessionId: s.sessionId, text: texts.join("\n\n").slice(0, 32_000) }, { stepUp: full || flags.every(Boolean) }).catch(() => ({ status: 502, body: {} }));
            if (r.status === 409 && (r.body as { error?: string })?.error === "agent_not_connected") continue;
            if (r.status !== 200 && r.status !== 202) this.d.log?.warn({ userId, sessionId: s.sessionId, status: r.status }, "code_for_mac_send_failed");
          }
          if (dropped) {
            const content = `${dropped} message${dropped === 1 ? "" : "s"} sent while this Mac was away wasn't run: the session is in Full access now. Send ${dropped === 1 ? "it" : "them"} again to run ${dropped === 1 ? "it" : "them"}.`;
            await this.d.conversations.append(userId, key, [{ messageId: `cloud-${randomUUID()}`, role: "system", content, createdAtMs: nowMs, extra: { cloudNotice: "for_mac_not_run" } }]).catch(() => undefined);
          }
        }
        // The Mac came back within the grace period (the message is in the conversation) or the session is gone.
        await this.mutate(userId, (st) => {
          if (!st.codeQueue?.[key]) return null;
          const codeQueue = { ...st.codeQueue };
          delete codeQueue[key];
          return { ...st, codeQueue };
        });
        continue;
      }
      if (this.turnFor(m, nowMs).where === "cloud") {
        await this.takeOver(userId, m, s).catch((err) => this.d.log?.warn({ err: (err as Error).message }, "cloud_code_takeover_failed"));
      }
    }
  }

  async sweep(limit = 500): Promise<void> {
    // Off, it still applies settings changed while a Mac was away (they don't need the cloud).
    if (!this.io || this.sweeping) return;
    this.sweeping = true;
    try {
      for (const r of await this.d.rows.listKeyedRows(FAILOVER_KEY_PREFIX, limit)) {
        const userId = r.key.slice(FAILOVER_KEY_PREFIX.length);
        const st = parseAccountState(r.state);
        if (!userId || (!st.codeSettings && (!this.enabled || (!st.code && !st.codeQueue)))) continue;
        await this.sweepAccount(userId).catch((err) => this.d.log?.warn({ err: (err as Error).message }, "cloud_code_sweep_failed"));
      }
      if (this.enabled) await this.d.manager?.sweep((ws) => [...this.running.keys()].includes(ws.sessionKey));
    } finally {
      this.sweeping = false;
    }
  }

  start(intervalMs = 30_000): () => void {
    const t = setInterval(() => void this.sweep().catch(() => undefined), intervalMs);
    t.unref?.();
    return () => clearInterval(t);
  }

  // ---- Sessions started in the cloud (no Mac) ----

  /** The account's cloud sessions as a "machine" the failover runs like any other (always away: no grace). */
  cloudMachine(state: FailoverAccountState): CodeMachineLike {
    const sessions = Object.entries(state.cloudSessions ?? {}).sort(([, a], [, b]) => b.updatedAtMs - a.updatedAtMs);
    const projects = new Map<string, CodeMachineLike["projects"][number] & { name: string; parent: string }>();
    for (const [, c] of sessions) {
      const id = cloudProjectId(c);
      if (!projects.has(id)) {
        projects.set(id, c.repo
          ? { projectId: id, branch: c.branch ?? undefined, remote: c.repo, name: c.repo.split("/")[1], parent: c.repo.split("/")[0] }
          : { projectId: id, name: NO_REPO_NAME, parent: "" });
      }
    }
    return {
      agentId: CLOUD_SESSIONS_AGENT_ID,
      name: "the cloud",
      online: false,
      controls: "on",
      updatedAtMs: 0,
      projects: [...projects.values()],
      sessions: sessions.map(([id, c]) => ({
        sessionId: id, projectId: cloudProjectId(c), title: c.title || (c.e2e && c.repo ? c.repo.split("/")[1] : "New session"), status: state.code?.[id]?.turn && state.code[id].turn!.untilMs > this.now() ? "running" : "idle",
        updatedAtMs: c.updatedAtMs, pendingApprovals: state.code?.[id]?.approval && state.code[id].approval!.answer === undefined ? 1 : 0, startedFrom: "phone", mode: c.mode, chatId: id,
      })),
    };
  }

  /** The cloud sessions for the Code page (routes/code.ts), or null when they're off. */
  async cloudView(userId: string): Promise<{ machine: CodeMachineLike & { projects: Array<{ projectId: string; name: string; parent: string; branch?: string; remote?: string }> }; runners: Map<string, RunnerStatus> } | null> {
    if (!this.enabled) return null;
    const { state } = await this.load(userId);
    const machine = this.cloudMachine(state) as CodeMachineLike & { projects: Array<{ projectId: string; name: string; parent: string; branch?: string; remote?: string }> };
    return { machine, runners: await this.statuses(userId, [machine]) };
  }

  /**
   * A new Code session that belongs to no Mac: a GitHub repository (and branch), run in a cloud
   * workspace from its first message. Verified, funded accounts; the workspace caps and budgets
   * apply when it runs.
   */
  async createCloudSession(userId: string, input: { repo?: string | null; branch?: string | null; title?: string; mode?: string; text?: string; via?: string }): Promise<Answer> {
    if (!this.enabled) return { status: 404, body: { error: "cloud_sessions_off", message: "Code in the cloud isn't on for this server." } };
    // No repository: the session starts on an empty git repository; pushes wait for attachRepo.
    const repoless = !input.repo?.trim();
    const repo = repoless ? "" : projectRepo(input.repo);
    if (repo === null) return { status: 400, body: { error: "bad_repo", message: "Use a GitHub repository as owner/repo." } };
    if (repoless && input.branch?.trim()) return { status: 400, body: { error: "bad_branch", message: "A branch needs a repository." } };
    const branch = input.branch?.trim() || null;
    if (branch && !/^(?!-)(?!.*\.\.)[A-Za-z0-9._\/-]{1,255}$/.test(branch)) return { status: 400, body: { error: "bad_branch", message: "That isn't a branch name." } };
    const [acct, e2e, walletSpent] = await Promise.all([this.eligible(userId), this.d.conversations.accountE2E(userId).catch(() => true), this.walletSpent(userId)]);
    // End-to-end encrypted account (CODE_E2E_ANYWHERE): the session starts sealed. Its first message
    // comes as any other, sealed by a device or as a web turn, once the session id (in every AAD) exists.
    const sealed = e2e && !!this.d.e2eAnywhere;
    if (sealed && input.text?.trim()) return { status: 409, body: { error: "e2e_first_message", message: E2E_FIRST_MESSAGE_TEXT } };
    const { state } = await this.load(userId);
    // With CODE_E2E_ANYWHERE off (it's on unless set "off"), an encrypted account can't start one: its turns would be in the clear.
    if (e2e && !sealed) return { status: 409, body: { error: "e2e", message: "Can't start it in the cloud: this chat is end-to-end encrypted." } };
    // A repository with no GitHub connection is fine: a public one is cloned, else the turn runs without it.
    const block = codeBlock({
      failoverEnabled: true, workspacesEnabled: true, synced: true, verified: acct.verified, funded: acct.funded, walletSpent, sessionSpentToday: 0,
      accountSpentToday: (await this.d.manager!.spentToday(userId, "")).account, accountActive: 0, totalActive: 0, hasWorkspace: true, config: this.d.caps,
    });
    if (block) return { status: 409, body: { error: block, message: `Can't start it in the cloud: ${CODE_BLOCK_TEXT[block]}.` } };
    if (Object.keys(state.cloudSessions ?? {}).length >= MAX_CLOUD_SESSIONS) return { status: 409, body: { error: "too_many", message: `You have ${MAX_CLOUD_SESSIONS} cloud sessions; delete one first.` } };
    const id = randomUUID();
    const nowMs = this.now();
    const mode = ["ask", "auto-edits", "plan", "auto", "full"].includes(String(input.mode)) ? String(input.mode) : "ask";
    // Sealed: no title in the clear (a device sets a sealed one); the conversation gets the generic name.
    const title = sealed ? "" : (input.title ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    await this.d.conversations.create(userId, id, title || (repo ? `${repo}${branch ? ` (${branch})` : ""}` : "New session"));
    this.convCache.delete(id);
    const session: CloudSession = { repo, branch, title, mode, createdAtMs: nowMs, updatedAtMs: nowMs, ...(sealed ? { e2e: true as const } : {}) };
    const saved = await this.mutate(userId, (st) => ({ ...st, cloudSessions: { ...st.cloudSessions, [id]: session } }));
    if (!saved) return { status: 409, body: { error: "busy", message: "Try again." } };
    this.d.log?.info({ userId, sessionId: id, e2e: sealed }, "cloud_code_session_created");
    if (input.text?.trim()) await this.message(userId, this.cloudMachine(saved), this.cloudMachine(saved).sessions.find((s) => s.sessionId === id)!, input.text, input.via ?? "web");
    // e2e: started sealed; a plaintext title it was given isn't kept (a device names it, sealed).
    return { status: 201, body: { sessionId: id, agentId: CLOUD_SESSIONS_AGENT_ID, ...(sealed ? { e2e: true, ...(input.title?.trim() ? { titleKept: false } : {}) } : {}) } };
  }

  /** A sealed title for an end-to-end encrypted cloud session (made by a device with the key; CODE_E2E_ANYWHERE). */
  async setCloudE2ETitle(userId: string, sessionId: string, e2eTitle: Record<string, unknown>): Promise<Answer> {
    const { state } = await this.load(userId);
    if (!this.d.e2eAnywhere || !state.cloudSessions?.[sessionId]?.e2e) return { status: 409, body: { error: "e2e_off", message: "This session isn't end-to-end encrypted." } };
    if (!this.d.conversations.setE2ETitle) return { status: 409, body: { error: "e2e_off", message: AWAY_MESSAGE_E2E } };
    await this.d.conversations.setE2ETitle(userId, sessionId, e2eTitle);
    this.convCache.delete(sessionId);
    return { status: 202, body: { commandId: `${CLOUD_CMD_PREFIX}done-${sessionId}` } };
  }

  /**
   * Choose the repository for a cloud session that started with none: it's recorded on the session
   * (and its lease), and a live workspace gets it as origin and pushes what's committed so far to
   * the session's edgecoder/cloud/* branch. A session's repository is set once. `canPush` is the
   * caller's check that the account's GitHub connection can push to it.
   */
  async attachRepo(userId: string, sessionId: string, input: { repo: string }): Promise<Answer> {
    if (!this.enabled) return { status: 404, body: { error: "cloud_sessions_off", message: "Code in the cloud isn't on for this server." } };
    const repo = projectRepo(input.repo);
    if (!repo) return { status: 400, body: { error: "bad_repo", message: "Use a GitHub repository as owner/repo." } };
    const { state } = await this.load(userId);
    const cs = state.cloudSessions?.[sessionId];
    if (!cs) return { status: 404, body: { error: "unknown_session", message: "That session isn't one of your cloud sessions." } };
    if (cs.repo) return cs.repo === repo ? { status: 200, body: { repo, workBranch: workBranchFor(sessionId), pushed: false } } : { status: 409, body: { error: "has_repo", message: `This session already pushes to ${cs.repo}.` } };
    const token = await this.d.githubToken(userId).catch(() => null);
    if (!token) return { status: 409, body: { error: "no_token", message: "Connect GitHub to choose a repo to push." } };
    const saved = await this.mutate(userId, (st) => {
      const cur = st.cloudSessions?.[sessionId];
      if (!cur || cur.repo) return null;
      const lease = st.code?.[sessionId];
      return {
        ...st,
        cloudSessions: { ...st.cloudSessions, [sessionId]: { ...cur, repo, updatedAtMs: this.now() } },
        ...(lease ? { code: { ...st.code, [sessionId]: { ...lease, repo } } } : {}),
      };
    });
    if (!saved) return { status: 409, body: { error: "busy", message: "Try again." } };
    const workBranch = workBranchFor(sessionId);
    let pushed = false;
    let note = "";
    const ws = await this.d.manager?.store.liveForSession(userId, sessionId).catch(() => null);
    if (ws && this.d.manager) {
      try {
        await this.d.manager.store.update(ws.id, { repo });
        await this.d.manager.call(ws, "/v1/git/remote", { repo });
        const st = await this.d.manager.call<{ commits: number }>(ws, "/v1/git/status", {});
        if (st.commits > 0) {
          await this.d.manager.call(ws, "/v1/git/push", { token });
          pushed = true;
        }
      } catch (err) {
        note = (err as Error).message.slice(0, 200);
      }
    }
    await this.say(userId, sessionId, "system", `This session now pushes to ${repo}, on ${workBranch}.${pushed ? " Pushed what's committed so far." : ""}${note ? ` The push will be tried after the next turn (${note}).` : ""}`, { cloudNotice: "repo", workBranch, repo }).catch(() => undefined);
    this.d.log?.info({ userId, sessionId, pushed }, "cloud_code_repo_attached");
    return { status: 200, body: { repo, workBranch, pushed } };
  }

  /** Today's day start (for callers showing the caps). */
  today(): number {
    return utcDay(this.now());
  }
}

/** The conversation as the model sees it: user and assistant turns within a budget; notices left out. */
export function modelHistory(items: Array<{ role: string; content: string; extra?: Record<string, unknown> | null }>): Array<{ role: "user" | "assistant"; content: string }> {
  const out: Array<{ role: "user" | "assistant"; content: string }> = [];
  let used = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const m = items[i];
    if (m.role !== "user" && m.role !== "assistant") continue;
    used += m.content.length;
    if (out.length > 0 && used > HISTORY_CHARS) break;
    out.unshift({ role: m.role, content: m.content });
  }
  while (out.length && out[0].role === "assistant") out.shift();
  return out;
}
