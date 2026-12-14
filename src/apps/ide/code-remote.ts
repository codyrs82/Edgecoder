// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The provider's side of coding sessions driven from the user's phone (the iOS app), modelled on
 * bot-remote.ts. This file is only the Mac's half: no network path reaches it yet.
 *
 *   GET  /v1/ide/code/remote/snapshot?account=<id>          { projects, sessions } for that account
 *   POST /v1/ide/code/remote/command   { requestedBy, action, ...args }   one command from the phone
 *
 * Both sit behind the provider's IDE token and loopback guard like every /v1/ide route. Nothing is
 * answered unless the account signed in on this Mac is the account that asked.
 *
 * What the phone can reach:
 *   - projects: only folders trusted on this Mac or used in its Code view (workspace-trust.ts), named by an opaque projectId
 *     (salted per machine) and folder names. No request carries a path and no answer contains one:
 *     the project folder and the home folder are replaced in every string that leaves.
 *   - sessions: only those owned by that account, in a folder that is still open to the phone, and
 *     started from the phone, published by the Mac, or mirroring a desktop Code view chat
 *     (desktop-chats.ts). A turn the desktop app runs itself shows live; the phone may stop it and
 *     answer its approvals, but only those a phone turn could approve (sessions.ts remoteMayApprove).
 * What a session started or driven from the phone may do is in sessions.ts (remoteDecision): in
 * Manual, Accept edits and Plan every command that isn't read-only asks, paths outside the project
 * are refused, and approving from the phone never adds an "always allow" rule or turns on
 * auto-edits. Every request here is the session owner's (the account signed in on this Mac, which
 * owns the session), so the phone may also:
 *   - switch the mode to Auto or Full access ("settings"; Full access needs `confirmFull: true`).
 *     The change is noted in the session's transcript (who, when, from the web or the iPhone) and
 *     the coordinator's audit; the owner's turns then run like the Mac's in that mode.
 *   - answer "Allow for this session" (`approve` with `scope: "session"`): this call and later calls
 *     of the same kind run without asking until the session ends (session-allowances.ts).
 * `remoteModes: true` in a session's summary says this Mac takes both.
 */

import type { KeyObject } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  MAX_PAGE_MESSAGES, MAX_RESULT_BYTES, MAX_SNAPSHOT_BYTES, PAGE_MESSAGE_CHARS, SNAPSHOT_MESSAGE_CHARS, SNAPSHOT_TAIL_MESSAGES,
  capMessage, toolCallDetail, toolSteps, type RemoteToolStep,
} from "../../common/bot-relay.js";
import { defaultFallbackModel } from "../../common/capacity-fallback.js";
import { CODE_COMMAND_BODY_LIMIT, base64Bytes, codeImagesSchema, codeTaskIdSchema, codeTurnModelSchema, type CodeImage } from "../../common/code-relay.js";
import type { BackgroundTask } from "../../common/background-tasks.js";
import { NonceOnce, sealedMessageHash, verifyCodeStepUp } from "../../common/code-step-up-assertion.js";
import { attachedLine, saveAttachments, savedAttachmentsText } from "./attachments.js";
import type { CheckpointStore } from "./checkpoints.js";
import { modelIdOf, SessionError, type ClientKind, type ClientRef, type SessionData, type SessionHub, type TranscriptEntry } from "./sessions.js";
import { createScratchProject } from "./new-project.js";
import { runRemoteStep, runStepCommandSchema, type RunStepDeps } from "./code-remote-step.js";
import { checkFreshness, CheckoutError, fastForward, peekFreshness, turnsIn, updateBlocker } from "./checkout-freshness.js";
import { peekLostFiles, restoreSessionCheckpoint, SessionCheckpointError } from "./session-checkpoints.js";
import { isProjectOpenToPhone, listTrustedProjects, markCodeProject, projectIdOf, trustedRootForId, type ProjectGitInfo, type TrustedProject } from "./workspace-trust.js";

/** A pending command longer than this is shown cut and must be approved on the Mac. */
export const MAX_APPROVABLE_COMMAND_BYTES = 4 * 1024;
export const MAX_REMOTE_SESSIONS = 50;
const MAX_CHANGE_FILE_CHARS = 32_000;
const MAX_CHANGED_FILES = 50;

export interface RemoteSessionSummary {
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  branch: string | null;
  model: string;
  mode: SessionData["mode"];
  origin: ClientKind;
  published: boolean;
  running: boolean;
  pending: number;
  queued: number;
  messages: number;
  cSats: number;
  createdAt: number;
  updatedAt: number;
  /** This Mac takes images with a message ("message" with `attachments`); older Macs leave it out. */
  images?: true;
  /** This Mac takes Auto / Full access and "Allow for this session" from the phone; older Macs leave it out. */
  remoteModes?: true;
  /** This Mac checks the portal's signed step-up itself and takes `stepUp` with message/settings/approve (A2); older Macs leave it out. */
  stepUpAssertion?: true;
  /** Whether this Mac's owner allowed Auto and Full access from the web and iPhone (Settings on the Mac; off by default, A5). */
  remoteElevation?: boolean;
  /** What "Allow for this session" answers let run without asking in this session ("npm test commands"). */
  allowances?: string[];
  /** The desktop Code chat it mirrors (the account's synced conversation id). */
  chatId?: string;
  /** This Mac lists background tasks in the snapshot and takes "stop_task"; older Macs leave it out. */
  tasks?: true;
  /** Background tasks running now (the "N running tasks" link). */
  runningTasks?: number;
  /** This Mac takes "update_checkout" and "restore_changes"; older Macs leave it out. */
  checkoutActions?: true;
  /** This Mac takes a per-turn `model` and `again` with "message" (the failure card's "Try with <fallback>"); older Macs leave it out. */
  turnModel?: true;
  /** The model that card offers: the default cloud model in this Mac's catalog (capacity-fallback.ts). */
  fallbackModel?: string;
  /**
   * The checkout is behind its remote branch (checkout-freshness.ts, last check): how far, the branch
   * it's compared with ("origin/main"), and why Update can't run now (unset: it can).
   */
  checkout?: { behind: number; base: string; blocker?: string };
  /** Files of the session's checkpoint the working tree has lost: "Restore session changes" (session-checkpoints.ts). */
  lostFiles?: number;
}

export interface RemoteMessage {
  id: string;
  role: TranscriptEntry["role"];
  content: string;
  at: number;
  by?: ClientKind;
  turnId?: string;
  changedFiles?: string[];
  undone?: boolean;
  plan?: boolean;
  steps?: RemoteToolStep[];
  /**
   * Where the final answer starts in `content` (assistant, newer Macs): the text before it is the
   * model's notes between tool calls, which the phone and web fold in with the steps.
   */
  answerAt?: number;
}

