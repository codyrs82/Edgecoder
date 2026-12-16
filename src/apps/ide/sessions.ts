// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Coding sessions as a shared object, owned by this machine's IDE provider: the conversation, the
 * project folder and branch, the model and where it runs, the tool calls waiting for approval and
 * each turn's checkpoint. Clients (the `edgecoder code` terminal, the desktop app's Code view) read
 * a snapshot, follow the session's events and act on it through the provider; the agent turn runs
 * here, so it does not depend on any one client staying connected.
 *
 * Co-editing: every attached client may send, answer approvals and change settings at any time.
 * A message sent while a turn runs waits in the session's queue (labelled with its client) and the
 * next turn starts with the queued messages; stopping the turn lets them run now. The first answer
 * to an approval wins and every client sees who gave it. Sessions persist as one JSON file each in
 * EDGECODER_SESSIONS_DIR (default ~/.edgecoder/sessions, files 0600); what a running turn is doing
 * and its approvals live in memory and end with the provider.
 */

import { randomUUID } from "node:crypto";
import { retractEvents, retractText } from "../../common/stream-retract.js";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ALWAYS_ASK_TOOLS, makeToolRunner, runAgentLoop, type ApprovalAnswer, type ApprovalAsk, type ChatFn, type ToolRunnerDeps, type ToolSchema } from "./agent-loop.js";
import { toolchainFailureHint } from "./toolchain.js";
import { fixRerunEnabled, fixSmallModelEnabled, projectFailureDigest } from "./failure-feedback.js";
import { compactHistory, compactPaidTokens, estimateTokens, isPaidLead, type HistoryCompaction } from "./context-budget.js";
import type { CheckpointStore } from "./checkpoints.js";
import { describeImageNotes, imageNotesIn } from "./attachments.js";
import type { ImageDescriber } from "./describe-images.js";
import { defaultMode, defaultPermissionsFile, editsApply, EXECUTION_MODES, PermissionStore, riskOf, type PermissionMode } from "./permissions.js";
import { classifyCommand, decideToolCall, suggestToolRules, type Decision } from "./permission-policy.js";
import { isWithin } from "./tool-executor.js";
import { allowanceOffer, SessionAllowances, withAllowances } from "./session-allowances.js";
import { redactApiKeys } from "../../common/redaction.js";
import { TaskBoard, tasksEvent, type BackgroundTask, type TaskLogLine } from "../../common/background-tasks.js";
import { stopShell } from "./running-shells.js";
import { parseFrontierModelId } from "../../inference-api/frontier-models.js";
import { normalizeComputeClass } from "../../economy/compute-classes.js";
import type { IdeStreamEvent, ToolName } from "./tool-types.js";
import { handoffNote, type BriefingChat } from "./workstream-briefing.js";
import { interactiveCapacityFallback } from "../../common/capacity-fallback.js";
import { checkoutEvent, enterTurn, turnMayHaveChanged, type TurnCheckout } from "./checkout-freshness.js";
import { COST_ASK_TIMEOUT_MS, COST_CHECK_TOOL, ReplyCostMeter, makeCostCheck, replyAskCSats, replyAskUsd, type CostChoice } from "./cost-guard.js";

/**
 * "remote": the user's phone or web page driving this Mac (code-remote.ts). Its turns ask before any
 * command that isn't read-only, are refused outside the project, and its approvals never add
 * "always" rules; the owner's own turns in Auto or Full access (which the owner may set from there,
 * Full access with a confirm) run like the Mac's, and the owner may answer "Allow for this session".
 */
export type ClientKind = "terminal" | "desktop" | "api" | "remote";

export interface ClientRef {
  clientId: string;
  kind: ClientKind;
  /** Shown to the other clients ("Terminal on cody-mbp"). */
  label?: string;
  /**
   * The EdgeCoder account behind this client, when the provider authenticated one (remote attach).
   * Unset for this computer's own clients, which act for the account signed in here.
   */
  accountId?: string;
}

export interface ComputeSetting {
  target: "local" | "mine" | "network" | "reserved" | "auto" | "frontier";
  computeClass?: string;
  reservationId?: string;
  /** target "frontier": the provider of the user's own key (docs/frontier-keys.md). */
  provider?: string;
}

export interface TranscriptEntry {
  id: string;
  role: "user" | "assistant" | "note";
  content: string;
  at: number;
  /** Which kind of client sent a user message. */
  by?: ClientKind;
  /** Assistant: the turn's agent events (long tool output shortened), for rendering tool calls. */
  events?: IdeStreamEvent[];
  turnId?: string;
  changedFiles?: string[];
  usage?: TurnUsage;
  /** The turn's file changes were undone. */
  undone?: boolean;
  /** A note recorded by a tentacle (tentacles.ts): what ran where, its outcome and patch. */
  tentacle?: Record<string, unknown>;
  /** Assistant: a reply written in plan mode (the plan the user approves or revises). */
  plan?: boolean;
  /**
   * Note: older messages were summarized (context-budget.ts compactHistory). From then on the
   * model gets `note` in place of every message up to and including `throughId`.
   */
  compaction?: SessionCompaction;
}

export interface SessionCompaction {
  throughId: string;
  note: string;
  before: number;
  after: number;
  savedTokens: number;
  summarized: boolean;
  manual: boolean;
}

/**
 * What the model gets from a transcript: its user and assistant messages, with the newest
 * compaction's summary in place of the messages it covers. `ids` lines up with `messages` (the
 * summary carries the id of the last message it covers).
 */
export function sessionHistory(transcript: TranscriptEntry[]): { messages: Array<{ role: string; content: string }>; ids: string[] } {
  let from = 0;
  const messages: Array<{ role: string; content: string }> = [];
  const ids: string[] = [];
  for (let i = transcript.length - 1; i >= 0; i--) {
    const c = transcript[i].compaction;
    if (!c) continue;
    const at = transcript.findIndex((t) => t.id === c.throughId);
    if (at < 0) continue;
    messages.push({ role: "user", content: c.note });
    ids.push(c.throughId);
    from = at + 1;
    break;
  }
  for (const t of transcript.slice(from)) {
    if (t.role !== "user" && t.role !== "assistant") continue;
    messages.push({ role: t.role, content: t.content });
    ids.push(t.id);
  }
  return { messages, ids };
}

/** A paid lead's history this big is summarized before the turn (leaves room for the prompt, tools and the turn's own work). */
export const PRE_TURN_SHARE = 0.75;

/** What a turn's model calls cost, where the last ran, and each call (model, machine, timings). */
export interface TurnUsage {
  cSats: number;
  where?: string;
  calls?: Array<{ cSats: number; where?: string; model?: string; served?: Extract<IdeStreamEvent, { type: "usage" }>["served"]; usd?: number }>;
  /** Estimated USD of the turn's frontier calls (the user's own key; billed by the provider). */
  usd?: number;
}

export interface SessionData {
  id: string;
  title: string;
  projectRoot: string;
  branch: string | null;
  /** The model name (no placement prefix); "auto" when compute is auto. */
  model: string;
  compute: ComputeSetting;
  /** How much the session asks before it acts (permissions.ts). */
  mode: PermissionMode;
  /** Older clients' view of mode: "edits" for auto-edits and auto. */
  autoApprove: "none" | "edits";
  /**
   * "Always allow" answers given in this session: rules (`npm test:*`, permission-policy.ts) and,
   * from older sessions, command names (`npm`). The project keeps them too (PermissionStore).
   */
  alwaysShell: string[];
  origin: ClientKind;
  /** Shown live in the desktop app (remote control). */
  published: boolean;
  createdAt: number;
  updatedAt: number;
  /** cSats spent by this session's model calls. */
  cSats: number;
  transcript: TranscriptEntry[];
  /**
   * The lead is `model` + `compute` (it runs the main agent loop). The worker (tentacle/default)
   * model runs helpers (summaries, compaction) and what a `delegate` tool spawns; default "auto".
   */
  workerModel?: string;
  /** The account signed in on this computer when the session was created; frontier leads serve only it. */
  ownerAccount?: string;
  /** Estimated USD of this session's frontier calls (the user's own key; billed by the provider). */
  frontierUsd?: number;
  /**
   * The desktop app's Code view chat this session mirrors (desktop-chats.ts): the app keeps the chat
   * and runs its turns over /v1/ide/chat; this copy lets the owner's phone read and continue it.
   */
  chatId?: string;
  /**
   * Where the session left off: its last reply's final paragraph, cut to ~200 characters
   * (workstream-briefing.ts handoffNote). Other chats in the project see it in their briefing.
   */
  handoff?: { note: string; at: number };
}

/** A message of a desktop Code view chat, as the app syncs it (syncDesktopChat). */
export interface DesktopChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  at: number;
  turnId?: string;
  changedFiles?: string[];
  plan?: boolean;
}

/** A desktop Code view turn (POST /v1/ide/chat) shown as the session's running turn (beginDesktopTurn). */
export interface DesktopTurn {
  /** One of the turn's agent events (kept and sent to the session's clients like a turn's own). */
  event(e: IdeStreamEvent): void;
  /** A call waits for approval: the phone may answer it too. Resolves with the first answer. */
  ask(callId: string, tool: ToolName, args: Record<string, unknown>, ask?: ApprovalAsk): Promise<ApprovalAnswer>;
  /** The app answered `callId` itself: it leaves the session's pending list. */
  answered(callId: string, approved: boolean): void;
  /** The turn ended: its reply joins the transcript and queued messages start the next turn. */
  end(): void;
}