export interface RemotePendingApproval {
  callId: string;
  tool: string;
  /** One line: the file, the commit message (the command for run_shell is in `command`). */
  detail: string;
  /** run_shell: the whole command (up to MAX_APPROVABLE_COMMAND_BYTES; cut beyond and `approvable` false). */
  command?: string;
  /** False: the phone shows it but can't approve it ("approve on the Mac"). */
  approvable: boolean;
  message?: string;
  /** "Allow for this session" may answer it: what later calls it lets run without asking. */
  allowSession?: string;
}

export interface RemoteSessionSnapshot {
  session: RemoteSessionSummary;
  seq: number;
  running: { turnId: string; text: string; steps: RemoteToolStep[]; answerAt?: number } | null;
  pending: RemotePendingApproval[];
  queue: Array<{ id: string; text: string; by: ClientKind; label?: string; at: number }>;
  tail: RemoteMessage[];
  /** Background tasks, running and recently finished (titles with the project's paths taken out); a helper's with its newest transcript lines. */
  tasks?: Array<BackgroundTask & { log?: Array<{ at: number; text: string }> }>;
  /** The Mac's clock when the snapshot was made (elapsed times are corrected for skew with it). */
  now?: number;
}

export interface CodeRemoteSnapshot {
  v: 1;
  generatedAtMs: number;
  projects: TrustedProject[];
  sessions: RemoteSessionSummary[];
}

// ---- Keeping paths on the Mac ----

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `text` with the project folder shown as "<project>" and the home folder as "~". */
export function scrubPaths(text: string, root: string): string {
  let out = text;
  let real = root;
  try {
    real = root ? realpathSync(root) : root;
  } catch {
    // a folder that's gone: its spelling is all there is
  }
  // macOS: /var, /tmp and /etc are /private/... underneath; text may use either spelling.
  const spellings = [root, real, ...[root, real].filter((r) => r.startsWith("/private/")).map((r) => r.slice("/private".length))];
  const roots = [...new Set(spellings.map((r) => r.replace(/\/+$/, "")))].filter((x) => x.length > 1).sort((a, b) => b.length - a.length);
  for (const r of roots) out = out.replace(new RegExp(`${escapeRe(r)}(?=/|\\b|$)`, "g"), "<project>");
  const home = homedir().replace(/\/+$/, "");
  if (home.length > 1) out = out.replace(new RegExp(`${escapeRe(home)}(?=/|\\b|$)`, "g"), "~");
  return out;
}

function cap(text: string, n: number): string {
  return text.length > n ? `${text.slice(0, n)}…` : text;
}

// ---- What the phone sees ----

function projectName(root: string): string {
  // Either separator: on Windows the root is C:\\Users\\…\\site, and only its last part may leave this computer.
  return root.split(/[\\/]+/).filter(Boolean).pop() ?? "";
}

/** The sessions `account` may see from its phone: its own, in a folder open to it, phone-started, published or a desktop chat. */
function visible(hub: SessionHub, account: string): SessionData[] {
  const out: SessionData[] = [];
  for (const summary of hub.list()) {
    const s = hub.peek(summary.id);
    if (!s || s.ownerAccount !== account) continue;
    if (s.origin !== "remote" && !s.published && !s.chatId) continue;
    if (!isProjectOpenToPhone(s.projectRoot)) continue;
    out.push(s);
  }
  return out;
}

function summaryOf(hub: SessionHub, s: SessionData, salt: string): RemoteSessionSummary {
  const snap = hub.snapshot(s.id);
  return {
    id: s.id,
    title: scrubPaths(cap(s.title, 120), s.projectRoot),
    projectId: projectIdOf(s.projectRoot, salt),
    projectName: projectName(s.projectRoot),
    branch: s.branch,
    model: modelIdOf(s),
    mode: s.mode,
    origin: s.origin,
    published: s.published,
    running: !!snap.running,
    pending: snap.pending.length,
    queued: snap.queue.length,
    messages: s.transcript.length,
    cSats: s.cSats,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    images: true,
    remoteModes: true,
    stepUpAssertion: true,
    remoteElevation: remoteElevationNow(),
    tasks: true,
    checkoutActions: true,
    turnModel: true,
    ...(() => {
      const fallbackModel = defaultFallbackModel();
      return fallbackModel ? { fallbackModel } : {};
    })(),
    ...checkoutSummary(s, sessionBundles),
    ...(() => {
      const n = snap.tasks.filter((t) => t.state === "running").length;
      return n ? { runningTasks: n } : {};
    })(),
    // The desktop Code chat this session mirrors: its synced conversation (cloud workspaces continue it).
    ...(s.chatId ? { chatId: s.chatId } : {}),
    ...(() => {
      const labels = hub.allowanceLabels(s.id).slice(0, 20).map((l) => scrubPaths(cap(l, 120), s.projectRoot));
      return labels.length ? { allowances: labels } : {};
    })(),
  };
}

function scrubSteps(steps: RemoteToolStep[], root: string): RemoteToolStep[] {
  return steps.map((st) => ({ ...st, detail: scrubPaths(st.detail, root) }));
}

/** Where the text after a turn's last tool call starts (in the text its `text` events add up to). */
export function answerStart(events: ReadonlyArray<{ type: string; content?: unknown }> | undefined): number | undefined {
  let len = 0;
  let at: number | undefined;
  for (const e of events ?? []) {
    if (e.type === "text") len += String(e.content ?? "").length;
    else if (e.type === "tool_call") at = len;
  }
  return at;
}

/**
 * `answerAt` for text as the phone gets it (paths scrubbed, maybe capped): found by the answer's
 * own scrubbed text at the end; left out when a cap cut into the answer.
 */
function answerAtIn(shown: string, raw: string, at: number | undefined, root: string): { answerAt?: number } {
  if (at === undefined || at > raw.length) return {};
  const answer = scrubPaths(raw.slice(at), root);
  return shown.endsWith(answer) ? { answerAt: shown.length - answer.length } : {};
}

function messageOf(e: TranscriptEntry, root: string, pendingIds: ReadonlySet<string>, chars: number): RemoteMessage {
  const m = baseMessageOf(e, root, pendingIds, chars);
  return e.role === "assistant" ? { ...m, ...answerAtIn(m.content, e.content ?? "", answerStart(e.events as never), root) } : m;
}