export interface SessionEvent {
  seq: number;
  at: number;
  type: string;
  [key: string]: unknown;
}

export interface PendingApproval {
  id: string;
  tool: ToolName;
  args: Record<string, unknown>;
  /** What "Allow for this session" would cover for it (session-allowances.ts); unset when it can't be offered. */
  allowSession?: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  projectRoot: string;
  branch: string | null;
  model: string;
  compute: ComputeSetting;
  workerModel: string;
  frontierUsd: number;
  origin: ClientKind;
  published: boolean;
  createdAt: number;
  updatedAt: number;
  messages: number;
  running: boolean;
  /** Published and a client is attached or a turn is running. */
  live: boolean;
  /** A desktop Code view chat's mirror (its chat id). */
  chatId?: string;
  /** The running turn is the app's own /v1/ide/chat turn (already counted as Code activity). */
  external?: boolean;
  controller: ClientRef | null;
  clients: ClientRef[];
  pending: number;
}

/** A message sent while a turn ran: it starts the next turn. */
export interface QueuedMessage {
  id: string;
  text: string;
  by: ClientKind;
  label?: string;
  at: number;
  /** The client that sent it, and that client's authenticated account (remote attach); unset = this computer's own. */
  clientId?: string;
  accountId?: string;
  /**
   * This message's turn only runs on this model id (the failure card's "Try with <fallback>",
   * capacity-fallback.ts); the session's own model stays as it is.
   */
  model?: string;
}

export interface SessionSnapshot {
  session: SessionData;
  /** The last event so far; follow from here. */
  seq: number;
  /** Always null: sessions are co-edited (kept for older clients). */
  controller: ClientRef | null;
  clients: ClientRef[];
  running: { turnId: string; text: string; events: IdeStreamEvent[] } | null;
  pending: PendingApproval[];
  queue: QueuedMessage[];
  /** What "Allow for this session" answers let run without asking ("npm test commands"). */
  allowances: string[];
  /** Background tasks (src/common/background-tasks.ts); each change is also a `tasks` event. */
  tasks: BackgroundTask[];
}

/**
 * What a turn needs from the provider: model calls, prompt, tools and checkpoints. This is the
 * extension point for orchestration (docs/terminal.md, "For builders"): a `delegate` tool belongs in
 * `executor` and can run its sub-job as a child session (create / send / idle) on a cheaper model.
 */
export interface TurnEnv {
  /**
   * Model calls for a turn. `ctx.role` is "lead" for the main agent loop and "worker" for helpers
   * (compaction, summaries, delegated sub-jobs: workerModelOf(s)); `ctx.client` sent the message.
   */
  chat: (s: SessionData, emit: (e: IdeStreamEvent) => void, signal: AbortSignal, ctx?: { client: ClientRef | null; role: "lead" | "worker" }) => ChatFn;
  systemPrompt: (s: SessionData) => Promise<(format: "native" | "text") => string>;
  executor: (s: SessionData) => { execute: ToolRunnerDeps["execute"]; prepare?: ToolRunnerDeps["prepare"] };
  tools?: (s: SessionData) => ToolSchema[] | undefined;
  checkpoints: CheckpointStore;
  /** The project's current branch (null outside git). */
  branch?: (projectRoot: string) => string | null;
  /** Auto runs unchecked commands in the OS sandbox for this project (sandbox-settings.ts autoSandboxFor); default no. */
  sandbox?: (projectRoot: string) => boolean;
  /** The session model's context window in tokens (the loop compacts to fit it); undefined: a conservative default. */
  contextWindow?: (s: SessionData) => Promise<number | undefined>;
  /** A cheap model call that summarizes older messages when the loop compacts. */
  summarize?: (s: SessionData, emit: (e: IdeStreamEvent) => void, signal: AbortSignal, ctx?: { client: ClientRef | null }) => (text: string) => Promise<string | null>;
  /** The EdgeCoder account signed in on this computer (last known), recorded as a new session's owner. */
  owner?: () => string | undefined;
  /** Tentacles hook: the session was stopped, deleted or the provider is shutting down (cancel its helpers). */
  onSessionStop?: (sessionId: string) => void;
  /** Tentacles hook: stop one helper (the background tasks sheet); false when it isn't running. */
  stopTentacle?: (sessionId: string, tentacleId: string) => boolean;
  /**
   * The checkout around each turn: `before` checks it's current (checkout-freshness.ts, may
   * fast-forward it) and returns the model's Checkout note; `after` a turn that wrote files or ran
   * commands records the session checkpoint (session-checkpoints.ts).
   */
  checkout?: {
    before: (s: SessionData) => Promise<TurnCheckout>;
    after: (s: SessionData, turnId: string) => Promise<unknown>;
  };
  /**
   * Describe-then-code (describe-images.ts): the describer for images saved with a message (code-remote.ts
   * withImages). A session's model never gets the image itself, so each image named in a turn's new
   * messages is described before the turn runs and the description replaces the note in the
   * transcript (kept, so it is never billed again). Unset: the note stays.
   */
  describer?: (s: SessionData) => ImageDescriber | null;
}

export class SessionError extends Error {
  constructor(readonly code: "not_found" | "busy" | "invalid" | "checkpoint_gone" | "nothing_to_undo" | "forbidden", message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

interface Running {
  turnId: string;
  /** The client whose message started the turn. */
  by?: ClientRef;
  abort: AbortController;
  text: string;
  events: IdeStreamEvent[];
  changed: string[];
  usage?: TurnUsage;
  done: Promise<void>;
  /** A desktop Code view turn run by /v1/ide/chat (beginDesktopTurn), not by this hub. */
  external?: boolean;
  /** The transcript entries of the messages that started it (their images are described first). */
  entryIds?: string[];
  /** This turn's model when it isn't the session's (QueuedMessage.model). */
  model?: string;
}

interface Live {
  seq: number;
  buffer: SessionEvent[];
  listeners: Map<number, { client: ClientRef; fn: (e: SessionEvent) => void }>;
  controller: ClientRef | null;
  running: Running | null;
  /** `webGuard`: asked only because a web page was read this turn (a mode change alone doesn't release it). */
  pending: Map<string, PendingApproval & { resolve: (ok: ApprovalAnswer) => void; timer: ReturnType<typeof setTimeout>; webGuard?: boolean }>;
  queue: QueuedMessage[];
}

const BUFFER = 1000;
const MAX_RESULT_CHARS = 2000;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The message that starts carrying out an approved plan. */
export const PLAN_APPROVED = "The plan is approved. Carry it out now, step by step, using the tools. When you're done, reply with a short summary of what changed and how you checked it.";

export function defaultSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.EDGECODER_SESSIONS_DIR || join(homedir(), ".edgecoder", "sessions");
}

/** The model id clients show ("network/qwen3-coder:30b@gpu", "auto", a local tag, "frontier/anthropic/<model>"). */
export function modelIdOf(s: Pick<SessionData, "model" | "compute">): string {
  const c = s.compute;
  if (c.target === "auto") return "auto";
  if (c.target === "frontier") return `frontier/${c.provider ?? ""}/${s.model}`;
  if (c.target === "local") return s.model;
  if (c.target === "mine") return `mine/${s.model}`;
  if (c.target === "reserved") return `reserved/${c.reservationId ?? ""}/${s.model}`;
  return `network/${s.model}${c.computeClass && c.computeClass !== "any" ? `@${c.computeClass}` : ""}`;
}

/** The session as one turn sees it on another model (a shallow copy: same transcript, same id). */
export function withTurnModel(s: SessionData, id: string): SessionData {
  const p = parseModelId(id);
  return { ...s, model: p.model, compute: p.compute };
}

/** A model id from a picker or `--model` as the session keeps it. */
export function parseModelId(id: string): { model: string; compute: ComputeSetting } {
  if (id === "auto") return { model: "auto", compute: { target: "auto" } };
  // Only the provider and model are kept (never a key): "frontier/anthropic/claude-opus-5-5".
  const frontier = parseFrontierModelId(id);
  if (frontier) return { model: frontier.model, compute: { target: "frontier", provider: frontier.provider } };
  if (id.startsWith("mine/")) return { model: id.slice(5), compute: { target: "mine" } };
  const reserved = /^reserved\/([^/]+)\/(.+)$/.exec(id);
  if (reserved) return { model: reserved[2], compute: { target: "reserved", reservationId: reserved[1] } };
  if (id.startsWith("network/")) {
    const rest = id.slice(8);
    const at = rest.lastIndexOf("@");
    // A class, or a hardware tier ("@gpu.c8") standing for its class.
    const cls = at > 0 ? normalizeComputeClass(rest.slice(at + 1)) : undefined;
    return cls
      ? { model: rest.slice(0, at), compute: { target: "network", computeClass: cls } }
      : { model: rest, compute: { target: "network", computeClass: "any" } };
  }
  return { model: id, compute: { target: "local" } };
}

/** The worker (tentacle/default) model: helpers and delegated work. Never a frontier model. */
export function workerModelOf(s: Pick<SessionData, "workerModel">): string {
  const w = s.workerModel;
  return w && !parseFrontierModelId(w) ? w : "auto";
}

/**
 * The model compaction's summary call runs on: the worker, never a frontier lead, unless the user
 * opted in (frontier setting compactWithLead); the lead's account check still applies then.
 */
export function compactionModelOf(s: Pick<SessionData, "model" | "compute" | "workerModel">, compactWithLead = false): { id: string; role: "lead" | "worker" } {
  const lead = modelIdOf(s);
  if (parseFrontierModelId(lead) && compactWithLead) return { id: lead, role: "lead" };
  return { id: workerModelOf(s), role: "worker" };
}

/** An event as kept for later: long tool output shortened. */
function storable(e: IdeStreamEvent): IdeStreamEvent {
  const cut = (s: string | undefined, n = MAX_RESULT_CHARS) => (s && s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters)` : s);
  if (e.type === "tool_result") return { ...e, result: cut(e.result), error: cut(e.error) };
  if (e.type === "shell_output") return { ...e, stdout: cut(e.stdout, 4000) ?? "", stderr: cut(e.stderr, 4000) ?? "" };
  return e;
}

function plain<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export class SessionHub {
  private readonly sessions = new Map<string, SessionData>();
  private readonly live = new Map<string, Live>();
  /** Each session's background tasks, fed every event it emits. */
  private readonly boards = new Map<string, TaskBoard>();
  private listenerSeq = 0;
  private readonly dir: string | null;
  private readonly approvalTimeoutMs: number;
  readonly permissions: PermissionStore;
  /** "Allow for this session" answers (in memory only; the provider shares them with its desktop chats). */
  readonly allowances: SessionAllowances;

  constructor(private readonly env: TurnEnv, opts: { dir?: string | null; approvalTimeoutMs?: number; permissionsFile?: string | null; permissions?: PermissionStore; allowances?: SessionAllowances } = {}) {
    this.allowances = opts.allowances ?? new SessionAllowances();
    this.dir = opts.dir === undefined ? defaultSessionsDir() : opts.dir;
    this.approvalTimeoutMs = opts.approvalTimeoutMs ?? 30 * 60_000;
    // The default sessions folder keeps "always" answers in ~/.edgecoder/permissions.json; any
    // other setup (tests) keeps them in memory unless given a file.
    this.permissions = opts.permissions ?? new PermissionStore(opts.permissionsFile !== undefined ? opts.permissionsFile : opts.dir === undefined ? defaultPermissionsFile() : null);
  }

  /** Read the saved sessions (once, at startup). */
  load(): void {
    if (!this.dir || !existsSync(this.dir)) return;
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const s = JSON.parse(readFileSync(join(this.dir, f), "utf8")) as SessionData;
        if (!ID_RE.test(s.id) || typeof s.projectRoot !== "string" || !Array.isArray(s.transcript)) continue;
        s.alwaysShell ??= [];
        s.cSats ??= 0;
        s.mode ??= s.autoApprove === "edits" ? "auto-edits" : "ask";
        this.sessions.set(s.id, s);
      } catch {
        // a damaged file is skipped, not fatal
      }
    }
  }

  private save(s: SessionData): void {
    s.updatedAt = Date.now();
    if (!this.dir) return;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = join(this.dir, `${s.id}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    // A provider key pasted into a message never reaches the disk (docs/frontier-keys.md).
    writeFileSync(tmp, redactApiKeys(JSON.stringify(s)), { mode: 0o600 });
    renameSync(tmp, file);
    try {
      chmodSync(file, 0o600); // whatever the umask (and a file that existed with looser bits)
    } catch {
      // no POSIX modes here (Windows)
    }
  }