function baseMessageOf(e: TranscriptEntry, root: string, pendingIds: ReadonlySet<string>, chars: number): RemoteMessage {
  const steps = e.events ? scrubSteps(toolSteps(e.events as never, pendingIds), root) : [];
  return capMessage({
    id: e.id,
    role: e.role,
    content: scrubPaths(e.content ?? "", root),
    at: e.at,
    ...(e.by ? { by: e.by } : {}),
    ...(e.turnId ? { turnId: e.turnId } : {}),
    ...(e.changedFiles?.length ? { changedFiles: e.changedFiles.slice(0, MAX_CHANGED_FILES).map((f) => scrubPaths(f, root)) } : {}),
    ...(e.undone ? { undone: true } : {}),
    ...(e.plan ? { plan: true } : {}),
    ...(steps.length ? { steps } : {}),
  }, chars);
}

const ON_MAC = "This one runs outside what the phone may approve. Approve it on the Mac.";

function pendingOf(p: { id: string; tool: string; args: Record<string, unknown>; allowSession?: string }, root: string, mayApprove = true): RemotePendingApproval {
  const out = pendingCard(p, root, mayApprove);
  return out.approvable && p.allowSession ? { ...out, allowSession: scrubPaths(cap(p.allowSession, 160), root) } : out;
}

function pendingCard(p: { id: string; tool: string; args: Record<string, unknown> }, root: string, mayApprove: boolean): RemotePendingApproval {
  if (!mayApprove) {
    const command = p.tool === "run_shell" && typeof p.args.command === "string" ? { command: scrubPaths(Buffer.from(p.args.command).subarray(0, MAX_APPROVABLE_COMMAND_BYTES).toString("utf8"), root) } : {};
    return { callId: p.id, tool: p.tool, detail: scrubPaths(toolCallDetail(p.tool, p.args), root), ...command, approvable: false, message: ON_MAC };
  }
  if (p.tool === "run_shell") {
    const command = typeof p.args.command === "string" ? p.args.command : "";
    const bytes = Buffer.from(command);
    if (bytes.length > MAX_APPROVABLE_COMMAND_BYTES) {
      return {
        callId: p.id, tool: p.tool, detail: scrubPaths(toolCallDetail(p.tool, p.args), root),
        command: scrubPaths(bytes.subarray(0, MAX_APPROVABLE_COMMAND_BYTES).toString("utf8"), root),
        approvable: false, message: "This command is too long to check on the phone. Approve it on the Mac.",
      };
    }
    return { callId: p.id, tool: p.tool, detail: scrubPaths(toolCallDetail(p.tool, p.args), root), command: scrubPaths(command, root), approvable: true };
  }
  return { callId: p.id, tool: p.tool, detail: scrubPaths(toolCallDetail(p.tool, p.args), root), approvable: true };
}

function tooLongToApprove(p: { tool: string; args: Record<string, unknown> }): boolean {
  return p.tool === "run_shell" && Buffer.byteLength(typeof p.args.command === "string" ? p.args.command : "") > MAX_APPROVABLE_COMMAND_BYTES;
}

/** A helper's transcript lines a snapshot carries (the newest). */
const TASK_LOG_LINES = 12;

function scrubTask(t: BackgroundTask, root: string): BackgroundTask {
  return { ...t, title: scrubPaths(t.title, root) };
}

export function remoteSessionSnapshot(hub: SessionHub, s: SessionData, salt: string): RemoteSessionSnapshot {
  const snap = hub.snapshot(s.id);
  const root = s.projectRoot;
  const pendingIds = new Set(snap.pending.map((p) => p.id));
  const build = (keep: number, chars: number): RemoteSessionSnapshot => ({
    session: summaryOf(hub, s, salt),
    seq: snap.seq,
    running: snap.running
      ? (() => {
          const text = scrubPaths(cap(snap.running.text, chars * 2), root);
          const steps = scrubSteps(toolSteps(snap.running.events as never, pendingIds), root);
          return { turnId: snap.running.turnId, text, steps, ...answerAtIn(text, snap.running.text, answerStart(snap.running.events as never), root) };
        })()
      : null,
    pending: snap.pending.map((p) => pendingOf(p, root, hub.remoteMayApprove(s.id, p.id))),
    queue: snap.queue.map((q) => ({ id: q.id, text: scrubPaths(cap(q.text, 2_000), root), by: q.by, ...(q.label ? { label: q.label.slice(0, 80) } : {}), at: q.at })),
    tail: keep ? s.transcript.slice(-keep).map((e) => messageOf(e, root, pendingIds, chars)) : [],
    tasks: snap.tasks.map((t) => (t.kind === "agent" ? { ...scrubTask(t, root), log: hub.task(s.id, t.id).log.slice(-TASK_LOG_LINES).map((l) => ({ at: l.at, text: scrubPaths(cap(l.text, 300), root) })) } : scrubTask(t, root))),
    now: Date.now(),
  });
  for (const [keep, chars] of [[SNAPSHOT_TAIL_MESSAGES, SNAPSHOT_MESSAGE_CHARS], [6, 2_000], [3, 1_000], [1, 500], [0, 200]] as const) {
    const out = build(keep, chars);
    if (Buffer.byteLength(JSON.stringify(out)) <= MAX_RESULT_BYTES || keep === 0) return out;
  }
  return build(0, 200);
}

/** The phone's overview: the trusted projects and the sessions `account` may see. */
export function codeRemoteSnapshot(hub: SessionHub, account: string, salt: string, branch?: (root: string) => string | null, now = Date.now(), gitInfo?: (root: string) => ProjectGitInfo | null): CodeRemoteSnapshot {
  const projects = listTrustedProjects(salt, branch, gitInfo).slice(0, 200);
  let sessions = visible(hub, account).slice(0, MAX_REMOTE_SESSIONS).map((s) => summaryOf(hub, s, salt));
  const size = () => Buffer.byteLength(JSON.stringify({ projects, sessions }));
  while (sessions.length && size() > MAX_SNAPSHOT_BYTES) sessions = sessions.slice(0, -1);
  return { v: 1, generatedAtMs: now, projects, sessions };
}

// ---- The account's copy (session-account-sync.ts) ----

/** Messages a session's account copy holds at most (the portal's SYNC_CONVERSATION_MAX_MESSAGES). */
export const ACCOUNT_COPY_MAX_MESSAGES = 5_000;
/** Longest message the account copy takes (the portal's SYNC_MESSAGE_MAX_CHARS). */
export const ACCOUNT_COPY_MESSAGE_CHARS = 200_000;

export interface AccountTranscript {
  session: { id: string; title: string; model: string; mode: SessionData["mode"]; projectName: string; branch: string | null; origin: ClientKind; createdAt: number; updatedAt: number };
  /** Oldest first, the newest ACCOUNT_COPY_MAX_MESSAGES; paths kept on the Mac as in every remote answer. */
  messages: RemoteMessage[];
}

/**
 * A session's whole transcript for its account copy (owner, 2026-12-02: Code sessions are account
 * items, in the cloud and not on the machine alone). The sessions the account sees from its phone
 * without a desktop chat (a desktop chat's account copy is the chat itself, synced by the app).
 */
export function accountTranscript(hub: SessionHub, account: string, sessionId: string): AccountTranscript | null {
  const s = visible(hub, account).find((x) => x.id === sessionId);
  if (!s || s.chatId) return null;
  const root = s.projectRoot;
  const pendingIds = new Set(hub.snapshot(s.id).pending.map((p) => p.id));
  return {
    session: { id: s.id, title: scrubPaths(cap(s.title, 120), root), model: modelIdOf(s), mode: s.mode, projectName: projectName(root), branch: s.branch, origin: s.origin, createdAt: s.createdAt, updatedAt: s.updatedAt },
    messages: s.transcript.slice(-ACCOUNT_COPY_MAX_MESSAGES).map((e) => messageOf(e, root, pendingIds, ACCOUNT_COPY_MESSAGE_CHARS)),
  };
}

/** Keeps a read's data within MAX_RESULT_BYTES (drops the oldest items first). */
function fitList<T>(items: T[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  let list = items;
  while (list.length > 1 && Buffer.byteLength(JSON.stringify({ items: list, ...extra })) > MAX_RESULT_BYTES) list = list.slice(1);
  return { items: list, ...extra, ...(list.length < items.length ? { truncated: true } : {}) };
}

// ---- Commands ----

const account = z.string().min(1).max(160);
const sessionId = z.string().uuid();
const turnId = z.string().uuid();
// "full" is refused when a session is created (turn it on in the session, with a confirm).
const remoteMode = z.enum(["ask", "auto-edits", "plan", "auto", "full"]);
/** Which app sent it, set by the portal (for the transcript note and the audit; never a permission). */
const via = z.enum(["web", "iphone"]);
const model = z.string().min(1).max(200);
/** The portal's signed step-up assertion (src/common/code-step-up-assertion.ts). */
const stepUp = z.string().min(16).max(2048).optional();

/** Every command, flat: { requestedBy, action, ...args }. Strict: no field the action doesn't name (no paths, ever). */
export const codeRemoteCommandSchema = z.discriminatedUnion("action", [
  z.object({ requestedBy: account, action: z.literal("projects") }).strict(),
  z.object({ requestedBy: account, action: z.literal("sessions") }).strict(),
  z.object({ requestedBy: account, action: z.literal("snapshot"), sessionId }).strict(),
  z.object({ requestedBy: account, action: z.literal("changes"), sessionId, turnId }).strict(),
  z.object({ requestedBy: account, action: z.literal("messages"), sessionId, beforeId: z.string().uuid().optional(), limit: z.number().int().min(1).max(MAX_PAGE_MESSAGES).optional() }).strict(),
  // No projectId: the session gets a scratch folder of its own (new-project.ts createScratchProject).
  z.object({ requestedBy: account, action: z.literal("create"), projectId: z.string().regex(/^[0-9a-f]{16}$/).optional(), title: z.string().max(120).optional(), model: model.optional(), mode: remoteMode.default("ask") }).strict(),
  z.object({ requestedBy: account, action: z.literal("message"), sessionId, text: z.string().min(1).max(32_000), attachments: codeImagesSchema.optional(), model: codeTurnModelSchema.optional(), again: z.literal(true).optional(), stepUp }).strict(),
  z.object({ requestedBy: account, action: z.literal("approve"), sessionId, callId: z.string().min(1).max(200), approved: z.boolean(), scope: z.enum(["once", "session"]).optional(), via: via.optional(), stepUp }).strict(),
  z.object({ requestedBy: account, action: z.literal("cancel"), sessionId }).strict(),
  z.object({ requestedBy: account, action: z.literal("undo"), sessionId, turnId: turnId.optional() }).strict(),
  z.object({ requestedBy: account, action: z.literal("plan"), sessionId, mode: z.enum(["ask", "auto-edits"]).default("auto-edits") }).strict(),
  z.object({ requestedBy: account, action: z.literal("settings"), sessionId, title: z.string().max(120).optional(), model: model.optional(), mode: remoteMode.optional(), confirmFull: z.literal(true).optional(), via: via.optional(), stepUp }).strict(),
  z.object({ requestedBy: account, action: z.literal("unqueue"), sessionId, queuedId: z.string().uuid() }).strict(),
  z.object({ requestedBy: account, action: z.literal("stop_task"), sessionId, taskId: codeTaskIdSchema }).strict(),
  z.object({ requestedBy: account, action: z.literal("update_checkout"), sessionId }).strict(),
  z.object({ requestedBy: account, action: z.literal("restore_changes"), sessionId }).strict(),
  runStepCommandSchema,
]);
export type CodeRemoteCommand = z.infer<typeof codeRemoteCommandSchema>;

export interface CodeRemoteOutcome {
  status: "done" | "refused" | "failed";
  error?: string;
  message?: string;
  data?: unknown;
}

/**
 * What the Mac itself checks before a remote command raises what a session may do (security audit
 * 2026-12-03, A2 and A5), whatever the portal decided:
 *   - remoteElevation: the owner's on-Mac switch "Allow Auto and Full access from the web and
 *     iPhone" (agent-settings.json `remoteElevation`, off by default). Without it the web and the
 *     iPhone can't switch a session to Auto or Full access, start one in Auto, or send a message to
 *     a session that is in Full access. The limited modes work as before.
 *   - keys: the portal's public step-up keys (from the app relay's sync). Switching to Full access
 *     and every message to a session in Full access also need the portal's signed step-up assertion
 *     for that account, session and message (src/common/code-step-up-assertion.ts).
 */
export interface CodeRemoteElevation {
  remoteElevation: () => boolean;
  keys: () => KeyObject[];
  /**
   * "Code from your phone" as the app's own relay honours it (agent-settings-file.ts codeControls):
   * read for what the desktop app applies from the end-to-end encrypted inbox (POST
   * /v1/ide/code/remote/e2e-inbox), which reaches this Mac without the relay. Unset: "on".
   */
  codeControls?: () => "off" | "view" | "on";
}
let elevation: CodeRemoteElevation = { remoteElevation: () => false, keys: () => [] };
const nonces = new NonceOnce();
/** Set by the provider (and by tests). */
export function setCodeRemoteElevation(e: CodeRemoteElevation): void {
  elevation = e;
}
function remoteElevationNow(): boolean {
  try {
    return elevation.remoteElevation();
  } catch {
    return false;
  }
}

const ELEVATION_OFF: CodeRemoteOutcome = { status: "refused", error: "remote_elevation_off", message: "Auto and Full access from the web and iPhone are off on this Mac. Turn them on in the EdgeCoder app on the Mac: Settings > General." };
const STEP_UP_ON_MAC: CodeRemoteOutcome = { status: "refused", error: "step_up_required", message: "This Mac needs you to confirm it's you (passkey or authenticator code) for Full access. Confirm it and send again." };

/**
 * The Mac's own check (see CodeRemoteElevation); null: go ahead. `cmd` is already parsed and its
 * account is this Mac's.
 */
export function remoteElevationRefusal(hub: SessionHub, cmd: CodeRemoteCommand, nowMs = Date.now()): CodeRemoteOutcome | null {
  if (cmd.action === "create") return cmd.mode === "auto" && !remoteElevationNow() ? ELEVATION_OFF : null;
  if (cmd.action !== "settings" && cmd.action !== "message") return null;
  const s = visible(hub, cmd.requestedBy).find((x) => x.id === cmd.sessionId);
  if (!s) return null; // runCodeRemoteCommand answers no_such_session
  // Full access without the confirm gets its own answer (confirm_full) first.
  const raising = cmd.action === "settings" && cmd.mode !== undefined && cmd.mode !== s.mode && (cmd.mode === "auto" || (cmd.mode === "full" && cmd.confirmFull === true));
  const fullTurn = cmd.action === "message" && s.mode === "full";
  if (!raising && !fullTurn) return null;
  if (!remoteElevationNow()) return ELEVATION_OFF;
  if (cmd.action === "settings" && cmd.mode !== "full") return null;
  const args = cmd as unknown as Record<string, unknown>;
  const v = verifyCodeStepUp(cmd.stepUp, { accountId: cmd.requestedBy, sessionId: s.id, action: cmd.action, args }, { keys: elevation.keys(), nonces, nowMs });
  return v.ok ? null : { ...STEP_UP_ON_MAC, error: "step_up_required", message: `${STEP_UP_ON_MAC.message}${v.reason === "no_key" ? " (This Mac hasn't heard from the portal yet: try again in a moment.)" : ""}` };
}

export interface CodeRemoteDeps {
  /** A cloud bit's step on this computer (code-remote-step.ts): the project's "always" answers, read for its mode. */
  permissions?: RunStepDeps["permissions"];
  /** The EdgeCoder account signed in on this computer (null: unknown, so nothing from the phone runs). */
  account: () => Promise<string | null>;
  /** Each turn's file changes (the provider's CheckpointStore). */
  checkpoints: Pick<CheckpointStore, "changes">;
  /** This computer's salt for project ids (workspace-trust.ts loadOrCreateMachineSalt). */
  machineSalt: () => string;
  /** A folder's current branch (null outside git). */
  branch?: (root: string) => string | null;
  /** A folder's GitHub origin, commits not on any remote and uncommitted changes (cloud workspaces; cached by the caller). */
  gitInfo?: (root: string) => ProjectGitInfo | null;
}

const FULL_ON_CREATE: CodeRemoteOutcome = { status: "refused", error: "full_after_create", message: "Start the session first, then turn on Full access in it (it asks you to confirm)." };
const CONFIRM_FULL: CodeRemoteOutcome = { status: "refused", error: "confirm_full", message: "Full access runs every command without asking, except hard refusals. Confirm it to turn it on." };
const NOT_OWNER: CodeRemoteOutcome = { status: "refused", error: "not_owner", message: "Only the session's owner can do that." };
const NO_SESSION: CodeRemoteOutcome = { status: "refused", error: "no_such_session", message: "No such session on this Mac." };

/** The phone's (or the web page's) client: every write from it is labelled and judged as remote (sessions.ts). */
export function phoneClient(accountId: string, from: "web" | "iphone" = "iphone"): ClientRef {
  return from === "web" ? { clientId: "remote-web", kind: "remote", label: "the web", accountId } : { clientId: "remote-phone", kind: "remote", label: "iPhone", accountId };
}

const MODE_NAMES: Record<string, string> = { ask: "Manual", "auto-edits": "Accept edits", plan: "Plan", auto: "Auto", full: "Full access" };

/** Carries out one command from `requestedBy` (already checked to be this Mac's account). */
export function runCodeRemoteCommand(hub: SessionHub, cmd: CodeRemoteCommand, deps: Omit<CodeRemoteDeps, "account">): CodeRemoteOutcome {
  const salt = deps.machineSalt();
  const by = cmd.requestedBy;
  const client = phoneClient(by, "via" in cmd && cmd.via ? cmd.via : "iphone");
  try {
    if (cmd.action === "projects") return { status: "done", data: { projects: listTrustedProjects(salt, deps.branch) } };
    if (cmd.action === "sessions") return { status: "done", data: { sessions: visible(hub, by).slice(0, MAX_REMOTE_SESSIONS).map((s) => summaryOf(hub, s, salt)) } };
    if (cmd.action === "create") return createSession(hub, cmd, salt, client);
    // A cloud bit's step is async (registerCodeRemoteRoutes runs it, code-remote-step.ts).
    if (cmd.action === "run_step") return { status: "refused", error: "invalid_request" };
    // Every other action names a session the account may see.
    const s = visible(hub, by).find((x) => x.id === cmd.sessionId);
    if (!s) return NO_SESSION;
    const root = s.projectRoot;
    switch (cmd.action) {
      case "snapshot":
        return { status: "done", data: remoteSessionSnapshot(hub, s, salt) };
      case "changes": {
        const running = hub.snapshot(s.id).running?.turnId === cmd.turnId;
        if (!running && !s.transcript.some((e) => e.turnId === cmd.turnId)) return { status: "refused", error: "no_such_turn" };
        const changes = deps.checkpoints.changes(cmd.turnId);
        if (!changes) return { status: "refused", error: "checkpoint_gone", message: "That turn's checkpoint is gone (the provider restarted)." };
        const files = changes.slice(0, MAX_CHANGED_FILES).map((c) => ({
          path: scrubPaths(c.path, root),
          before: c.before === null ? null : cap(c.before, MAX_CHANGE_FILE_CHARS),
          after: c.after === null ? null : cap(c.after, MAX_CHANGE_FILE_CHARS),
          ...((c.before?.length ?? 0) > MAX_CHANGE_FILE_CHARS || (c.after?.length ?? 0) > MAX_CHANGE_FILE_CHARS ? { cut: true } : {}),
        }));
        return { status: "done", data: fitList(files, { total: changes.length }) };
      }
      case "messages": {
        const all = s.transcript;
        const cut = cmd.beforeId === undefined ? -1 : all.findIndex((m) => m.id === cmd.beforeId);
        const older = cut >= 0 ? all.slice(0, cut) : cmd.beforeId === undefined ? all : [];
        const page = older.slice(-(cmd.limit ?? 20));
        const pendingIds = new Set(hub.snapshot(s.id).pending.map((p) => p.id));
        return { status: "done", data: fitList(page.map((m) => messageOf(m, root, pendingIds, PAGE_MESSAGE_CHARS)), { more: older.length > page.length, total: all.length }) };
      }
      case "message": {
        // `again` ("Try with <fallback>"): the last message in full (the client's copy may be cut short or
        // have its paths scrubbed). `model`: this turn only on that network model; the session keeps its own (sessions.ts send).
        const last = cmd.again ? [...s.transcript].reverse().find((e) => e.role === "user" && !!e.content?.trim())?.content : undefined;
        const r = hub.send(s.id, last ?? (cmd.attachments?.length ? withImages(cmd.text, root, cmd.attachments) : cmd.text), client, cmd.model ? { model: cmd.model } : {});
        return { status: "done", data: { turnId: r.turnId, ...(r.queued ? { queuedId: r.queued.id } : {}) } };
      }
      case "approve": {
        const p = hub.snapshot(s.id).pending.find((x) => x.id === cmd.callId);
        if (!p) return { status: "refused", error: "no_pending_approval", message: "That approval was already answered or the turn ended." };
        if (cmd.approved && tooLongToApprove(p)) return { status: "refused", error: "approve_on_mac", message: "This command is too long to check on the phone. Approve it on the Mac." };
        if (cmd.approved && !hub.remoteMayApprove(s.id, p.id)) return { status: "refused", error: "approve_on_mac", message: ON_MAC };
        // The phone never answers "always" (SessionHub ignores it for remote clients); the owner may
        // answer "Allow for this session" (kept in memory for this session only).
        const forSession = cmd.approved && cmd.scope === "session";
        if (forSession && !hub.isOwner(s, client)) return NOT_OWNER;
        return hub.approve(s.id, cmd.callId, cmd.approved, client, false, false, forSession) ? { status: "done" } : { status: "refused", error: "no_pending_approval" };
      }
      case "cancel":
        return { status: "done", data: { cancelled: hub.cancel(s.id, client) } };
      case "undo": {
        const r = hub.undo(s.id, client, cmd.turnId);
        return { status: "done", data: { turnId: r.turnId, reverted: r.reverted.slice(0, MAX_CHANGED_FILES).map((f) => scrubPaths(f, root)) } };
      }
      case "plan":
        return { status: "done", data: hub.approvePlan(s.id, client, cmd.mode) };
      case "settings": {
        const switching = cmd.mode !== undefined && cmd.mode !== s.mode;
        // Auto and Full access: the session's owner only (every request here is, checked again); Full access with a confirm.
        if (switching && (cmd.mode === "auto" || cmd.mode === "full") && !hub.isOwner(s, client)) return NOT_OWNER;
        if (switching && cmd.mode === "full" && cmd.confirmFull !== true) return CONFIRM_FULL;
        hub.update(s.id, { ...(cmd.title !== undefined ? { title: cmd.title } : {}), ...(cmd.model ? { model: cmd.model } : {}), ...(cmd.mode ? { mode: cmd.mode } : {}) }, client, { confirmFull: cmd.confirmFull === true });
        // The audit: who, when and from which app, in the session itself (every client sees it).
        if (switching) hub.recordNote(s.id, { content: `Mode set to ${MODE_NAMES[cmd.mode!]} from ${client.label} by ${by} at ${new Date().toISOString()}` });
        return { status: "done", data: { session: summaryOf(hub, hub.peek(s.id) ?? s, salt) } };
      }
      case "unqueue":
        return { status: "done", data: { removed: hub.unqueue(s.id, cmd.queuedId, client) } };
      case "stop_task": {
        // The same right as stopping the turn: any client that may see the session.
        const r = hub.stopTask(s.id, cmd.taskId, client);
        return { status: "done", data: { stopped: r.stopped, task: scrubTask(r.task, root) } };
      }
    }
    return { status: "refused", error: "invalid_request" };
  } catch (err) {
    if (err instanceof SessionError) {
      if (err.code === "not_found") return NO_SESSION;
      return { status: "refused", error: err.code, message: scrubPaths(err.message, "").slice(0, 300) };
    }
    return { status: "failed", error: "session_error", message: scrubPaths(String((err as Error)?.message ?? err), "").slice(0, 300) };
  }
}

/**
 * Images sent with a message from the web: saved into the project's `.edgecoder/attachments/` (ignored
 * by git) the way the desktop app saves a bot's attachments, and named in the message with where
 * each was saved ("[Attached: shot.png]" and a line per image), so the agent can find them.
 */
function withImages(text: string, root: string, images: CodeImage[]): string {
  const saved = saveAttachments(root, images.map((i) => ({ kind: "image" as const, name: i.name, mediaType: i.mediaType, size: base64Bytes(i.data), data: i.data })));
  return `${text}\n\n${attachedLine(saved)}\n${savedAttachmentsText(root, saved, false)}`;
}

/** "create": a session in a trusted folder named by its projectId (none: a new scratch folder), owned by the phone's account. */
function createSession(hub: SessionHub, cmd: Extract<CodeRemoteCommand, { action: "create" }>, salt: string, client: ClientRef): CodeRemoteOutcome {
  if (cmd.mode === "full") return FULL_ON_CREATE;
  if (!cmd.projectId) {
    // Start now, no project: a fresh scratch folder the phone may reach (never trusted for its tooling).
    let root: string;
    try {
      root = createScratchProject();
    } catch {
      return { status: "refused", error: "scratch_failed", message: "Couldn't make a scratch folder on this Mac." };
    }
    markCodeProject(root);
    const s = hub.create({ projectRoot: root, ...(cmd.title ? { title: cmd.title } : {}), ...(cmd.model ? { model: cmd.model } : {}), mode: cmd.mode, client, ownerAccount: client.accountId });
    hub.publish(s.id, true, client);
    hub.recordNote(s.id, { content: "Started from iPhone in a new scratch folder" });
    return { status: "done", data: { sessionId: s.id, projectId: projectIdOf(root, salt), scratch: true } };
  }
  // The id is looked up over the trusted list as it is now, then trust and the folder are checked
  // again right before use (the list may have changed since the phone fetched it).
  const root = trustedRootForId(cmd.projectId, salt);
  if (!root) return { status: "refused", error: "no_such_project", message: "That project isn't trusted on this Mac." };
  let isDir = false;
  try {
    isDir = statSync(root).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isProjectOpenToPhone(root) || !isDir) return { status: "refused", error: "no_such_project", message: "That project isn't trusted on this Mac." };
  const s = hub.create({ projectRoot: root, ...(cmd.title ? { title: cmd.title } : {}), ...(cmd.model ? { model: cmd.model } : {}), mode: cmd.mode, client, ownerAccount: client.accountId });
  hub.publish(s.id, true, client);
  hub.recordNote(s.id, { content: "Started from iPhone" });
  return { status: "done", data: { sessionId: s.id, projectId: cmd.projectId } };
}

// ---- The end-to-end encrypted inbox (#818) ----

/**
 * What the desktop app applies from GET /portal/api/code/e2e-inbox: messages (one turn) or a new title
 * sent sealed from the web or iPhone while this Mac was away. The app opened them (the provider has no
 * key); the sealed originals come along so the Mac can check the portal's step-up for each.
 */
const e2eInboxSchema = z.union([
  z.object({
    requestedBy: account,
    sessionId,
    text: z.string().min(1).max(32_000),
    // Only what a device sealed under a chat key runs on this Mac: never a cloud turn's key (t_…, `w`)
    // or a web turn's (w_…, `pw`), which the portal can make (docs/chat-e2e.md "Web turns").
    sealed: z.array(z.object({ messageId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/), envelope: z.record(z.string(), z.unknown()).refine(sealedByDevice, { message: "not_sealed_by_a_device" }), stepUp }).strict()).min(1).max(100),
  }).strict(),
  z.object({ requestedBy: account, sessionId, title: z.string().min(1).max(120) }).strict(),
]);
export type CodeE2EInboxRequest = z.infer<typeof e2eInboxSchema>;