  private liveOf(id: string): Live {
    let l = this.live.get(id);
    if (!l) {
      l = { seq: 0, buffer: [], listeners: new Map(), controller: null, running: null, pending: new Map(), queue: [] };
      this.live.set(id, l);
    }
    return l;
  }

  private need(id: string): SessionData {
    const s = this.sessions.get(id);
    if (!s) throw new SessionError("not_found", "No session with that id.");
    return s;
  }

  private emit(id: string, ev: Record<string, unknown> & { type: string }): void {
    const l = this.liveOf(id);
    const e: SessionEvent = { ...ev, seq: ++l.seq, at: Date.now() };
    l.buffer.push(e);
    if (l.buffer.length > BUFFER) l.buffer.splice(0, l.buffer.length - BUFFER);
    for (const { fn } of l.listeners.values()) {
      try {
        fn(e);
      } catch {
        // a broken listener is removed by its own close handler
      }
    }
    // The background tasks: a change is one more event with the whole list.
    if (ev.type !== "tasks") {
      const board = this.boardOf(id);
      if (board.apply(ev)) this.emit(id, tasksEvent(board));
    }
  }

  private boardOf(id: string): TaskBoard {
    let b = this.boards.get(id);
    if (!b) {
      b = new TaskBoard();
      this.boards.set(id, b);
    }
    return b;
  }

  /** The session's background tasks (running and recently finished). */
  tasks(id: string): BackgroundTask[] {
    this.need(id);
    return this.boardOf(id).list();
  }

  /** A task and, for a helper agent, its transcript lines. */
  task(id: string, taskId: string): { task: BackgroundTask; log: TaskLogLine[] } {
    this.need(id);
    const board = this.boardOf(id);
    const task = board.get(taskId);
    if (!task) throw new SessionError("not_found", "No such task.");
    return { task, log: board.log(taskId) };
  }

  /**
   * Stop one background task: the same right as stopping the turn (any attached client). A command
   * stops alone, a helper is cancelled, a queued message removed; a web call stops the turn.
   */
  stopTask(id: string, taskId: string, client: ClientRef): { stopped: boolean; task: BackgroundTask } {
    this.need(id);
    const board = this.boardOf(id);
    const t = board.get(taskId);
    if (!t) throw new SessionError("not_found", "No such task.");
    if (t.state !== "running" || !t.stop) return { stopped: false, task: t };
    let stopped = false;
    if (t.kind === "queued") stopped = this.unqueue(id, taskId, client);
    else if (t.kind === "shell") {
      board.markStopped(taskId);
      stopped = stopShell(taskId);
    } else if (t.kind === "agent") {
      board.markStopped(taskId);
      stopped = this.env.stopTentacle?.(id, taskId) ?? false;
    } else if (t.stop === "turn") stopped = this.cancel(id, client);
    return { stopped, task: board.get(taskId) ?? t };
  }

  private clientsOf(l: Live): ClientRef[] {
    const seen = new Map<string, ClientRef>();
    for (const { client } of l.listeners.values()) seen.set(client.clientId, client);
    return [...seen.values()];
  }

  /** Any attached client may write (co-editing); kept as one place to look up the live state. */
  private requireControl(id: string, _client: ClientRef): Live {
    return this.liveOf(id);
  }

  create(input: { projectRoot: string; model?: string; workerModel?: string; title?: string; autoApprove?: "none" | "edits"; mode?: PermissionMode; client: ClientRef; ownerAccount?: string }): SessionData {
    const now = Date.now();
    const parsed = parseModelId(input.model || "auto");
    const mode: PermissionMode = input.mode ?? (input.autoApprove === "edits" ? "auto-edits" : input.autoApprove === "none" ? "ask" : defaultMode(input.projectRoot, this.permissions.get(input.projectRoot)));
    if (mode === "full" || (mode === "auto" && input.client.kind === "remote")) this.assertMaySetMode(input.client, { ownerAccount: input.ownerAccount ?? this.env.owner?.() } as SessionData, mode, false);
    const s: SessionData = {
      id: randomUUID(),
      title: input.title?.trim() || "New session",
      projectRoot: input.projectRoot,
      branch: this.env.branch?.(input.projectRoot) ?? null,
      model: parsed.model,
      compute: parsed.compute,
      mode,
      autoApprove: editsApply(mode) ? "edits" : "none",
      alwaysShell: [],
      origin: input.client.kind,
      published: false,
      createdAt: now,
      updatedAt: now,
      cSats: 0,
      transcript: [],
      workerModel: input.workerModel && !parseFrontierModelId(input.workerModel) ? input.workerModel : "auto",
      ...((input.ownerAccount ?? this.env.owner?.()) ? { ownerAccount: input.ownerAccount ?? this.env.owner?.() } : {}),
    };
    this.sessions.set(s.id, s);
    this.liveOf(s.id);
    this.save(s);
    return plain(s);
  }

  list(filter: { projectRoot?: string; published?: boolean } = {}): SessionSummary[] {
    return [...this.sessions.values()]
      .filter((s) => (filter.projectRoot ? s.projectRoot === filter.projectRoot : true))
      .filter((s) => (filter.published !== undefined ? s.published === filter.published : true))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => {
        const l = this.liveOf(s.id);
        const clients = this.clientsOf(l);
        return {
          id: s.id,
          title: s.title,
          projectRoot: s.projectRoot,
          branch: s.branch,
          model: modelIdOf(s),
          compute: s.compute,
          workerModel: workerModelOf(s),
          frontierUsd: s.frontierUsd ?? 0,
          origin: s.origin,
          published: s.published,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          messages: s.transcript.length,
          running: !!l.running,
          live: s.published && (clients.length > 0 || !!l.running),
          controller: null,
          clients,
          pending: l.pending.size,
          ...(s.chatId ? { chatId: s.chatId } : {}),
          ...(l.running?.external ? { external: true } : {}),
        };
      });
  }

  snapshot(id: string): SessionSnapshot {
    const s = this.need(id);
    const l = this.liveOf(id);
    return {
      session: plain(s),
      seq: l.seq,
      controller: null,
      clients: this.clientsOf(l),
      running: l.running ? { turnId: l.running.turnId, text: l.running.text, events: plain(l.running.events) } : null,
      pending: [...l.pending.values()].map((p) => ({ id: p.id, tool: p.tool, args: plain(p.args), ...(p.allowSession && !p.webGuard ? { allowSession: p.allowSession } : {}) })),
      queue: plain(l.queue),
      allowances: this.allowances.labels(this.allowanceKey(s)),
      tasks: this.boardOf(id).list(),
    };
  }

  /**
   * Follow a session: events after `since` are replayed, then each new one as it happens. When the
   * replay can't cover the gap a single `resync` event says to fetch the snapshot again.
   */
  subscribe(id: string, client: ClientRef, since: number, fn: (e: SessionEvent) => void): () => void {
    this.need(id);
    const l = this.liveOf(id);
    const oldest = l.buffer[0]?.seq ?? l.seq + 1;
    if (since < l.seq && since < oldest - 1) fn({ seq: l.seq, at: Date.now(), type: "resync" });
    else for (const e of l.buffer) if (e.seq > since) fn(e);
    const key = ++this.listenerSeq;
    l.listeners.set(key, { client: { ...client }, fn });
    this.emit(id, { type: "presence", clients: this.clientsOf(l) });
    return () => {
      if (!l.listeners.delete(key)) return;
      this.emit(id, { type: "presence", clients: this.clientsOf(l) });
    };
  }

  /** Kept for older clients: every attached client may write, so this only checks the session exists. */
  assertControl(id: string, _client: ClientRef): void {
    this.need(id);
  }

  /** No-op (co-editing has no exclusive control); kept for older clients. */
  takeControl(id: string, client: ClientRef): ClientRef {
    this.need(id);
    return { ...client };
  }

  /** No-op, see takeControl. */
  release(id: string, _client: ClientRef): void {
    this.need(id);
  }

  /**
   * A message from any attached client. With no turn running it starts one; while one runs it
   * waits in the queue (in order, labelled with its client) and starts the next turn.
   */
  send(id: string, text: string, client: ClientRef, opts: { model?: string } = {}): { turnId: string | null; queued?: QueuedMessage } {
    this.need(id);
    const l = this.liveOf(id);
    if (!text.trim()) throw new SessionError("invalid", "The message is empty.");
    // A provider key pasted into a message goes nowhere: not to the model, the events or the disk.
    const q: QueuedMessage = { id: randomUUID(), text: redactApiKeys(text), by: client.kind, ...(client.label ? { label: client.label } : {}), at: Date.now(), clientId: client.clientId, ...(client.accountId ? { accountId: client.accountId } : {}), ...(opts.model?.trim().startsWith("network/") ? { model: opts.model.trim() } : {}) };
    if (l.running || l.queue.length) {
      l.queue.push(q);
      this.emit(id, { type: "queued", entry: q, queue: plain(l.queue) });
      return { turnId: null, queued: q };
    }
    return { turnId: this.startTurn(id, [q]) };
  }

  /** Remove a queued message before it starts (any client). */
  unqueue(id: string, queuedId: string, _client: ClientRef): boolean {
    this.need(id);
    const l = this.liveOf(id);
    const i = l.queue.findIndex((q) => q.id === queuedId);
    if (i < 0) return false;
    l.queue.splice(i, 1);
    this.emit(id, { type: "unqueued", id: queuedId, queue: plain(l.queue) });
    return true;
  }

  /** Start a turn with these messages (each kept in the transcript with the client that sent it). */
  private startTurn(id: string, msgs: QueuedMessage[]): string {
    const s = this.need(id);
    const l = this.liveOf(id);
    for (const q of msgs) {
      const entry: TranscriptEntry = { id: q.id, role: "user", content: q.text, at: Date.now(), by: q.by };
      s.transcript.push(entry);
      if (s.title === "New session") s.title = q.text.trim().split("\n")[0].slice(0, 60) + (q.text.length > 60 ? "…" : "");
      this.emit(id, { type: "message", entry, ...(q.label ? { label: q.label } : {}) });
    }
    this.save(s);
    const turnId = randomUUID();
    // The turn acts for the account behind its messages (startTurn never mixes accounts).
    const first = msgs[0];
    // A batch with a remote message runs under the remote rules (decide), whoever sent the first one.
    const kind: ClientKind = msgs.some((q) => q.by === "remote") ? "remote" : first?.by ?? "api";
    const by: ClientRef = { clientId: first?.clientId ?? "unknown", kind, ...(first?.label ? { label: first.label } : {}), ...(first?.accountId ? { accountId: first.accountId } : {}) };
    const model = msgs.find((q) => q.model)?.model;
    const running: Running = { turnId, by, abort: new AbortController(), text: "", events: [], changed: [], done: Promise.resolve(), entryIds: msgs.map((q) => q.id), ...(model ? { model } : {}) };
    l.running = running;
    running.done = this.runTurn(s, l, running);
    return turnId;
  }

  /** One of a turn's agent events: kept on the running turn (text, files, usage) and sent to every client. */
  private turnEvent(s: SessionData, r: Running, e: IdeStreamEvent): void {
    if (e.type === "text") r.text += e.content;
    // A call that broke off and is tried again: its text leaves the turn (and so the snapshots the web and iPhone read).
    if (e.type === "retract") {
      r.text = retractText(r.text, e.chars);
      retractEvents(r.events as Array<{ type: string; content?: unknown }>, e.chars);
    }
    if (e.type === "file_change" && !r.changed.includes(e.path)) r.changed.push(e.path);
    if (e.type === "usage") {
      const cSats = Number.isFinite(e.cSats) ? e.cSats : 0;
      const usd = typeof e.usd === "number" && Number.isFinite(e.usd) ? e.usd : 0;
      const call = { cSats, where: e.where, ...(e.model ? { model: e.model } : {}), ...(e.served ? { served: e.served } : {}), ...(usd ? { usd } : {}) };
      const turnUsd = Number(((r.usage?.usd ?? 0) + usd).toFixed(6));
      r.usage = { cSats: Number(((r.usage?.cSats ?? 0) + cSats).toFixed(6)), where: e.where, calls: [...(r.usage?.calls ?? []), call].slice(-50), ...(turnUsd ? { usd: turnUsd } : {}) };
      s.cSats = Number((s.cSats + cSats).toFixed(6));
      if (usd) s.frontierUsd = Number(((s.frontierUsd ?? 0) + usd).toFixed(6));
    }
    if (e.type === "status" && e.message.startsWith("Auto: ")) r.usage = { ...r.usage, cSats: r.usage?.cSats ?? 0, where: e.message.slice(6) };
    // The context meter's per-call size is live only (not kept in the transcript).
    if (e.type !== "done" && e.type !== "context" && e.type !== "retract") r.events.push(storable(e));
    this.emit(s.id, { type: "agent", turnId: r.turnId, event: e });
  }

  private async runTurn(s: SessionData, l: Live, r: Running): Promise<void> {
    // A turn on another model ("Try with <fallback>"): this turn's model calls use it; the session
    // (its transcript, spend and saved model) stays the same object, its model unchanged.
    const lead: SessionData = r.model && r.model !== modelIdOf(s) ? withTurnModel(s, r.model) : s;
    // A paid lead asks before a reply spends past the threshold (cost-guard.ts): Keep going or Stop
    // from any client (Switch is the desktop chat's; a session's model is changed between turns).
    const paidLead = isPaidLead(modelIdOf(lead), lead.compute.target);
    const frontierLead = lead.compute.target === "frontier";
    const meter = paidLead ? new ReplyCostMeter(frontierLead ? "usd" : "cSats", frontierLead ? replyAskUsd() : replyAskCSats()) : null;
    const sendEvent = (e: IdeStreamEvent) => {
      meter?.observe(e);
      this.turnEvent(s, r, e);
    };
    const leave = enterTurn(s.projectRoot);
    try {
      this.env.checkpoints.begin(r.turnId, s.projectRoot);
      sendEvent({ type: "turn", id: r.turnId });
      // Is the checkout current? Fast-forwarded when safe (and noted), else the model is told.
      const checkout: TurnCheckout = this.env.checkout ? await this.env.checkout.before(s).catch(() => ({ note: "" })) : { note: "" };
      const coEvent = checkoutEvent(checkout);
      if (coEvent) sendEvent(coEvent);
      if (checkout.updated) this.recordNote(s.id, { content: checkout.updated.line });
      if (this.env.describer && r.entryIds?.length) await this.describeTurnImages(s, r, sendEvent);
      const exec = this.env.executor(s);
      // A paid lead (frontier key, network or cloud model): past the token budget, older messages
      // become one summary the session keeps, so later turns stop resending them (context-budget.ts).
      const paid = isPaidLead(modelIdOf(lead), lead.compute.target);
      const budget = compactPaidTokens();
      if (paid && estimateTokens(sessionHistory(s.transcript).messages) > budget * PRE_TURN_SHARE) {
        sendEvent({ type: "status", message: "Summarizing earlier messages to save tokens…" });
        await this.compactTranscript(s, r.by ?? null, false, r.abort.signal, sendEvent).catch(() => null);
      }
      const messages = sessionHistory(s.transcript).messages;
      const rerun = fixRerunEnabled();
      const runTool = makeToolRunner({
        prepare: exec.prepare,
        execute: exec.execute,
        sendEvent,
        waitForApproval: (callId, tool, args, ask) => this.waitForApproval(s, l, r, callId, tool, args, ask),
        captureBeforeWrite: (path) => this.env.checkpoints.capture(r.turnId, path),
        turnId: r.turnId,
        decide: (tool, args) => this.decide(s, tool, args, r.by ?? null),
        // A Node version mismatch in a command's output: the diagnosis and the command to retry (toolchain.ts).
        shellHint: (command, output) => toolchainFailureHint(s.projectRoot, command, output),
        // A failed test, build or crash: the faulting line first (docs/failure-digest.md).
        failureDigest: projectFailureDigest(s.projectRoot),
        autoRerun: rerun && s.mode !== "plan",
      });
      // A named network model with no free machine: that call runs on the default cloud model and the
      // turn stays there; the session keeps its model, so the next turn tries it first again. The
      // fallback's calls go through the same cost check, budget and account limits as the lead's.
      const capacityFallback = interactiveCapacityFallback(modelIdOf(lead), lead.model, (to): ChatFn => this.env.chat(withTurnModel(s, `network/${to}`), sendEvent, r.abort.signal, { client: r.by ?? null, role: "lead" }));
      await runAgentLoop({
        chat: this.env.chat(lead, sendEvent, r.abort.signal, { client: r.by ?? null, role: "lead" }),
        ...(capacityFallback ? { capacityFallback } : {}),
        systemPrompt: await (async () => {
          const base = await this.env.systemPrompt(s);
          return checkout.note ? (format: "native" | "text") => `${base(format)}\n\n${checkout.note}` : base;
        })(),
        messages,
        sendEvent,
        isCancelled: () => r.abort.signal.aborted,
        tools: this.env.tools?.(s),
        ...(this.env.contextWindow ? { contextWindow: () => this.env.contextWindow!(lead) } : {}),
        ...(this.env.summarize ? { summarize: this.env.summarize(s, (e) => e.type === "usage" && sendEvent(e), r.abort.signal, { client: r.by ?? null }) } : {}),
        compactAtTokens: paid ? budget : null,
        ...(meter ? { costCheck: makeCostCheck({ meter, sendEvent, canSwitch: false, ask: (callId, args) => this.waitForCostAnswer(s.id, l, r, callId, args) }) } : {}),
        waste: { act: paid, helpers: false },
        // Plan mode is read when the turn starts: approving the plan starts the next turn.
        plan: s.mode === "plan",
        runTool,
        // After a fix, the failed command re-runs once if the mode runs it without asking; in Auto
        // model selection (and EDGECODER_FIX_SMALL_MODEL=1) the fix step tries the worker model first.
        ...(rerun
          ? {
              autoFix: {
                rerun: (args: Record<string, unknown>) => runTool.unattended("run_shell", args),
                ...(fixSmallModelEnabled() && lead.compute.target === "auto" ? { fixChat: this.env.chat(lead, sendEvent, r.abort.signal, { client: r.by ?? null, role: "worker" }) } : {}),
              },
            }
          : {}),
      });
    } catch (err) {
      sendEvent({ type: "text", content: `\n\nError: ${(err as Error).message}` });
    } finally {
      // The turn's work, on a hidden ref the session can restore from (never the user's stash).
      if (this.env.checkout && turnMayHaveChanged(r.events as Array<{ type: string; tool?: unknown }>, r.changed)) await this.env.checkout.after(s, r.turnId).catch(() => undefined);
      leave();
      this.endTurn(s, l, r);
    }
  }

  /**
   * The images saved with the turn's messages, described for the model (describe-images.ts): each
   * note becomes the description (or the note with why it couldn't be), in the transcript itself.
   * The cost is the turn's usage; a failure never stops the turn.
   */
  private async describeTurnImages(s: SessionData, r: Running, sendEvent: (e: IdeStreamEvent) => void): Promise<void> {
    const entries = s.transcript.filter((e) => e.role === "user" && r.entryIds?.includes(e.id) && imageNotesIn(e.content).length > 0);
    if (!entries.length || !this.env.describer) return;
    const describer = this.env.describer(s);
    let changed = false;
    for (const e of entries) {
      try {
        const text = await describeImageNotes(s.projectRoot, e.content, {
          describer,
          signal: r.abort.signal,
          onStatus: (message) => sendEvent({ type: "status", message }),
          onSpend: (cSats, model) => sendEvent({ type: "usage", cSats, where: `${model} (reading an image)`, model }),
        });
        if (text !== e.content) {
          e.content = text;
          changed = true;
        }
      } catch {
        // the note stays
      }
    }
    if (changed) this.save(s);
  }

  /** A turn ended (this hub's or the app's): its reply joins the transcript, then queued messages start the next turn. */
  private endTurn(s: SessionData, l: Live, r: Running): void {
    const id = s.id;
    for (const p of l.pending.values()) {
      clearTimeout(p.timer);
      p.resolve(false);
    }
    l.pending.clear();
    const stopped = r.abort.signal.aborted;
    const planned = s.mode === "plan" && !stopped && r.text.trim().length > 0;
    const entry: TranscriptEntry = {
      id: randomUUID(),
      role: "assistant",
      content: stopped ? `${r.text}\n\n_(stopped)_` : r.text,
      at: Date.now(),
      events: r.events,
      turnId: r.turnId,
      ...(r.changed.length ? { changedFiles: [...r.changed] } : {}),
      ...(r.usage ? { usage: r.usage } : {}),
      ...(planned ? { plan: true } : {}),
      ...(r.external ? { by: "desktop" as const } : {}),
    };
    s.transcript.push(entry);
    const note = handoffNote(entry.content);
    if (note) s.handoff = { note, at: entry.at };
    try {
      s.branch = this.env.branch?.(s.projectRoot) ?? s.branch;
    } catch {
      // keep the last known branch
    }
    l.running = null;
    this.save(s);
    this.emit(id, { type: "turn_end", entry, stopped, cSats: s.cSats, branch: s.branch });
    if (planned) this.emit(id, { type: "plan_ready", entryId: entry.id });
    // Messages queued meanwhile start the next turn (together, in order).
    if (l.queue.length && this.sessions.has(id)) {
      // One turn per requesting account: a run of messages from the same account starts the
      // next turn, so another account's message never rides on a frontier lead (frontier-access.ts).
      const acct = l.queue[0].accountId;
      let n = 0;
      while (n < l.queue.length && l.queue[n].accountId === acct) n++;
      const next = l.queue.splice(0, n);
      this.emit(id, { type: "unqueued", ids: next.map((q) => q.id), queue: plain(l.queue) });
      this.startTurn(id, next);
    }
  }

  /**
   * The session's verdict on a call (permission-policy.ts): its mode, then the project's and
   * session's "always" answers. `by` is the client whose message started the turn (default: the
   * running turn's); a remote turn gets the stricter remoteDecision.
   */
  decide(s: SessionData, tool: ToolName, args: Record<string, unknown>, by: ClientRef | null = this.live.get(s.id)?.running?.by ?? null): Decision {
    const branch = () => this.env.branch?.(s.projectRoot) ?? s.branch;
    // The owner's phone or web turn in Auto or Full access (the owner chose it) runs like the Mac's own.
    const strict = by?.kind === "remote" && !(this.isOwner(s, by) && (s.mode === "auto" || s.mode === "full"));
    let base: Decision;
    if (strict) base = this.remoteDecision(s, tool, args);
    else {
      const project = this.permissions.get(s.projectRoot);
      base = decideToolCall(
        tool,
        args,
        // Sandboxed auto-run (sandbox.ts) applies to the Mac's turns and the owner's own Auto turns alike.
        { mode: this.modeFor(s, by), root: s.projectRoot, rules: [...(project.rules ?? []), ...s.alwaysShell], legacyNames: [...project.shell, ...s.alwaysShell], branch, sandbox: this.env.sandbox?.(s.projectRoot) === true },
        (c) => riskOf(c, s.projectRoot),
      );
    }
    // "Allow for this session" answers (session-allowances.ts): only ever turn an ask into a run.
    return withAllowances(base, this.allowances, this.allowanceKey(s), tool, args, { root: s.projectRoot, branch });
  }

  /** The key a session's "Allow for this session" answers are kept under: a desktop chat's mirror shares the chat's. */
  allowanceKey(s: Pick<SessionData, "id" | "chatId">): string {
    return s.chatId ? `chat:${s.chatId}` : `session:${s.id}`;
  }

  /** What this session allows without asking, as labels ("npm test commands"). */
  allowanceLabels(id: string): string[] {
    const s = this.sessions.get(id);
    return s ? this.allowances.labels(this.allowanceKey(s)) : [];
  }

  /** True when `client` acts for the session's owner: this computer's own clients, or the owner's account (the phone, the web). */
  isOwner(s: Pick<SessionData, "ownerAccount">, client: ClientRef | null): boolean {
    if (!client) return true;
    if (client.kind === "remote") return !!client.accountId && client.accountId === this.ownerOf(s);
    return !this.otherAccount(s, client);
  }

  /**
   * A turn started from the phone or the web in Manual, Accept edits or Plan (or by anyone but the
   * owner): no "always allow" rule (project or session) and no Auto safe class runs a command
   * without asking; only read-only commands run (and what "Allow for this session" covers, added by
   * decide). A command or edit that reaches outside the project, or one the classifier refuses, is
   * refused rather than asked (the Mac can still run it). Edits inside the project follow the mode.
   * The owner's own turns in Auto or Full access run like the Mac's (decide).
   */
  private remoteDecision(s: SessionData, tool: ToolName, args: Record<string, unknown>): Decision {
    return remoteToolDecision(s.mode, s.projectRoot, tool, args, () => this.env.branch?.(s.projectRoot) ?? s.branch);
  }

  /**
   * `account` signed in to this computer's app (app-relay-client.ts): the sessions this computer
   * started itself (its Code chats, terminal sessions; not ones an account started from the phone or
   * the web) are that account's. Earlier ones may carry the account a network agent here is enrolled
   * to for hosting, which never decides whose they are (owner, 2026-12-01). Returns how many moved.
   */
  adoptLocalSessions(account: string): number {
    let moved = 0;
    for (const s of this.sessions.values()) {
      if (s.origin === "remote" || s.ownerAccount === account) continue;
      s.ownerAccount = account;
      this.save(s);
      moved++;
    }
    return moved;
  }

  /** The session's owner: the account recorded when it was created, else the one signed in here. */
  private ownerOf(s: Pick<SessionData, "ownerAccount">): string | undefined {
    return s.ownerAccount ?? this.env.owner?.();
  }

  /**
   * True when `by` acts for another account than the session's owner (a shared session's attached
   * client signed in elsewhere). A client with no account is this computer's own (the IDE token),
   * like frontier-access.ts's requester check.
   */
  private otherAccount(s: Pick<SessionData, "ownerAccount">, by: ClientRef | null): boolean {
    if (!by?.accountId) return false;
    const owner = this.ownerOf(s);
    return !owner || by.accountId !== owner;
  }

  /**
   * The mode a turn started by `by` runs in. Full access serves only this computer's own clients
   * and the owner's account (like a frontier lead); another account's message, or a phone/web turn,
   * runs as Accept edits.
   */
  modeFor(s: SessionData, by: ClientRef | null): PermissionMode {
    if (s.mode === "full" && !this.isOwner(s, by)) return "auto-edits";
    return s.mode;
  }

  /**
   * Auto and Full access are set by the session's owner only: this computer's clients, or the
   * owner's own phone or web page (code-remote.ts), which must confirm Full access explicitly.
   */
  private assertMaySetMode(client: ClientRef, s: SessionData, mode: PermissionMode, confirmFull: boolean): void {
    if (mode !== "auto" && mode !== "full") return;
    const owner = this.ownerOf(s);
    if (client.kind === "remote") {
      if (!client.accountId || !owner || client.accountId !== owner) throw new SessionError("forbidden", `Only the session's owner can turn on ${mode === "full" ? "Full access" : "Auto"} from the phone or the web.`);
      if (mode === "full" && !confirmFull) throw new SessionError("invalid", "Full access runs every command without asking: confirm it first.", { needsConfirm: true });
      return;
    }
    if (mode === "full" && client.accountId && (!owner || client.accountId !== owner)) throw new SessionError("forbidden", "Only the session's owner can turn on Full access.");
  }

  /** A call that runs without asking in the session's mode (kept for callers that only need yes/no). */
  allowedWithoutAsking(s: SessionData, tool: ToolName, args: Record<string, unknown>): boolean {
    return this.decide(s, tool, args).action === "run";
  }

  private waitForApproval(s: SessionData, l: Live, r: Running, callId: string, tool: ToolName, args: Record<string, unknown>, ask?: ApprovalAsk): Promise<ApprovalAnswer> {
    // The mode or an "always" answer given meanwhile (never for the tools that always ask, and
    // never for a web-page guard ask: the mode runs those by definition; the guard asks anyway).
    if (!ask?.webGuard && (!ALWAYS_ASK_TOOLS.has(tool) || this.modeFor(s, r.by ?? null) === "full") && this.decide(s, tool, args, r.by ?? null).action === "run") {
      this.emit(s.id, { type: "approval", id: callId, approved: true, by: "always" });
      return Promise.resolve(true);
    }
    if (r.abort.signal.aborted) return Promise.resolve(false);
    return new Promise<ApprovalAnswer>((resolve) => {
      const timer = setTimeout(() => {
        if (!l.pending.delete(callId)) return;
        this.emit(s.id, { type: "approval", id: callId, approved: false, by: "timeout" });
        resolve(false);
      }, this.approvalTimeoutMs);
      l.pending.set(callId, { id: callId, tool, args, resolve, timer, ...(ask?.webGuard ? { webGuard: true } : {}), ...(ask?.allowSession ? { allowSession: ask.allowSession } : {}) });
    });
  }

  /** A cost check in a session turn: approve is Keep going, deny (or no answer, or a stop) is Stop. */
  private waitForCostAnswer(id: string, l: Live, r: Running, callId: string, args: Record<string, unknown>): Promise<CostChoice> {
    if (r.abort.signal.aborted) return Promise.resolve("stop");
    return new Promise<CostChoice>((resolve) => {
      const timer = setTimeout(() => {
        if (!l.pending.delete(callId)) return;
        this.emit(id, { type: "approval", id: callId, approved: false, by: "timeout" });
        resolve("stop");
      }, Math.min(this.approvalTimeoutMs, COST_ASK_TIMEOUT_MS));
      l.pending.set(callId, { id: callId, tool: COST_CHECK_TOOL, args, resolve: (ok) => resolve(ok ? "continue" : "stop"), timer });
    });
  }

  /**
   * An answer from any attached client. The first answer wins: a later one (the call was answered
   * elsewhere, or it timed out) returns false and changes nothing.
   */
  approve(id: string, callId: string, approved: boolean, client: ClientRef, alwaysAsked = false, forRunAsked = false, sessionAsked = false): boolean {
    const s = this.need(id);
    // An answer from the phone never adds a rule or turns on auto-edits; the owner's phone may answer
    // "Allow for this session" (in memory, this session only).
    const l = this.liveOf(id);
    const p = l.pending.get(callId);
    if (!p) return false;
    // "Allow for this session": the session's owner only, never a web-page guard ask (the mode runs those anyway).
    const offer = approved && sessionAsked && !p.webGuard && p.tool !== COST_CHECK_TOOL && this.isOwner(s, client) ? allowanceOffer(p.tool, p.args, { root: s.projectRoot, branch: () => this.env.branch?.(s.projectRoot) ?? s.branch }) : null;
    // (A cost check is never "always": it asks again after another threshold's worth.)
    const always = alwaysAsked && client.kind !== "remote" && p.tool !== COST_CHECK_TOOL;
    // "Allow for the rest of this run" (a web-page guard ask): this computer's clients only, like "always".
    const forRun = forRunAsked && client.kind !== "remote" && p.tool !== COST_CHECK_TOOL;
    l.pending.delete(callId);
    clearTimeout(p.timer);
    if (approved && always && !ALWAYS_ASK_TOOLS.has(p.tool)) {
      if (p.tool === "write_file" || p.tool === "edit_file") {
        if (s.mode === "ask") s.mode = "auto-edits";
        this.permissions.allowEdits(s.projectRoot);
      }
      if (p.tool === "run_shell" || p.tool === "git_pull" || p.tool === "git_fetch") {
        // "Always allow" keeps a rule (`npm test:*`, `git pull:*`) for the project; never for a
        // refused or always-ask command (suggestToolRule returns null for those).
        for (const rule of suggestToolRules(p.tool, p.args, { root: s.projectRoot })) {
          if (!s.alwaysShell.includes(rule)) s.alwaysShell.push(rule);
          this.permissions.addRule(s.projectRoot, rule);
        }
      }
      s.autoApprove = editsApply(s.mode) ? "edits" : "none";
      this.save(s);
      this.emit(id, { type: "settings", mode: s.mode, autoApprove: s.autoApprove, alwaysShell: [...s.alwaysShell], by: client.kind, ...(client.label ? { label: client.label } : {}) });
    }
    if (offer) {
      this.allowances.grant(this.allowanceKey(s), offer);
      this.emit(id, { type: "allowances", allowances: this.allowanceLabels(id), by: client.kind, ...(client.label ? { label: client.label } : {}) });
    }
    this.emit(id, { type: "approval", id: callId, approved, by: client.kind, ...(client.label ? { label: client.label } : {}), ...(always ? { always: true } : {}), ...(approved && forRun ? { forRun: true } : {}), ...(offer ? { session: offer.label } : {}) });
    p.resolve(approved ? (forRun ? "run" : true) : false);
    if (offer || (approved && always)) this.releaseCovered(s, l, true);
    return true;
  }

  /**
   * Calls waiting for an answer that the mode, a rule or an allowance now runs without asking go
   * ahead. After an answer (`ownTurnsOnly`), a turn the app runs (a desktop chat) is left alone: it
   * judges its own calls with its own allowances.
   */
  private releaseCovered(s: SessionData, l: Live, ownTurnsOnly = false): void {
    if (ownTurnsOnly && l.running?.external) return;
    for (const [callId, p] of [...l.pending]) {
      if (p.tool === COST_CHECK_TOOL) continue;
      // A web-page guard ask goes ahead only in Full access, which the guard leaves alone.
      const v = this.decide(s, p.tool, p.args);
      if (v.action !== "run" || (p.webGuard && v.approved !== true)) continue;
      // Pushes, PRs and commits wait for their own answer unless Full access or an allowance covers them.
      if (ALWAYS_ASK_TOOLS.has(p.tool) && this.modeFor(s, l.running?.by ?? null) !== "full" && !v.sessionAllowed) continue;
      l.pending.delete(callId);
      clearTimeout(p.timer);
      this.emit(s.id, { type: "approval", id: callId, approved: true, by: "always" });
      p.resolve(true);
    }
  }

  /**
   * Stop the running turn (any client; pending approvals are rejected; what was written stays,
   * undoable). Queued messages then start the next turn.
   */
  cancel(id: string, client: ClientRef): boolean {
    this.need(id);
    const l = this.liveOf(id);
    this.env.onSessionStop?.(id); // tentacles hook: stop means its helpers too
    if (!l.running) return false;
    l.running.abort.abort();
    this.emit(id, { type: "stopping", by: client.kind, ...(client.label ? { label: client.label } : {}) });
    for (const [callId, p] of l.pending) {
      clearTimeout(p.timer);
      l.pending.delete(callId);
      this.emit(id, { type: "approval", id: callId, approved: false, by: "stopped" });
      p.resolve(false);
    }
    return true;
  }

  /** Settings from any client; every client hears the change and who made it. */
  update(id: string, patch: { model?: string; leadModel?: string; workerModel?: string; title?: string; autoApprove?: "none" | "edits"; mode?: PermissionMode }, client: ClientRef, opts: { confirmFull?: boolean } = {}): SessionData {
    const s = this.need(id);
    if (patch.mode && patch.mode !== s.mode) this.assertMaySetMode(client, s, patch.mode, opts.confirmFull === true);
    const lead = patch.leadModel ?? patch.model;
    if (lead) {
      const p = parseModelId(lead);
      s.model = p.model;
      s.compute = p.compute;
    }
    if (patch.workerModel) {
      if (parseFrontierModelId(patch.workerModel)) throw new SessionError("invalid", "The worker model runs helpers and delegated work: use auto or a network/local model, not a frontier one.");
      s.workerModel = patch.workerModel;
    }
    if (patch.title?.trim()) s.title = patch.title.trim().slice(0, 120);
    if (patch.mode) s.mode = patch.mode;
    else if (patch.autoApprove) s.mode = patch.autoApprove === "edits" ? (s.mode === "auto" || s.mode === "full" ? s.mode : "auto-edits") : "ask";
    s.autoApprove = editsApply(s.mode) ? "edits" : "none";
    this.save(s);
    // Calls waiting for an answer that the new mode runs without asking go ahead now.
    if (patch.mode) this.releaseCovered(s, this.liveOf(id));
    this.emit(id, {
      type: "settings",
      model: modelIdOf(s),
      workerModel: workerModelOf(s),
      title: s.title,
      mode: s.mode,
      autoApprove: s.autoApprove,
      alwaysShell: [...s.alwaysShell],
      changed: Object.keys(patch).filter((k) => (patch as Record<string, unknown>)[k] !== undefined),
      by: client.kind,
      byClient: client.clientId,
      ...(client.label ? { label: client.label } : {}),
    });
    return plain(s);
  }

  /**
   * Approve the plan the last plan-mode turn wrote: the session switches to `mode` (default
   * auto-edits) and a message starts the turn that carries the plan out.
   */
  approvePlan(id: string, client: ClientRef, mode: PermissionMode = "auto-edits"): { turnId: string | null } {
    const s = this.need(id);
    const l = this.liveOf(id);
    if (s.mode !== "plan") throw new SessionError("invalid", "The session isn't in plan mode.");
    if (l.running) throw new SessionError("busy", "Wait for the plan to finish first.");
    if (!EXECUTION_MODES.includes(mode)) throw new SessionError("invalid", "Approve the plan into ask, auto-edits or auto.");
    const last = [...s.transcript].reverse().find((t) => t.role === "assistant");
    if (!last?.plan) throw new SessionError("invalid", "There's no plan to approve yet.");
    this.update(id, { mode }, client);
    return this.send(id, PLAN_APPROVED, client);
  }

  /**
   * A project folder moved (the desktop's Locate… on a missing folder): its sessions follow it.
   * A session with a turn running keeps its folder. Returns the ids moved.
   */
  reroot(from: string, to: string): string[] {
    const moved: string[] = [];
    for (const s of this.sessions.values()) {
      if (s.projectRoot !== from || this.live.get(s.id)?.running) continue;
      s.projectRoot = to;
      s.branch = this.env.branch?.(to) ?? null;
      this.save(s);
      moved.push(s.id);
    }
    return moved;
  }

  publish(id: string, published: boolean, client: ClientRef): void {
    const s = this.need(id);
    this.requireControl(id, client);
    s.published = published;
    this.save(s);
    this.emit(id, { type: "published", published });
  }

  /** Undo a turn's file changes (default: the last turn that changed files and wasn't undone). */
  undo(id: string, client: ClientRef, turnId?: string): { turnId: string; reverted: string[] } {
    const s = this.need(id);
    const l = this.requireControl(id, client);
    if (l.running) throw new SessionError("busy", "Wait for the reply to finish before undoing.");
    const entry = turnId
      ? s.transcript.find((t) => t.turnId === turnId && (t.role === "assistant" || t.role === "note"))
      : [...s.transcript].reverse().find((t) => (t.role === "assistant" || t.role === "note") && t.changedFiles?.length && !t.undone);
    if (!entry?.turnId) throw new SessionError("nothing_to_undo", "No changes to undo in this session.");
    const reverted = this.env.checkpoints.revert(entry.turnId);
    if (!reverted) throw new SessionError("checkpoint_gone", "That turn's checkpoint is gone (older than 14 days, or too large to keep). Use git to undo it.");
    entry.undone = true;
    this.save(s);
    this.emit(id, { type: "undo", turnId: entry.turnId, reverted });
    return { turnId: entry.turnId, reverted };
  }

  /**
   * Summarize everything but the last few messages now (`/compact`, the app's "Compact
   * conversation"). The summary is kept as a note and sent in place of those messages from the
   * next turn on. Null when there is too little to compact.
   */
  async compact(id: string, client: ClientRef): Promise<TranscriptEntry | null> {
    const s = this.need(id);
    const l = this.liveOf(id);
    if (l.running) throw new SessionError("busy", "Wait for the reply to finish before compacting.");
    return this.compactTranscript(s, client, true, AbortSignal.timeout(90_000));
  }

  private async compactTranscript(s: SessionData, client: ClientRef | null, manual: boolean, signal: AbortSignal, sendEvent?: (e: IdeStreamEvent) => void): Promise<TranscriptEntry | null> {
    const { messages, ids } = sessionHistory(s.transcript);
    let cSats = 0;
    const onUsage = (e: IdeStreamEvent) => {
      if (e.type !== "usage") return;
      if (sendEvent) sendEvent(e);
      else if (Number.isFinite(e.cSats)) cSats += e.cSats;
    };
    const summarize = this.env.summarize?.(s, onUsage, signal, { client });
    const r: HistoryCompaction | null = await compactHistory(messages, summarize ? { summarize } : {});
    if (!r) return null;
    const compaction: SessionCompaction = { throughId: ids[r.covered - 1], note: r.note, before: r.before, after: r.after, savedTokens: Math.max(0, r.before - r.after), summarized: r.summarized, manual };
    sendEvent?.({ type: "compacted", before: r.before, after: r.after, savedTokens: compaction.savedTokens, summarized: r.summarized, manual, covered: r.covered });
    return this.recordNote(s.id, { content: `Earlier messages summarized to save tokens · ~${compaction.savedTokens.toLocaleString("en-US")} tokens saved`, compaction, ...(cSats > 0 ? { usage: { cSats, where: "compaction" } } : {}) });
  }

  /** Start the conversation over (same session, project and settings). */
  clear(id: string, client: ClientRef): void {
    const s = this.need(id);
    const l = this.requireControl(id, client);
    if (l.running) throw new SessionError("busy", "Wait for the reply to finish before clearing.");
    s.transcript = [];
    s.title = "New session";
    this.save(s);
    this.emit(id, { type: "cleared" });
  }

  remove(id: string, client: ClientRef): void {
    this.need(id);
    const l = this.requireControl(id, client);
    l.running?.abort.abort();
    this.env.onSessionStop?.(id); // tentacles hook
    this.emit(id, { type: "deleted" });
    this.allowances.clear(this.allowanceKey(this.need(id)));
    this.sessions.delete(id);
    this.live.delete(id);
    this.boards.delete(id);
    if (this.dir) rmSync(join(this.dir, `${id}.json`), { force: true });
  }

  /** Resolves when no turn is running and nothing is queued (tests, shutdown). */
  async idle(id: string): Promise<void> {
    for (let i = 0; i < 100; i++) {
      const r = this.live.get(id)?.running;
      if (!r) return;
      await r.done;
    }
  }

  /** Stop every running turn (provider shutdown). */
  shutdown(): void {
    for (const l of this.live.values()) l.running?.abort.abort();
    for (const id of this.sessions.keys()) this.env.onSessionStop?.(id); // tentacles hook
  }

  // --- Desktop Code view chats (desktop-chats.ts): mirrored here so the owner's phone can read and continue them ---

  /** The session mirroring the desktop Code view chat `chatId` (a copy), or null. */
  desktopChat(chatId: string): SessionData | null {
    for (const s of this.sessions.values()) if (s.chatId === chatId) return plain(s);
    return null;
  }

  /**
   * The app's copy of a Code view chat: its mirror session is made on first sync (owned by the
   * account signed in here) and gets the messages it doesn't have yet (by id; a reply also by its
   * turn, which beginDesktopTurn already recorded). Mode and model follow the app (this computer's
   * own client, so Full access too).
   */
  syncDesktopChat(input: { chatId: string; projectRoot: string; title?: string; mode?: PermissionMode; model?: string; messages: DesktopChatMessage[] }): SessionData {
    let s = [...this.sessions.values()].find((x) => x.chatId === input.chatId);
    if (!s) {
      const created = this.create({ projectRoot: input.projectRoot, client: { clientId: "desktop-chat", kind: "desktop" }, ...(input.model ? { model: input.model } : {}), ...(input.mode ? { mode: input.mode } : {}) });
      s = this.need(created.id);
      s.chatId = input.chatId;
    }
    s.ownerAccount ??= this.env.owner?.();
    const title = input.title?.trim();
    if (title && title !== "New chat") s.title = title.slice(0, 120);
    if (input.mode) {
      s.mode = input.mode;
      s.autoApprove = editsApply(s.mode) ? "edits" : "none";
    }
    if (input.model) Object.assign(s, parseModelId(input.model));
    const ids = new Set(s.transcript.map((t) => t.id));
    const turns = new Set(s.transcript.map((t) => t.turnId).filter(Boolean));
    let added = 0;
    for (const m of input.messages) {
      if (ids.has(m.id) || (m.role === "assistant" && m.turnId && turns.has(m.turnId))) continue;
      ids.add(m.id);
      s.transcript.push({ id: m.id, role: m.role, content: redactApiKeys(m.content), at: m.at, by: "desktop", ...(m.turnId ? { turnId: m.turnId } : {}), ...(m.changedFiles?.length ? { changedFiles: m.changedFiles } : {}), ...(m.plan ? { plan: true } : {}) });
      added++;
    }
    this.save(s);
    if (added) this.emit(s.id, { type: "synced", added });
    return plain(s);
  }

  /**
   * The app runs a Code view turn itself (/v1/ide/chat): the mirror shows it as its running turn,
   * so the phone sees it live, may answer its approvals (remoteMayApprove) and stop it (`abort`).
   * Null when the session is busy with a turn of its own (the app's reply is synced afterwards).
   */
  beginDesktopTurn(id: string, turnId: string, abort: AbortController): DesktopTurn | null {
    const s = this.sessions.get(id);
    const l = this.liveOf(id);
    if (!s || l.running) return null;
    const r: Running = { turnId, by: { clientId: "desktop-chat", kind: "desktop", label: "EdgeCoder app" }, abort, text: "", events: [], changed: [], done: Promise.resolve(), external: true };
    let finish = () => {};
    r.done = new Promise<void>((resolve) => (finish = resolve));
    l.running = r;
    let ended = false;
    return {
      event: (e) => {
        if (!ended && l.running === r) this.turnEvent(s, r, e);
      },
      ask: (callId, tool, args, ask) =>
        ended || abort.signal.aborted
          ? Promise.resolve(false)
          : new Promise<ApprovalAnswer>((resolve) => {
              const timer = setTimeout(() => {
                if (l.pending.delete(callId)) resolve(false);
              }, this.approvalTimeoutMs);
              l.pending.set(callId, { id: callId, tool, args, resolve, timer, ...(ask?.webGuard ? { webGuard: true } : {}), ...(ask?.allowSession ? { allowSession: ask.allowSession } : {}) });
            }),
      answered: (callId, approved) => {
        const p = l.pending.get(callId);
        if (!p) return;
        l.pending.delete(callId);
        clearTimeout(p.timer);
        this.emit(id, { type: "approval", id: callId, approved, by: "desktop", label: "EdgeCoder app" });
        p.resolve(approved);
      },
      end: () => {
        if (ended) return;
        ended = true;
        if (l.running === r && this.sessions.has(id)) this.endTurn(s, l, r);
        finish();
      },
    };
  }

  /**
   * Whether the phone may approve `callId`. A turn the app runs was judged by the Mac's rules: the
   * phone may still only approve what a phone turn could (a command or edit outside the project, or
   * one the classifier refuses, is approved on the Mac).
   */
  remoteMayApprove(id: string, callId: string): boolean {
    const s = this.need(id);
    const l = this.liveOf(id);
    const p = l.pending.get(callId);
    if (!p) return false;
    // A cost check: the phone may say Keep going or Stop.
    if (p.tool === COST_CHECK_TOOL) return true;
    return !l.running?.external || this.remoteDecision(s, p.tool, p.args).action !== "refuse";
  }

  // --- Tentacles hooks (tentacles.ts): extra session events and transcript notes ---

  /** A session's data (a copy), or null. */
  /**
   * This project's other sessions and mirrored Code view chats for the workstream briefing
   * (workstream-briefing.ts): title, last activity, where each left off, and whether a turn runs.
   */
  briefingChats(projectRoot: string, exclude: { sessionId?: string; chatId?: string } = {}): Array<BriefingChat & { key: string }> {
    const FROM: Partial<Record<ClientKind, string>> = { remote: "phone or web", terminal: "terminal", api: "API" };
    return [...this.sessions.values()]
      .filter((s) => s.projectRoot === projectRoot && s.id !== exclude.sessionId && (!exclude.chatId || s.chatId !== exclude.chatId))
      .filter((s) => s.transcript.some((e) => e.role !== "note"))
      .map((s) => {
        const last = [...s.transcript].reverse().find((e) => e.role === "assistant");
        const note = s.handoff?.note ?? handoffNote(last?.content);
        const from = s.chatId ? undefined : FROM[s.origin];
        return {
          key: s.chatId ?? s.id,
          title: s.title,
          at: s.updatedAt,
          ...(note ? { note } : {}),
          ...(this.live.get(s.id)?.running ? { running: true } : {}),
          ...(from ? { from } : {}),
        };
      });
  }

  peek(id: string): SessionData | null {
    const s = this.sessions.get(id);
    return s ? plain(s) : null;
  }

  /** Send a session event of a kind this file doesn't know (`tentacle_started`, ...) to every client. */
  publishEvent(id: string, ev: Record<string, unknown> & { type: string }): void {
    if (!this.sessions.has(id)) return;
    this.emit(id, ev);
  }

  /**
   * Add a note to the transcript (not sent to the model). Its `usage.cSats` counts toward the
   * session's spend; a `turnId` with `changedFiles` makes it undoable like a turn.
   */
  recordNote(id: string, note: Omit<TranscriptEntry, "id" | "role" | "at">): TranscriptEntry | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    const entry: TranscriptEntry = { ...note, id: randomUUID(), role: "note", at: Date.now() };
    s.transcript.push(entry);
    const cSats = Number(note.usage?.cSats);
    if (Number.isFinite(cSats) && cSats > 0) s.cSats = Number((s.cSats + cSats).toFixed(6));
    this.save(s);
    this.emit(id, { type: "note", entry, cSats: s.cSats });
    return entry;
  }
}