/** Sealed by a device under a chat key (desktop session-e2e-sync.ts sealedByDevice). */
function sealedByDevice(env: Record<string, unknown>): boolean {
  return typeof env.kid === "string" && !env.kid.startsWith("t_") && !env.kid.startsWith("w_") && env.w === undefined && env.pw === undefined;
}

/**
 * A refusal; `dropped`: the waiting messages won't run (the session says so) and the desktop app
 * clears them on the portal. Not dropped (this Mac has no step-up key yet): tried again next pass.
 */
type InboxRefusal = CodeRemoteOutcome & { dropped: boolean };

function inboxNotRun(hub: SessionHub, s: SessionData, count: number, why: string): void {
  hub.recordNote(s.id, { content: `${count} message${count === 1 ? "" : "s"} sent from the web or iPhone while this Mac was away ${count === 1 ? "wasn't" : "weren't"} run: ${why} Send ${count === 1 ? "it" : "them"} again.` });
}

/**
 * The same checks every other remote message gets on this Mac (security integration 2026-12):
 * "Code from your phone" (off or View only: nothing runs), and for a session in Full access the
 * on-Mac switch and the portal's signed step-up, here bound to each sealed message (its id and the
 * hash of its envelope) because the portal never saw the text. null: go ahead.
 */
export function e2eInboxRefusal(hub: SessionHub, req: CodeE2EInboxRequest, nowMs = Date.now()): InboxRefusal | null {
  const s = visible(hub, req.requestedBy).find((x) => x.id === req.sessionId);
  if (!s) return null; // runCodeRemoteCommand answers no_such_session
  const count = "sealed" in req ? req.sealed.length : 0;
  let controls: "off" | "view" | "on" = "on";
  try {
    controls = elevation.codeControls?.() ?? "on";
  } catch {
    controls = "off";
  }
  if (controls !== "on") {
    if (count) inboxNotRun(hub, s, count, controls === "off" ? "Code from your phone is off on this Mac." : "this Mac shows its Code sessions to your phone read-only.");
    return { status: "refused", error: controls === "off" ? "relay_off" : "view_only", message: controls === "off" ? "Code from your phone is off on this Mac." : "This Mac shows its Code sessions read-only.", dropped: true };
  }
  if (!("sealed" in req) || s.mode !== "full") return null;
  if (!remoteElevationNow()) {
    inboxNotRun(hub, s, count, "the session is in Full access and Auto and Full access from the web and iPhone are off on this Mac.");
    return { ...ELEVATION_OFF, dropped: true };
  }
  const keys = elevation.keys();
  // Every waiting message needs its own assertion (each was confirmed when it was sent); the nonces
  // are taken only once all of them passed, so one bad message doesn't spend the others'.
  const taken: Array<{ nonce: string; exp: number }> = [];
  for (const m of req.sealed) {
    const v = verifyCodeStepUp(m.stepUp, { accountId: req.requestedBy, sessionId: s.id, action: "message", args: { e2e: { messageId: m.messageId, cipherHash: sealedMessageHash(m.envelope) } } }, { keys, nonces, nowMs, consume: false });
    if (v.ok) {
      if (taken.some((t) => t.nonce === v.payload.nonce)) return { ...STEP_UP_ON_MAC, dropped: true };
      taken.push({ nonce: v.payload.nonce, exp: v.payload.exp });
      continue;
    }
    if (v.reason === "no_key") return { ...STEP_UP_ON_MAC, message: `${STEP_UP_ON_MAC.message} (This Mac hasn't heard from the portal yet.)`, dropped: false };
    inboxNotRun(hub, s, count, "the session is in Full access, and a message sent to it needs you to confirm it's you (passkey or authenticator code) when you send it.");
    return { ...STEP_UP_ON_MAC, dropped: true };
  }
  for (const t of taken) if (!nonces.take(t.nonce, t.exp, nowMs)) return { ...STEP_UP_ON_MAC, dropped: true };
  return null;
}