/**
 * The remote rules (SessionHub.remoteDecision; a cloud bit's step on this computer, code-remote-step.ts):
 * in `mode`, with no "always allow" rule and no Auto safe class, only read-only commands run; a
 * command or edit that reaches outside the project, or one the classifier refuses, is refused rather
 * than asked. Full access is judged as Accept edits. Edits inside the project follow the mode.
 */
export function remoteToolDecision(sessionMode: PermissionMode, root: string, tool: ToolName, args: Record<string, unknown>, branch: () => string | null | undefined, from = "the phone"): Decision {
  const mode: PermissionMode = sessionMode === "full" ? "auto-edits" : sessionMode;
  const base = decideToolCall(tool, args, { mode, root, branch: () => branch() ?? null });
  if (tool === "run_shell") {
    if (mode === "plan") return base;
    const cls = classifyCommand(args.command, { root, branch: branch() ?? null });
    if (cls.category === "outside") return { action: "refuse", reason: `Refused from ${from}: ${cls.reason}. Run it from the Mac.` };
    if (cls.action === "refuse") return { action: "refuse", reason: `Refused from ${from}: ${cls.reason}.` };
    if (cls.action === "run" && cls.category === "read") return { action: "run", reason: cls.reason };
    return { action: "ask", reason: cls.reason };
  }
  if (tool === "write_file" || tool === "edit_file") {
    const path = args.path;
    if (typeof path === "string" && (path.startsWith("~") || !isWithin(root, resolve(root, path)))) {
      return { action: "refuse", reason: `Refused from ${from}: a file outside the project.` };
    }
  }
  // Never offer an "always allow" rule ("Allow for this session" is added by SessionHub.decide).
  return { action: base.action, reason: base.reason };
}