export function registerCodeRemoteRoutes(app: FastifyInstance, hub: SessionHub, deps: CodeRemoteDeps): void {
  app.get("/v1/ide/code/remote/snapshot", async (req, reply) => {
    const q = z.object({ account }).safeParse(req.query ?? {});
    if (!q.success) return reply.status(400).send({ status: "refused", error: "malformed" });
    const signedIn = await deps.account().catch(() => null);
    if (!signedIn || signedIn !== q.data.account) return reply.status(403).send({ status: "refused", error: "not_this_account", message: "The account signed in on this Mac didn't ask for this." });
    return codeRemoteSnapshot(hub, signedIn, deps.machineSalt(), deps.branch, Date.now(), deps.gitInfo);
  });
  // One session's whole transcript for the account's copy (the app relay's session sync; never relayed from the portal).
  app.get("/v1/ide/code/remote/transcript", async (req, reply) => {
    const q = z.object({ account, sessionId }).safeParse(req.query ?? {});
    if (!q.success) return reply.status(400).send({ status: "refused", error: "malformed" });
    const signedIn = await deps.account().catch(() => null);
    if (!signedIn || signedIn !== q.data.account) return reply.status(403).send({ status: "refused", error: "not_this_account", message: "The account signed in on this Mac didn't ask for this." });
    const t = accountTranscript(hub, signedIn, q.data.sessionId);
    return t ? reply.send(t) : reply.status(404).send({ status: "refused", error: "no_such_session" });
  });
  // What the desktop app applies from the end-to-end encrypted inbox: never reached by a relay (they post to /command).
  app.post("/v1/ide/code/remote/e2e-inbox", { bodyLimit: CODE_COMMAND_BODY_LIMIT }, async (req, reply) => {
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const requestedBy = typeof body.requestedBy === "string" ? body.requestedBy : "";
    const signedIn = await deps.account().catch(() => null);
    if (!signedIn || !requestedBy || signedIn !== requestedBy) return reply.status(403).send({ status: "refused", error: "not_this_account", message: "The account signed in on this Mac didn't ask for this." });
    const r = e2eInboxSchema.safeParse(body);
    if (!r.success) return reply.status(400).send({ status: "refused", error: "invalid_request", message: r.error.issues[0]?.message });
    const refused = e2eInboxRefusal(hub, r.data);
    if (refused) {
      req.log.warn({ error: refused.error, messages: "sealed" in r.data ? r.data.sealed.length : 0 }, "code_e2e_inbox_refused");
      return refused;
    }
    const cmd: CodeRemoteCommand = "sealed" in r.data
      ? { requestedBy, action: "message", sessionId: r.data.sessionId, text: r.data.text }
      : { requestedBy, action: "settings", sessionId: r.data.sessionId, title: r.data.title };
    return runCodeRemoteCommand(hub, cmd, deps);
  });
  // A message may carry images (CODE_COMMAND_BODY_LIMIT; each image is checked again by codeImagesSchema).
  app.post("/v1/ide/code/remote/command", { bodyLimit: CODE_COMMAND_BODY_LIMIT }, async (req, reply) => {
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    // Defense in depth: whoever relays this checked ownership; the Mac checks its own signed-in account first.
    const requestedBy = typeof body.requestedBy === "string" ? body.requestedBy : "";
    const signedIn = await deps.account().catch(() => null);
    if (!signedIn || !requestedBy || signedIn !== requestedBy) return reply.status(403).send({ status: "refused", error: "not_this_account", message: "The account signed in on this Mac didn't ask for this." });
    const cmd = codeRemoteCommandSchema.safeParse(body);
    if (!cmd.success) return reply.status(400).send({ status: "refused", error: "invalid_request", message: cmd.error.issues[0]?.message });
    const elevated = remoteElevationRefusal(hub, cmd.data);
    if (elevated) {
      req.log.warn({ action: cmd.data.action, error: elevated.error }, "code_remote_elevation_refused");
      return elevated;
    }
    if (cmd.data.action === "update_checkout" || cmd.data.action === "restore_changes") return runCheckoutCommand(hub, cmd.data, deps.machineSalt);
    if (cmd.data.action === "run_step") return runRemoteStep(cmd.data, { machineSalt: deps.machineSalt, scrub: scrubPaths, permissions: deps.permissions, branch: deps.branch, log: (m) => req.log.info(m) });
    return runCodeRemoteCommand(hub, cmd.data, deps);
  });
}

/** Bundles of session checkpoints (session-checkpoints.ts): set by the provider (setRemoteSessionBundles). */
let sessionBundles: string | null = null;
export function setRemoteSessionBundles(dir: string | null): void {
  sessionBundles = dir;
}

/** The summary's checkout line and lost files, from the last checks (each refreshes in the background). */
function checkoutSummary(s: SessionData, bundles: string | null): Pick<RemoteSessionSummary, "checkout" | "lostFiles"> {
  const f = peekFreshness(s.projectRoot);
  const blocker = f ? updateBlocker(f, { otherTurns: turnsIn(s.projectRoot) > 0 }) : null;
  // Only sessions whose turns changed files can have lost them.
  const lost = s.transcript.some((e) => e.changedFiles?.length) ? peekLostFiles(s.projectRoot, s.chatId ?? s.id, bundles) : 0;
  return {
    ...(f?.base && f.behind > 0 ? { checkout: { behind: f.behind, base: cap(f.base, 200), ...(blocker ? { blocker: scrubPaths(cap(blocker, 200), s.projectRoot) } : {}) } } : {}),
    ...(lost > 0 ? { lostFiles: lost } : {}),
  };
}

/** "update_checkout" (fast-forward only, refused when it isn't safe) and "restore_changes" from the phone or web. */
export async function runCheckoutCommand(hub: SessionHub, cmd: Extract<CodeRemoteCommand, { action: "update_checkout" | "restore_changes" }>, machineSalt: () => string): Promise<CodeRemoteOutcome> {
  const s = visible(hub, cmd.requestedBy).find((x) => x.id === cmd.sessionId);
  if (!s) return NO_SESSION;
  const root = s.projectRoot;
  if (hub.snapshot(s.id).running) return { status: "refused", error: "busy", message: "Wait for the reply to finish first." };
  try {
    if (cmd.action === "update_checkout") {
      await checkFreshness(root);
      const r = await fastForward(root, { otherTurns: turnsIn(root) > 0 });
      if (r.commits > 0) hub.recordNote(s.id, { content: `Updated to ${r.base} (${r.commits.toLocaleString("en-US")} new commit${r.commits === 1 ? "" : "s"})` });
      return { status: "done", data: { ...r, session: summaryOf(hub, hub.peek(s.id) ?? s, machineSalt()) } };
    }
    const r = await restoreSessionCheckpoint(root, s.chatId ?? s.id, { bundleDir: sessionBundles });
    hub.recordNote(s.id, { content: `Restored the session's changes to ${r.restored.length} file${r.restored.length === 1 ? "" : "s"}` });
    return { status: "done", data: { restored: r.restored.slice(0, MAX_CHANGED_FILES).map((f) => scrubPaths(f, root)) } };
  } catch (err) {
    if (err instanceof CheckoutError || err instanceof SessionCheckpointError) return { status: "refused", error: cmd.action === "update_checkout" ? "not_updated" : "not_restored", message: scrubPaths(err.message, root).slice(0, 300) };
    return { status: "failed", error: "git_error", message: scrubPaths(String((err as Error)?.message ?? err), root).slice(0, 300) };
  }
}
