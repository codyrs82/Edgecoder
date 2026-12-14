// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Code from your phone, portal side (src/common/code-relay.ts has the whole chain; the coordinator's
 * half is src/swarm/coordinator/routes/code-relay.ts). The iOS app is written against this contract.
 *
 *   GET  /portal/api/code/machines               the signed-in account's machines, projects and sessions
 *   POST /portal/api/code/:agentId/commands      { action, ...args } -> 202 { commandId }
 *   GET  /portal/api/code/commands/:commandId    { status: pending|done|failed|expired, result?, error? }
 *
 * The account is always acct-<session user> (never from the request: account fields in a body are
 * dropped). The portal asks only about the user's enrolled agent nodes and refuses a command for any
 * other machine; each coordinator checks the agent's verified ownership row again before it shows a
 * snapshot or signs a command, and answers a command's state only to the account that sent it.
 * Every answer is no-store.
 *
 * The signed-in account is the identity (owner, 2026-12-01): a desktop app or terminal signed in to
 * this account is a machine "app-<deviceId>" here through its own relay (app-relay.ts), whatever
 * account its computer's hosting agent is enrolled to. Its commands are queued for it there and its
 * results read back by command id ("app-…"); a session it lists wins over a hosting agent's copy.
 *
 * Which app sent a command (`via`: "web" or "iphone", from the request's User-Agent: the iPhone app
 * is a CFNetwork client) is added here for the Mac's transcript note and the audit; a client's own
 * `via` is dropped. Auto / Full access and "Allow for this session" go only to a Mac whose session
 * summary says `remoteModes: true` (older Macs would refuse the whole command).
 *
 * Full access (any session) and the commands that make a Mac do something need a fresh step-up in
 * this session (code-step-up.ts): 403 { error: "step_up_required" } without one.
 */

import type { FastifyInstance, FastifyReply } from "fastify";
import { coordinatorRequest } from "../coordinator-request.js";
import { z } from "zod";
import { CODE_COMMAND_BODY_LIMIT, CODE_CONTROL_ACTIONS, codeControlRequestSchema, type CodeSnapshot } from "../../common/code-relay.js";
import { CLOUD_AGENT_ID, GITHUB_REPO_RE } from "../cloud-bots/types.js";
import { githubHttp, type GithubHttp } from "../cloud-bots/github.js";
import { sessionRunnerStatus, type RunnerStatus } from "../cloud-failover/logic.js";
import type { CodeFailover, CodeMachineLike } from "../cloud-workspaces/code-failover.js";
import { CLOUD_SESSIONS_AGENT_ID } from "../cloud-workspaces/logic.js";
import { fieldEnvelope, messageEnvelope } from "../chat-e2e.js";
import type { LocalSteps } from "../cloud-bots/local-steps.js";
import { appRelayFor, hostAgentsOf, isAppAgentId, type AppMachine, type AppRelay } from "../app-relay.js";
import { asksFullAccess, codeStepUpStrict, macCodeCommandNeedsStepUp, type CodeStepUpGate, type StepUpScope } from "../code-step-up.js";
import { signCodeStepUpFor } from "../code-step-up-signer.js";
import { sealedMessageHash } from "../../common/code-step-up-assertion.js";

export interface CodeRoutesDeps {
  PORTAL_SERVICE_TOKEN: string;
  EXTERNAL_HTTP_TIMEOUT_MS: number;
  discoverCoordinatorUrlsForPortal: () => Promise<string[]>;
  getCurrentUser: (req: { headers: Record<string, unknown> }) => Promise<{ userId: string } | null | undefined>;
  store: { listNodesByOwner(userId: string): Promise<Array<{ nodeId: string; nodeKind: string }>> } | null | undefined;
  /** Code sessions in a cloud workspace while their Mac is away (docs/cloud-workspaces.md, Phase 2). */
  codeFailover?: CodeFailover | null;
  /** Cloud bits' steps on a connected desktop (cloud-bots/local-steps.ts): sent as run_step over this relay. */
  localSteps?: LocalSteps | null;
  /** The account's GitHub access token (its GitHub connection), for the New session repository pickers. */
  githubToken?: (userId: string) => Promise<string | null>;
  /** Tests: GitHub's API without the network. */
  githubFetch?: typeof fetch;
  /** The step-up before Full access and Mac commands (code-step-up.ts); absent: not checked (tests of other things). */
  codeStepUp?: CodeStepUpGate | null;
  /** Tests: the clock (the slow-Mac read fallback). */
  now?: () => number;
}

/** A repository the New session picker offers (the account's GitHub connection can read it). */
export interface CloudRepoView {
  fullName: string;
  defaultBranch: string | null;
  private: boolean;
  pushedAtMs: number | null;
}

/** GitHub's /user/repos answer, checked and trimmed (newest push first, at most 100). */
export function cloudRepoList(raw: unknown, q = ""): CloudRepoView[] {
  const needle = q.trim().toLowerCase();
  return (Array.isArray(raw) ? raw : [])
    .filter((r): r is { full_name: string } => typeof r?.full_name === "string" && GITHUB_REPO_RE.test(r.full_name) && r.archived !== true)
    .map((r: any) => ({
      fullName: r.full_name as string,
      defaultBranch: typeof r.default_branch === "string" ? r.default_branch.slice(0, 255) : null,
      private: r.private === true,
      pushedAtMs: typeof r.pushed_at === "string" && Number.isFinite(Date.parse(r.pushed_at)) ? Date.parse(r.pushed_at) : null,
    }))
    .filter((r) => !needle || r.fullName.toLowerCase().includes(needle))
    .sort((a, b) => (b.pushedAtMs ?? 0) - (a.pushedAtMs ?? 0))
    .slice(0, 100);
}

interface CoordinatorCodeMachine {
  agentId: string;
  connected: boolean;
  snapshot: CodeSnapshot | null;
  reportedAtMs: number | null;
  lastSeenMs?: number | null;
}

export interface CodeMachineView {
  agentId: string;
  name: string;
  online: boolean;
  controls: "off" | "view" | "on";
  /** remote: the folder's GitHub origin (owner/repo); ahead/dirty: commits not on it and uncommitted changes (newer Macs). */
  projects: Array<{ projectId: string; name: string; parent: string; branch?: string; remote?: string; ahead?: number; dirty?: boolean }>;
  /** chatId: the desktop Code chat a session mirrors (its synced conversation); runner: the session's own status line. */
  sessions: Array<{ sessionId: string; projectId: string; title: string; status: "idle" | "running" | "waiting"; updatedAtMs: number; pendingApprovals: number; startedFrom: "phone" | "mac"; mode?: string; model?: string; chatId?: string; runner?: RunnerStatus }>;
  /** Where the sessions run: the hosted cloud machine, or one of the owner's computers. */
  hosting: "cloud" | "machine";
  updatedAtMs: number;
  /** The sessions' status line (docs/cloud-workspaces.md): never "offline". */
  runner: RunnerStatus;
}

const MAX_COORDINATORS = 8;
const agentIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/);
const commandIdSchema = z.string().min(8).max(64).regex(/^[A-Za-z0-9-]+$/);
/** Fields a client might send to name an account or its app: never used (the session and the request decide), so dropped. */
const ACCOUNT_FIELDS = ["accountId", "account", "userId", "requestedBy", "ownerAccountId", "via"];
const SESSION_MODES = new Set(["ask", "auto-edits", "plan", "auto", "full"]);
const GITHUB_REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

/** The app a request came from: the iPhone app talks through CFNetwork (its User-Agent says so); anything else is the web page. */
export function codeClientOf(headers: Record<string, unknown>): "web" | "iphone" {
  const ua = typeof headers["user-agent"] === "string" ? headers["user-agent"] : "";
  return /CFNetwork|EdgeCoderIOS/i.test(ua) ? "iphone" : "web";
}

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/** One machine as the phone sees it (a machine with no snapshot: controls "off", empty lists). */
export function codeMachineView(agentId: string, m: CoordinatorCodeMachine | undefined, nowMs = Date.now()): CodeMachineView {
  const s = m?.snapshot && typeof m.snapshot === "object" ? m.snapshot : null;
  const projects = (Array.isArray(s?.projects) ? s!.projects : [])
    .filter((p) => p && typeof p.projectId === "string")
    .map((p) => ({
      projectId: p.projectId,
      name: str(p.name, 255),
      parent: str(p.parent, 255),
      ...(typeof p.branch === "string" && p.branch ? { branch: p.branch.slice(0, 255) } : {}),
      ...(typeof p.remote === "string" && GITHUB_REMOTE_RE.test(p.remote) ? { remote: p.remote } : {}),
      ...(typeof p.ahead === "number" && Number.isInteger(p.ahead) && p.ahead >= 0 ? { ahead: Math.min(p.ahead, 100_000) } : {}),
      ...(typeof p.dirty === "boolean" ? { dirty: p.dirty } : {}),
    }));
  const sessions = (Array.isArray(s?.sessions) ? s!.sessions : [])
    .filter((x) => x && typeof x.id === "string")
    .map((x) => {
      const pending = num(x.pending);
      return {
        sessionId: x.id,
        projectId: str(x.projectId, 64),
        title: str(x.title, 200),
        // Waiting on an approval wins over running (the turn is paused for the owner).
        status: (pending > 0 ? "waiting" : x.running === true ? "running" : "idle") as "idle" | "running" | "waiting",
        updatedAtMs: num(x.updatedAt),
        pendingApprovals: pending,
        startedFrom: (x.origin === "remote" ? "phone" : "mac") as "phone" | "mac",
        ...(typeof x.mode === "string" && SESSION_MODES.has(x.mode) ? { mode: x.mode } : {}),
        ...(typeof x.model === "string" && x.model ? { model: x.model.slice(0, 200) } : {}),
        ...(typeof x.chatId === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(x.chatId) ? { chatId: x.chatId } : {}),
      };
    });
  const name = str(s?.machineName, 80) || agentId;
  const online = !!m?.connected;
  const updatedAtMs = num(m?.reportedAtMs ?? s?.generatedAtMs ?? m?.lastSeenMs ?? 0);
  return {
    agentId,
    name,
    online,
    controls: s ? (s.controls === "on" ? "on" : "view") : "off",
    hosting: agentId === CLOUD_AGENT_ID || s?.hosting === "cloud" ? "cloud" : "machine",
    projects,
    sessions,
    updatedAtMs,
    runner: sessionRunnerStatus({ machineName: name, online, lastHeardMs: updatedAtMs || null, nowMs }),
  };
}

/** The account's cloud sessions as a "machine" card (they belong to no Mac). */
export function cloudMachineView(m: CodeMachineLike & { projects: Array<{ projectId: string; name: string; parent: string; branch?: string; remote?: string }> }, runners: Map<string, RunnerStatus>): CodeMachineView {
  return {
    agentId: CLOUD_SESSIONS_AGENT_ID,
    name: "Cloud",
    online: true,
    controls: "on",
    hosting: "cloud",
    projects: m.projects.map((p) => ({ projectId: p.projectId, name: p.name ?? "", parent: p.parent ?? "", ...(p.branch ? { branch: p.branch } : {}), ...(p.remote ? { remote: p.remote } : {}) })),
    sessions: m.sessions.map((s) => ({
      sessionId: s.sessionId, projectId: s.projectId, title: s.title, status: s.status as "idle" | "running" | "waiting", updatedAtMs: s.updatedAtMs, pendingApprovals: s.pendingApprovals,
      startedFrom: "phone" as const, ...(s.mode ? { mode: s.mode } : {}), ...(runners.get(s.sessionId) ? { runner: runners.get(s.sessionId)! } : {}),
    })),
    updatedAtMs: Date.now(),
    runner: { state: "cloud", text: "In the cloud", lastHeardMs: null, canMessage: true },
  };
}

/** One entry per machine from every coordinator's answer: the connected one wins (its view is the machine's current setting), else the latest report. */
export function mergeCodeMachines(answers: CoordinatorCodeMachine[][]): Map<string, CoordinatorCodeMachine> {
  const merged = new Map<string, CoordinatorCodeMachine>();
  for (const m of answers.flat()) {
    if (typeof m?.agentId !== "string") continue;
    const prev = merged.get(m.agentId);
    const better =
      !prev ||
      (m.connected && !prev.connected) ||
      (m.connected === prev.connected && ((m.snapshot && !prev.snapshot) || (!!m.snapshot === !!prev.snapshot && (m.reportedAtMs ?? 0) > (prev.reportedAtMs ?? 0))));
    if (better) merged.set(m.agentId, m);
  }
  return merged;
}

/** A session listed by a signed-in app and by a hosting agent (an older copy) is one row: the app's. */
export function oneRowPerSession(machines: CodeMachineView[]): CodeMachineView[] {
  const fromApps = new Set(machines.filter((m) => isAppAgentId(m.agentId)).flatMap((m) => m.sessions.map((s) => s.sessionId)));
  return machines.map((m) => (isAppAgentId(m.agentId) ? m : { ...m, sessions: m.sessions.filter((s) => !fromApps.has(s.sessionId)) }));
}

const COMMAND_STATUS: Record<string, "pending" | "done" | "failed" | "expired"> ={ sent: "pending", done: "done", refused: "failed", failed: "failed", expired: "expired" };

/** How far a sealed message's time may be from the portal's (its envelope binds it). */
const SEALED_CLOCK_SKEW_MS = 10 * 60_000;
const sealedMessageSchema = z.object({
  sessionId: z.string().uuid(),
  e2e: z.object({ messageId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/), createdAtMs: z.number().int().nonnegative(), envelope: messageEnvelope }).strict(),
  // Run it in the cloud (docs/chat-e2e.md "Cloud turns"): a one-time turn key, it wrapped under the
  // chat key, and the session's recent history opened on the device. Checked in full by e2e-turn.ts.
  cloud: z.object({ turnKid: z.string().max(32), turnKey: z.string().max(64), wrap: z.record(z.string(), z.unknown()), history: z.array(z.unknown()).min(1).max(40) }).strict().optional(),
  via: z.string().optional(),
}).strict();

/**
 * An end-to-end encrypted session's sealed command (docs/chat-e2e.md): a message (`e2e`, no `text`)
 * or a title (`e2eTitle`, a field envelope, instead of `title`). null: not one; "bad": malformed.
 * The envelope's time must be the message's time (it's in the AAD) and near the portal's clock.
 */
export function sealedCommand(action: unknown, args: Record<string, unknown>, nowMs: number): null | "bad" | { sessionId: string; message?: { messageId: string; createdAtMs: number; e2e: Record<string, unknown> }; cloud?: Record<string, unknown>; title?: Record<string, unknown> } {
  if (action === "message" && args.e2e !== undefined) {
    const r = sealedMessageSchema.safeParse(args);
    if (!r.success || r.data.e2e.envelope.t !== r.data.e2e.createdAtMs || Math.abs(r.data.e2e.createdAtMs - nowMs) > SEALED_CLOCK_SKEW_MS) return "bad";
    // A device's own message is sealed under the chat key, never a turn key (only the cloud's replies
    // and web turns are, and the portal seals those itself).
    if (r.data.e2e.envelope.w || r.data.e2e.envelope.pw || r.data.e2e.envelope.kid.startsWith("t_") || r.data.e2e.envelope.kid.startsWith("w_")) return "bad";
    return { sessionId: r.data.sessionId, message: { messageId: r.data.e2e.messageId, createdAtMs: r.data.e2e.createdAtMs, e2e: r.data.e2e.envelope }, ...(r.data.cloud ? { cloud: r.data.cloud } : {}) };
  }
  if (action === "settings" && args.e2eTitle !== undefined) {
    const t = fieldEnvelope.safeParse(args.e2eTitle);
    if (!t.success || args.title !== undefined || typeof args.sessionId !== "string") return "bad";
    return { sessionId: args.sessionId, title: t.data };
  }
  return null;
}

/**
 * A web turn (docs/chat-e2e.md "Web turns"; CODE_E2E_ANYWHERE): with the web's plain `text`, the
 * one-time key the web made (`w_…`) and the history it could read. Checked in full by e2e-turn.ts.
 */
const webTurnSchema = z.object({ turnKid: z.string().max(32), turnKey: z.string().max(64), history: z.array(z.unknown()).min(1).max(40).optional() }).strict();

/** A command for a Mac that's away (and that the cloud doesn't take): said at once, never a wait. */
export const AWAY_MESSAGE = "That computer is away; this can run once it's back online.";

/**
 * A read (snapshot, messages) sent to a connected Mac that hasn't answered in this long is answered
 * from the account's copy instead (owner, 2026-12-02: opening a session never waits on its Mac).
 */
export const MAC_READ_FALLBACK_MS = 3_000;
const MAX_RELAYED_READS = 5_000;

export function registerCodeRoutes(app: FastifyInstance, deps: CodeRoutesDeps): void {
  /** Reads sent to a connected Mac, by command id: the account's copy answers if the Mac is slow. */
  const relayedReads = new Map<string, { userId: string; agentId: string; sessionId: string; action: "snapshot" | "messages"; atMs: number }>();
  const nowMs = deps.now ?? Date.now;
  /**
   * The machine and session a read was sent for (by account and session), for a minute: the polls
   * that follow find the session here instead of asking every coordinator again (each up to
   * EXTERNAL_HTTP_TIMEOUT_MS) on every poll.
   */
  const readTargets = new Map<string, { atMs: number; machine: CodeMachineView; session: CodeMachineView["sessions"][number] }>();
  const READ_TARGET_MS = 60_000;
  function rememberTarget(userId: string, machine: CodeMachineView, sessionId: string): void {
    const session = machine.sessions.find((x) => x.sessionId === sessionId);
    if (!session) return;
    readTargets.set(`${userId}:${sessionId}`, { atMs: nowMs(), machine, session });
    if (readTargets.size > MAX_RELAYED_READS) readTargets.delete(readTargets.keys().next().value!);
  }
  function knownTarget(userId: string, sessionId: string): { machine: CodeMachineView; session: CodeMachineView["sessions"][number] } | null {
    const t = readTargets.get(`${userId}:${sessionId}`);
    return t && nowMs() - t.atMs < READ_TARGET_MS ? t : null;
  }
  /** A read that took long: where the time went, in the portal's log (owner, 2026-12-02: sessions open at once). */
  function slowRead(route: string, steps: Array<[string, number]>, startMs: number): void {
    const total = performance.now() - startMs;
    if (total < 1_000) return;
    app.log.warn({ route, totalMs: Math.round(total), steps: Object.fromEntries(steps.map(([k, v]) => [k, Math.round(v)])) }, "code_read_slow");
  }
  const headers = (): Record<string, string> => ({
    "content-type": "application/json",
    ...(deps.PORTAL_SERVICE_TOKEN ? { "x-portal-service-token": deps.PORTAL_SERVICE_TOKEN } : {}),
  });
  async function coordinators(): Promise<string[]> {
    return [...new Set((await deps.discoverCoordinatorUrlsForPortal()).map((u) => u.replace(/\/$/, "")))].slice(0, MAX_COORDINATORS);
  }
  async function postJson(url: string, body: unknown): Promise<{ status: number; body: any }> {
    const res = await coordinatorRequest(url, { method: "POST", headers: headers(), body: JSON.stringify(body), headersTimeout: deps.EXTERNAL_HTTP_TIMEOUT_MS, bodyTimeout: deps.EXTERNAL_HTTP_TIMEOUT_MS });
    return { status: res.statusCode, body: await res.body.json().catch(() => ({})) };
  }
  // The account's signed-in apps (app-relay.ts): listed as machines "app-<deviceId>" whatever account
  // their computer's hosting agent is enrolled to; that agent's own listing is left out (same computer).
  let relayStore: AppRelay | null | undefined;
  const appRelay = () => (relayStore === undefined ? (relayStore = appRelayFor(deps.store)) : relayStore);
  async function appMachines(userId: string): Promise<AppMachine[]> {
    return (await appRelay()?.machines(userId).catch(() => [])) ?? [];
  }
  /** The account's machines: its signed-in apps that publish Code sessions, then its enrolled agents. */
  async function agentNodes(userId: string): Promise<string[]> {
    const apps = await appMachines(userId);
    const hosts = hostAgentsOf(apps);
    const agents = deps.store ? (await deps.store.listNodesByOwner(userId)).filter((n) => n.nodeKind === "agent" && !hosts.has(n.nodeId)).map((n) => n.nodeId).slice(0, 100) : [];
    return [...apps.filter((a) => a.code).map((a) => a.agentId), ...agents];
  }
  /** What every coordinator knows of these (enrolled) machines, merged, and what the apps among them last sent; only those machines. */
  async function coordinatorView(accountId: string, agentIds: string[]): Promise<Map<string, CoordinatorCodeMachine>> {
    const appIds = agentIds.filter(isAppAgentId);
    const agents = agentIds.filter((id) => !isAppAgentId(id));
    const fromApps: CoordinatorCodeMachine[] = appIds.length
      ? (await appMachines(accountId.replace(/^acct-/, "")))
          .filter((a) => appIds.includes(a.agentId))
          .map((a) => ({
            agentId: a.agentId,
            connected: a.connected,
            snapshot: a.code ? ({ v: 1, machineName: a.machineName, controls: a.code.controls, account: accountId, generatedAtMs: a.reportedAtMs, projects: a.code.projects, sessions: a.code.sessions } as unknown as CodeSnapshot) : null,
            reportedAtMs: a.connected ? (a.lastSeenMs ?? a.reportedAtMs) : a.reportedAtMs,
            lastSeenMs: a.lastSeenMs,
          }))
      : [];
    if (!agents.length) return mergeCodeMachines([fromApps]);
    const answers = await Promise.all(
      (await coordinators()).map(async (base) => {
        try {
          const r = await postJson(`${base}/agent-control/code`, { accountId, agentIds: agents });
          return r.status === 200 && Array.isArray(r.body?.machines) ? (r.body.machines as CoordinatorCodeMachine[]) : [];
        } catch {
          return [];
        }
      }),
    );
    // Only the user's own enrolled machines, whatever a coordinator answered.
    const mine = new Set(agents);
    return mergeCodeMachines([fromApps, ...answers.map((list) => list.filter((m) => mine.has(m?.agentId)))]);
  }
  /** One command to the coordinator holding the machine's connection (each is tried in turn); an app's goes to its relay. */
  async function sendCommand(agentId: string, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
    if (isAppAgentId(agentId)) {
      const relay = appRelay();
      const userId = typeof body.accountId === "string" ? body.accountId.replace(/^acct-/, "") : "";
      return relay && userId ? relay.send(userId, agentId, "code", body) : { status: 409, body: { error: "agent_not_connected" } };
    }
    let notConnected = false;
    let unreachable = false;
    for (const base of await coordinators()) {
      try {
        const r = await postJson(`${base}/agent-control/agents/${encodeURIComponent(agentId)}/code-commands`, body);
        // Another coordinator may hold the machine's connection.
        if (r.status === 409 && r.body?.error === "agent_not_connected") {
          notConnected = true;
          continue;
        }
        return r;
      } catch {
        unreachable = true;
      }
    }
    // Offline wherever we could ask; unreachable only when no coordinator answered at all.
    return unreachable && !notConnected ? { status: 502, body: { error: "coordinator_unreachable" } } : { status: 409, body: { error: "agent_not_connected" } };
  }
  /** A command's state from the coordinator that has it (each answers only the account that sent it); null: unknown. */
  async function commandState(userId: string, commandId: string): Promise<{ status: "pending" | "done" | "failed" | "expired"; result?: unknown; error?: string; message?: string } | null> {
    const shape = (body: { status: string; result?: { data?: unknown; error?: unknown; message?: unknown } }) => {
      const status = COMMAND_STATUS[body.status] ?? "failed";
      const result = body.result;
      return {
        status,
        ...(result?.data !== undefined ? { result: result.data } : {}),
        ...(status === "failed" ? { error: str(result?.error, 80) || "failed" } : {}),
        ...(status === "failed" && typeof result?.message === "string" ? { message: result.message.slice(0, 300) } : {}),
      };
    };
    // Sent to one of the account's signed-in apps (app-relay.ts): only this account's own commands.
    if (commandId.startsWith("app-")) {
      const st = await appRelay()?.state(userId, commandId).catch(() => null);
      return st ? shape(st) : null;
    }
    for (const base of await coordinators()) {
      try {
        const r = await postJson(`${base}/agent-control/code-commands/${encodeURIComponent(commandId)}`, { accountId: `acct-${userId}` });
        if (r.status !== 200 || !r.body || typeof r.body.status !== "string") continue;
        const status = COMMAND_STATUS[r.body.status] ?? "failed";
        const result = r.body.result;
        return {
          status,
          ...(result?.data !== undefined ? { result: result.data } : {}),
          ...(status === "failed" ? { error: str(result?.error, 80) || "failed" } : {}),
          ...(status === "failed" && typeof result?.message === "string" ? { message: result.message.slice(0, 300) } : {}),
        };
      } catch {
        /* try the next coordinator */
      }
    }
    return null;
  }
  // The failover's view of the account's machines (its sweep).
  deps.codeFailover?.attach({
    machinesFor: async (userId) => {
      const agentIds = await agentNodes(userId);
      const known = await coordinatorView(`acct-${userId}`, agentIds);
      return agentIds.map((id) => codeMachineView(id, known.get(id)));
    },
    // Messages kept while the Mac was away (the session couldn't continue in the cloud).
    // A kept message whose session had a step-up carries the portal's assertion to a Mac that checks it (A2, A3).
    send: async (userId, agentId, action, args, opts) => {
      let sendArgs = args;
      if (opts?.stepUp && action === "message" && typeof args.sessionId === "string") {
        const known = await coordinatorView(`acct-${userId}`, [agentId]).catch(() => null);
        const session = known?.get(agentId)?.snapshot?.sessions?.find((x: { id?: unknown }) => x?.id === args.sessionId);
        const token = session?.stepUpAssertion === true ? signCodeStepUpFor(userId, args.sessionId, "message", args) : null;
        if (token) sendArgs = { ...args, stepUp: token };
      }
      return sendCommand(agentId, { accountId: `acct-${userId}`, action, args: sendArgs });
    },
  });
  // Cloud bits' steps that need a computer (local-steps.ts): the account's desktops, run_step, its result.
  deps.localSteps?.attach({
    devices: async (userId) => {
      const agentIds = await agentNodes(userId);
      const known = await coordinatorView(`acct-${userId}`, agentIds);
      return agentIds.map((id) => codeMachineView(id, known.get(id)));
    },
    send: async (userId, agentId, args) => {
      if (!(await agentNodes(userId)).includes(agentId)) return { status: 403, body: { error: "not_your_machine" } };
      return sendCommand(agentId, { accountId: `acct-${userId}`, action: "run_step", args });
    },
    state: (userId, commandId) => commandState(userId, commandId),
  });
  const noStore = (reply: FastifyReply) => reply.header("cache-control", "no-store");
  async function signedIn(req: unknown, reply: FastifyReply): Promise<string | null> {
    noStore(reply);
    const user = await deps.getCurrentUser(req as never);
    if (!user) {
      void reply.code(401).send({ error: "not_authenticated" });
      return null;
    }
    return user.userId;
  }
  /** False (and the 403 sent) when this session has no fresh step-up for `scope`. */
  async function steppedUp(req: unknown, reply: FastifyReply, userId: string, scope: StepUpScope, action: string, agentId: string | null): Promise<boolean> {
    if (!deps.codeStepUp) return true;
    const g = await deps.codeStepUp.check(req as never, { userId }, { scope, action, agentId });
    if (!g.ok) void reply.code(g.status).send(g.body);
    return g.ok;
  }

  app.get("/portal/api/code/machines", { config: { rateLimit: { max: 240, timeWindow: "1 minute" } } }, async (req, reply) => {
    const userId = await signedIn(req, reply);
    if (!userId) return reply;
    const agentIds = await agentNodes(userId);
    const known = await coordinatorView(`acct-${userId}`, agentIds);
    const machines = oneRowPerSession(agentIds.map((id) => codeMachineView(id, known.get(id))));
    if (deps.codeFailover?.enabled) {
      const runners = await deps.codeFailover.statuses(userId, machines).catch(() => new Map<string, RunnerStatus>());
      for (const m of machines) {
        for (const s of m.sessions) {
          const r = runners.get(s.sessionId);
          if (r) s.runner = r;
        }
        // The machine's line: the cloud when one of its sessions runs there, else its newest session's.
        const pick = m.sessions.find((s) => s.runner?.state === "cloud") ?? [...m.sessions].sort((a, b) => b.updatedAtMs - a.updatedAtMs)[0];
        if (!m.online && pick?.runner) m.runner = pick.runner;
      }
    }
    // Sessions started in the cloud (no Mac), listed first as their own "machine".
    const cloud = deps.codeFailover?.enabled ? await deps.codeFailover.cloudView(userId).catch(() => null) : null;
    if (cloud) machines.unshift(cloudMachineView(cloud.machine, cloud.runners));
    return reply.send({ machines, cloudSessions: !!cloud });
  });

  // A new Code session that belongs to no Mac: a GitHub repository (and branch), or no repository
  // (an empty project; choose a repo to push later), run in a cloud workspace
  // (docs/cloud-workspaces.md). Verified, funded accounts; GitHub connected for a repository.
  app.post("/portal/api/code/cloud/sessions", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
    const userId = await signedIn(req, reply);
    if (!userId) return reply;
    const b = z
      .object({ repo: z.string().min(3).max(200).optional(), branch: z.string().max(255).optional(), title: z.string().max(120).optional(), mode: z.enum(["ask", "auto-edits", "plan", "auto", "full"]).optional(), text: z.string().max(32_000).optional() })
      .strict()
      .safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "bad_request" });
    if (!deps.codeFailover) return reply.code(404).send({ error: "cloud_sessions_off" });
    if (b.data.mode === "full" && !(await steppedUp(req, reply, userId, "full_access", "create", CLOUD_SESSIONS_AGENT_ID))) return reply;
    const r = await deps.codeFailover.createCloudSession(userId, { ...b.data, via: codeClientOf(req.headers as Record<string, unknown>) });
    return reply.code(r.status).send(r.body);
  });

  // "Choose a repo to push" for a cloud session that started with none: the account's GitHub
  // connection must be able to push to it; the session's pushes stay on edgecoder/cloud/*.
  app.post("/portal/api/code/cloud/sessions/:sessionId/repo", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
    const userId = await signedIn(req, reply);
    if (!userId) return reply;
    const p = z.object({ sessionId: z.string().uuid() }).safeParse(req.params ?? {});
    const b = z.object({ repo: z.string().min(3).max(200) }).strict().safeParse(req.body ?? {});
    if (!p.success || !b.success) return reply.code(400).send({ error: "bad_request" });
    const repo = b.data.repo.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/, "").replace(/\/+$/, "");
    if (!GITHUB_REPO_RE.test(repo)) return reply.code(400).send({ error: "bad_repo", message: "Use a GitHub repository as owner/repo." });
    const gh = await githubFor(userId, reply);
    if (!gh) return reply;
    try {
      const r = await gh("GET", `/repos/${repo.split("/").map(encodeURIComponent).join("/")}`);
      if (r.status !== 200) return githubFailed(reply, r.status);
      if (r.json?.permissions && r.json.permissions.push !== true) return reply.code(403).send({ error: "no_push", message: "Your GitHub account can't push to that repository." });
    } catch {
      return githubFailed(reply, 502);
    }
    const out = await deps.codeFailover!.attachRepo(userId, p.data.sessionId, { repo });
    return reply.code(out.status).send(out.body);
  });

  // The repository pickers (New session, and every bit's GitHub settings on the web, Mac and
  // iPhone): the repositories and branches the account's GitHub connection can read. Only GitHub is
  // asked, with the account's own token; nothing is kept. Bits use them too, so they don't need
  // cloud sessions to be on.
  async function githubFor(userId: string, reply: FastifyReply): Promise<GithubHttp | null> {
    if (!deps.githubToken) {
      void reply.code(404).send({ error: "github_off", message: "GitHub isn't set up on this server." });
      return null;
    }
    const token = deps.githubToken ? await deps.githubToken(userId).catch(() => null) : null;
    if (!token) {
      void reply.code(409).send({ error: "no_token", message: "Connect GitHub to start a session in the cloud." });
      return null;
    }
    return githubHttp(token, { timeoutMs: 10_000, ...(deps.githubFetch ? { fetchImpl: deps.githubFetch } : {}) });
  }
  function githubFailed(reply: FastifyReply, status: number): FastifyReply {
    if (status === 401) return reply.code(409).send({ error: "no_token", message: "Your GitHub connection has expired. Connect GitHub again." });
    if (status === 404) return reply.code(404).send({ error: "unknown_repo", message: "GitHub doesn't show that repository to your account." });
    return reply.code(502).send({ error: "github_unavailable", message: "GitHub didn't answer. Try again in a moment." });
  }

  app.get("/portal/api/code/cloud/repos", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const userId = await signedIn(req, reply);
    if (!userId) return reply;
    const q = z.object({ q: z.string().max(100).optional() }).safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "bad_request" });
    const gh = await githubFor(userId, reply);
    if (!gh) return reply;
    try {
      const r = await gh("GET", "/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member");
      if (r.status !== 200) return githubFailed(reply, r.status);
      return reply.send({ repos: cloudRepoList(r.json, q.data.q) });
    } catch {
      return githubFailed(reply, 0);
    }
  });

  app.get("/portal/api/code/cloud/repos/:owner/:name/branches", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req, reply) => {
    const userId = await signedIn(req, reply);
    if (!userId) return reply;
    const p = z.object({ owner: z.string(), name: z.string() }).safeParse(req.params);
    if (!p.success || !GITHUB_REPO_RE.test(`${p.data.owner}/${p.data.name}`)) return reply.code(400).send({ error: "bad_repo", message: "Use a GitHub repository as owner/repo." });
    const gh = await githubFor(userId, reply);
    if (!gh) return reply;
    const path = `/repos/${encodeURIComponent(p.data.owner)}/${encodeURIComponent(p.data.name)}`;
    try {
      const [repo, branches] = await Promise.all([gh("GET", path), gh("GET", `${path}/branches?per_page=100`)]);
      if (repo.status !== 200) return githubFailed(reply, repo.status);
      if (branches.status !== 200) return githubFailed(reply, branches.status);
      const defaultBranch = typeof repo.json?.default_branch === "string" ? repo.json.default_branch.slice(0, 255) : null;
      const names = (Array.isArray(branches.json) ? branches.json : []).map((b: any) => b?.name).filter((n: unknown): n is string => typeof n === "string" && n.length <= 255);
      // The default branch first; the cloud's own work branches last.
      const ordered = [...new Set([...(defaultBranch ? [defaultBranch] : []), ...names.filter((n: string) => !n.startsWith("edgecoder/cloud/")), ...names.filter((n: string) => n.startsWith("edgecoder/cloud/"))])].slice(0, 100);
      return reply.send({ defaultBranch, branches: ordered });
    } catch {
      return githubFailed(reply, 0);
    }
  });

  // The desktop asks before it runs a Code turn after being away (docs/cloud-workspaces.md, Phase 2):
  // ok, with the cloud's hand-back if the cloud had the session, or 409 while a cloud turn stops.
  // It never starts a workspace.
  app.post("/portal/api/code/cloud/lease", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (req, reply) => {
    const userId = await signedIn(req, reply);
    if (!userId) return reply;
    const b = z.object({ conversationId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/) }).strict().safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "bad_request" });
    if (!deps.codeFailover) return reply.send({ ok: true });
    const r = await deps.codeFailover.leaseAsk(userId, b.data.conversationId);
    return reply.code(r.status).send(r.body);
  });

  // A message may carry images (CODE_COMMAND_BODY_LIMIT; codeImagesSchema checks type, size and count).
  app.post("/portal/api/code/:agentId/commands", { bodyLimit: CODE_COMMAND_BODY_LIMIT, config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req, reply) => {
    const userId = await signedIn(req, reply);
    if (!userId) return reply;
    const p = z.object({ agentId: agentIdSchema }).safeParse(req.params);
    const raw = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? { ...(req.body as Record<string, unknown>) } : null;
    if (!p.success || !raw) return reply.code(400).send({ error: "bad_request" });
    for (const k of ACCOUNT_FIELDS) delete raw[k];
    const { action, args: nested, ...flat } = raw;
    // { action, ...args } (the contract); { action, args: {...} } is taken too.
    const args = nested && typeof nested === "object" && !Array.isArray(nested) && !Object.keys(flat).length ? { ...(nested as Record<string, unknown>) } : nested === undefined ? flat : null;
    // run_step comes only from the cloud runner (local-steps.ts), never from a client.
    if (!args || action === "run_step" || !z.enum(CODE_CONTROL_ACTIONS).safeParse(action).success) return reply.code(400).send({ error: "bad_request" });
    for (const k of ACCOUNT_FIELDS) delete args[k];
    // Only the portal signs a step-up assertion (A2), never a client.
    delete args.stepUp;
    // End-to-end encrypted sessions (docs/chat-e2e.md): a message or title sealed by a device with the
    // key, kept for the session's Mac while it's away. Never sent on to a Mac (its provider has no key).
    const sealed = sealedCommand(action, args, nowMs());
    if (sealed === "bad") return reply.code(400).send({ error: "bad_request" });
    if (sealed?.message && p.data.agentId === CLOUD_SESSIONS_AGENT_ID) {
      // An encrypted cloud session (CODE_E2E_ANYWHERE): the cloud runs it with the device's turn key.
      const view = deps.codeFailover ? await deps.codeFailover.cloudView(userId) : null;
      if (!view) return reply.code(409).send({ error: "e2e_off", message: "Cloud sessions aren't end-to-end encrypted." });
      const r = await deps.codeFailover!.command(userId, view.machine, "message", { sessionId: sealed.sessionId, e2e: sealed.message, ...(sealed.cloud ? { cloud: sealed.cloud } : {}) }).catch(() => null);
      return r ? reply.code(r.status).send(r.body) : reply.code(404).send({ error: "unknown_session", message: "That session isn't one of your cloud sessions." });
    }
    if (sealed?.message) {
      if (!(await agentNodes(userId)).includes(p.data.agentId)) return reply.code(403).send({ error: "not_your_machine" });
      const m = (await coordinatorView(`acct-${userId}`, [p.data.agentId])).get(p.data.agentId);
      if (m?.connected) return reply.code(409).send({ error: "agent_connected", message: "Its computer is back: send it again." });
      if (!deps.codeFailover || !m?.snapshot) return reply.code(409).send({ error: "agent_not_connected", message: AWAY_MESSAGE });
      // A3: a sealed message for a session in Full access needs the step-up too (it runs when the Mac is back).
      const sealedMode = Array.isArray(m.snapshot.sessions) ? m.snapshot.sessions.find((x) => x?.id === sealed.sessionId)?.mode : undefined;
      const sealedNeedsStepUp = macCodeCommandNeedsStepUp("message", {}, typeof sealedMode === "string" ? sealedMode : undefined);
      if (sealedNeedsStepUp && !(await steppedUp(req, reply, userId, "mac_command", "message", p.data.agentId))) return reply;
      // Whether this session had a step-up: the inbox then carries an assertion for this sealed message
      // (bound to its id and envelope), which the Mac needs to run it in a Full-access session.
      const sealedStepUp = sealedNeedsStepUp || (await deps.codeStepUp?.fresh?.(req as never, { userId }).catch(() => false)) === true;
      const r = await deps.codeFailover.command(userId, codeMachineView(p.data.agentId, m), "message", { sessionId: sealed.sessionId, e2e: sealed.message, ...(sealed.cloud ? { cloud: sealed.cloud } : {}), stepUp: sealedStepUp }).catch(() => null);
      return r ? reply.code(r.status).send(r.body) : reply.code(404).send({ error: "unknown_session" });
    }
    if (sealed?.title) delete args.e2eTitle;
    // A web turn rides with a plain message; it never reaches a Mac (code-failover.ts e2eWebTurn).
    let webTurn: z.infer<typeof webTurnSchema> | undefined;
    if (action === "message" && args.webTurn !== undefined) {
      const w = webTurnSchema.safeParse(args.webTurn);
      if (!w.success || args.attachments !== undefined) return reply.code(400).send({ error: "bad_request" });
      webTurn = w.data;
      delete args.webTurn;
    }
    const parsed = codeControlRequestSchema.safeParse({ action, args });
    if (!parsed.success) return reply.code(400).send({ error: "bad_request", message: parsed.error.issues[0] ? `${parsed.error.issues[0].path.join(".")}: ${parsed.error.issues[0].message}`.slice(0, 300) : undefined });
    // Full access, wherever the session runs (a Mac, or the cloud while it's away, or a cloud session).
    const fullAsked = asksFullAccess(parsed.data.action, parsed.data.args);
    if (fullAsked && !(await steppedUp(req, reply, userId, "full_access", parsed.data.action, p.data.agentId))) return reply;
    // Sessions started in the cloud belong to no machine: the cloud answers everything about them.
    if (p.data.agentId === CLOUD_SESSIONS_AGENT_ID) {
      if (sealed?.title) {
        if (!deps.codeFailover) return reply.code(409).send({ error: "e2e_off", message: "Cloud sessions aren't end-to-end encrypted." });
        // A model or mode change sent with the sealed title is answered first (never dropped while the title is set).
        const rest = Object.keys(parsed.data.args as Record<string, unknown>).filter((k) => k !== "sessionId" && k !== "via");
        if (rest.length) {
          const view = await deps.codeFailover.cloudView(userId);
          const r0 = view ? await deps.codeFailover.command(userId, view.machine, "settings", { ...(parsed.data.args as Record<string, unknown>), via: codeClientOf(req.headers as Record<string, unknown>) }) : null;
          if (!r0) return reply.code(404).send({ error: "unknown_session", message: "That session isn't one of your cloud sessions." });
          if (r0.status >= 300) return reply.code(r0.status).send(r0.body);
        }
        const r = await deps.codeFailover.setCloudE2ETitle(userId, sealed.sessionId, sealed.title);
        return reply.code(r.status).send(r.body);
      }
      const view = deps.codeFailover ? await deps.codeFailover.cloudView(userId) : null;
      if (!view) return reply.code(404).send({ error: "cloud_sessions_off" });
      const r = await deps.codeFailover!.command(userId, view.machine, parsed.data.action, { ...(parsed.data.args as Record<string, unknown>), ...(webTurn ? { webTurn } : {}), via: codeClientOf(req.headers as Record<string, unknown>) });
      if (r) return reply.code(r.status).send(r.body);
      return reply.code(404).send({ error: "unknown_session", message: "That session isn't one of your cloud sessions." });
    }
    // First check here (enrolled to this user); the coordinator checks the verified ownership row again.
    const agentIds = await agentNodes(userId);
    if (!agentIds.includes(p.data.agentId)) return reply.code(403).send({ error: "not_your_machine" });
    const accountId = `acct-${userId}`;
    const isRead = parsed.data.action === "snapshot" || parsed.data.action === "messages";
    const t0 = performance.now();
    const steps: Array<[string, number]> = [];
    // The machine's own setting, from its latest snapshot (the Mac refuses the same way if this is stale).
    const m = (await coordinatorView(accountId, [p.data.agentId])).get(p.data.agentId);
    steps.push(["coordinators", performance.now() - t0]);
    const readSession = (parsed.data.args as { sessionId?: unknown }).sessionId;
    if (isRead && m?.snapshot && typeof readSession === "string") rememberTarget(userId, codeMachineView(p.data.agentId, m), readSession);
    // A session in Full access needs the step-up for commands that make it act, wherever they run
    // next: checked before the cloud failover, so neither the cloud nor a message kept for an away
    // Mac skips it (A3). The limited modes still ask on the Mac before anything risky.
    const target = (parsed.data.args as { sessionId?: unknown }).sessionId;
    const targetMode = typeof target === "string" && Array.isArray(m?.snapshot?.sessions) ? m!.snapshot!.sessions.find((x) => x?.id === target)?.mode : undefined;
    const needsStepUp = macCodeCommandNeedsStepUp(parsed.data.action, parsed.data.args, typeof targetMode === "string" ? targetMode : undefined, codeStepUpStrict());
    if (needsStepUp && !(await steppedUp(req, reply, userId, "mac_command", parsed.data.action, p.data.agentId))) return reply;
    // The Mac away (or the cloud holding the session): the cloud takes the session's messages, reads and approvals.
    // Reads of an away Mac's session are answered here at once, failover on or off (code-failover.ts command).
    // Settings while it's away are kept on the account's copy too (applied on the Mac when it's back).
    const awayRead = !m?.connected && (parsed.data.action === "snapshot" || parsed.data.action === "messages" || parsed.data.action === "settings");
    // A sealed title is only for the account's copy while the Mac is away (its provider can't open it).
    if (sealed?.title && m?.connected) return reply.code(409).send({ error: "agent_connected", message: "Its computer is back: change it again." });
    // A web turn is only for the cloud: with its Mac back, the web sends the message to it as usual.
    if (webTurn && (m?.connected || !deps.codeFailover || !m?.snapshot)) return reply.code(409).send({ error: m?.connected ? "agent_connected" : "agent_not_connected", message: m?.connected ? "Its computer is back: send it again." : AWAY_MESSAGE });
    if (deps.codeFailover && m?.snapshot && (deps.codeFailover.enabled || awayRead)) {
      // A message may be kept for the Mac: it records whether this session had a step-up, so the Mac
      // runs it later in Full access only if it had (code-failover.ts sweep).
      const stepUp = parsed.data.action === "message" ? needsStepUp || (await deps.codeStepUp?.fresh?.(req as never, { userId }).catch(() => false)) === true : undefined;
      const cloud = await deps.codeFailover
        .command(userId, codeMachineView(p.data.agentId, m), parsed.data.action, { ...(parsed.data.args as Record<string, unknown>), ...(sealed?.title ? { e2eTitle: sealed.title } : {}), ...(webTurn ? { webTurn } : {}), via: codeClientOf(req.headers as Record<string, unknown>), ...(stepUp !== undefined ? { stepUp } : {}) })
        .catch(() => null);
      if (isRead) {
        steps.push(["account", performance.now() - t0]);
        slowRead("command", steps, t0);
      }
      if (cloud) return reply.code(cloud.status).send(cloud.body);
    }
    // Away: answered now. Asking each coordinator in turn could take longer than the app waits.
    if (!m?.connected) return reply.code(409).send({ error: "agent_not_connected", message: AWAY_MESSAGE });
    if (sealed || webTurn) return reply.code(409).send({ error: "agent_connected", message: webTurn ? "Its computer is back: send it again." : "Its computer is back: change it again." });
    if (m?.connected && !m.snapshot) return reply.code(409).send({ error: "relay_off", message: "Code from your phone is off on this Mac." });
    if (m?.connected && m.snapshot?.controls !== "on") return reply.code(409).send({ error: "view_only", message: "This Mac shows its sessions on the phone but takes no commands." });
    if (parsed.data.action === "stop_task") {
      const a = parsed.data.args as { sessionId: string };
      const session = Array.isArray(m?.snapshot?.sessions) ? m!.snapshot!.sessions.find((x) => x?.id === a.sessionId) : undefined;
      if (session && session.tasks !== true) return reply.code(409).send({ error: "update_mac", message: "Update the EdgeCoder app on this Mac to stop tasks from here." });
    }
    // A per-turn model ("Try with <fallback>"): older Macs refuse the field, so it never reaches them.
    if (parsed.data.action === "message" && ((parsed.data.args as { model?: string; again?: true }).model || (parsed.data.args as { again?: true }).again)) {
      const a = parsed.data.args as { sessionId: string };
      const session = Array.isArray(m?.snapshot?.sessions) ? m!.snapshot!.sessions.find((x) => x?.id === a.sessionId) : undefined;
      if (session && session.turnModel !== true) return reply.code(409).send({ error: "update_mac", message: "Update the EdgeCoder app on this Mac to try another model from here." });
    }
    if (parsed.data.action === "update_checkout" || parsed.data.action === "restore_changes") {
      const a = parsed.data.args as { sessionId: string };
      const session = Array.isArray(m?.snapshot?.sessions) ? m!.snapshot!.sessions.find((x) => x?.id === a.sessionId) : undefined;
      if (session && session.checkoutActions !== true) return reply.code(409).send({ error: "update_mac", message: "Update the EdgeCoder app on this Mac to do that from here." });
    }
    let sendArgs: Record<string, unknown> = parsed.data.args;
    if (parsed.data.action === "settings" || parsed.data.action === "approve") {
      const a = parsed.data.args as { sessionId: string; mode?: string; confirmFull?: true; scope?: string };
      const session = Array.isArray(m?.snapshot?.sessions) ? m!.snapshot!.sessions.find((x) => x?.id === a.sessionId) : undefined;
      const newer = session?.remoteModes === true;
      if (!newer && (a.mode === "auto" || a.mode === "full" || a.confirmFull || a.scope === "session")) {
        return reply.code(409).send({ error: "update_mac", message: "Update the EdgeCoder app on this Mac to change to Auto or Full access, or allow calls for the session, from here." });
      }
      if (newer) sendArgs = { ...a, via: codeClientOf(req.headers as Record<string, unknown>) };
    }
    // A Mac that checks the step-up itself (A2) gets the portal's signed assertion with the commands
    // this session just stepped up for.
    {
      const a = parsed.data.args as { sessionId?: string };
      const session = typeof a.sessionId === "string" && Array.isArray(m?.snapshot?.sessions) ? m!.snapshot!.sessions.find((x) => x?.id === a.sessionId) : undefined;
      const act = parsed.data.action;
      if (session?.stepUpAssertion === true && (needsStepUp || fullAsked) && (act === "message" || act === "settings" || act === "approve")) {
        const token = signCodeStepUpFor(userId, a.sessionId!, act, sendArgs);
        if (token) sendArgs = { ...sendArgs, stepUp: token };
      }
    }
    const r = await sendCommand(p.data.agentId, { accountId, action: parsed.data.action, args: sendArgs });
    if (r.status === 200 && typeof r.body?.commandId === "string") {
      const read = parsed.data.action === "snapshot" || parsed.data.action === "messages" ? parsed.data.action : null;
      const sid = (parsed.data.args as { sessionId?: unknown }).sessionId;
      // Messages paged from before a point are the Mac's to answer; the latest are in the account's copy too.
      if (read && typeof sid === "string" && !(parsed.data.args as { beforeId?: unknown }).beforeId) {
        relayedReads.set(r.body.commandId, { userId, agentId: p.data.agentId, sessionId: sid, action: read, atMs: nowMs() });
        if (relayedReads.size > MAX_RELAYED_READS) relayedReads.delete(relayedReads.keys().next().value!);
      }
      return reply.code(202).send({ commandId: r.body.commandId });
    }
    if (r.status === 400) return reply.code(400).send({ error: "bad_request", message: r.body?.detail ?? r.body?.message });
    const status = [403, 409, 429, 503].includes(r.status) ? r.status : 502;
    return reply.code(status).send({ error: r.body?.error ?? "command_failed", ...(r.body?.message ? { message: String(r.body.message).slice(0, 300) } : {}) });
  });

  /**
   * A session from the account's copy, at once (owner, 2026-12-02: sessions are account items; nothing
   * waits on a Mac). Without `beforeId`: the snapshot clients render first, with its newest messages
   * (`more`: earlier ones exist); the Mac, when online, adds its live state through a relayed snapshot.
   * With `beforeId`: the page of messages before it ("Load earlier messages").
   */
  app.get("/portal/api/code/sessions/:sessionId/account", { config: { rateLimit: { max: 240, timeWindow: "1 minute" } } }, async (req, reply) => {
    const userId = await signedIn(req, reply);
    if (!userId) return reply;
    const p = z.object({ sessionId: z.string().uuid() }).safeParse(req.params);
    const q = z.object({ agentId: agentIdSchema, beforeId: z.string().min(1).max(128).optional(), limit: z.coerce.number().int().min(1).max(200).optional() }).safeParse(req.query ?? {});
    if (!p.success || !q.success) return reply.code(400).send({ error: "bad_request" });
    if (!deps.codeFailover) return reply.code(404).send({ error: "unknown_session" });
    const t0 = performance.now();
    let target = knownTarget(userId, p.data.sessionId);
    if (!target || target.machine.agentId !== q.data.agentId) {
      target = null;
      if (q.data.agentId === CLOUD_SESSIONS_AGENT_ID) {
        const cloud = await deps.codeFailover.cloudView(userId).catch(() => null);
        const session = cloud?.machine.sessions.find((x) => x.sessionId === p.data.sessionId);
        if (cloud && session) target = { machine: cloud.machine as unknown as CodeMachineView, session: session as CodeMachineView["sessions"][number] };
      } else if ((await agentNodes(userId)).includes(q.data.agentId)) {
        const m = (await coordinatorView(`acct-${userId}`, [q.data.agentId])).get(q.data.agentId);
        if (m?.snapshot) {
          const machine = codeMachineView(q.data.agentId, m);
          rememberTarget(userId, machine, p.data.sessionId);
          target = knownTarget(userId, p.data.sessionId);
        }
      }
    }
    if (!target) return reply.code(404).send({ error: "unknown_session" });
    const r = await deps.codeFailover.accountRead(userId, target.machine, target.session, { beforeId: q.data.beforeId, limit: q.data.limit });
    slowRead("account", [["total", performance.now() - t0]], t0);
    return reply.code(r.status).send(r.body);
  });

  /**
   * End-to-end encrypted sessions (docs/chat-e2e.md): what was sent while their Macs were away, sealed.
   * Read by the desktop app on the Mac (it holds the key; its provider doesn't), which applies it and
   * says so (POST …/done). The portal can't open any of it.
   */
  app.get("/portal/api/code/e2e-inbox", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (req, reply) => {
    const userId = await signedIn(req, reply);
    if (!userId) return reply;
    if (!deps.codeFailover) return reply.send({ items: [] });
    // A message sent with a step-up gets a fresh assertion for the Mac, bound to the sealed message
    // (its id and the hash of its envelope: the portal never sees the text) and signed now, so it is
    // within its two minutes when the Mac's app applies it. Without a signing key: none.
    const items = (await deps.codeFailover.e2eInbox(userId)).map((item) => ({
      ...item,
      messages: item.messages.map(({ stepUp, ...msg }) => {
        const token = stepUp ? signCodeStepUpFor(userId, item.sessionId, "message", { e2e: { messageId: msg.messageId, cipherHash: sealedMessageHash(msg.e2e) } }) : null;
        return token ? { ...msg, stepUp: token } : msg;
      }),
    }));
    return reply.send({ items });
  });
  app.post("/portal/api/code/e2e-inbox/:sessionId/done", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (req, reply) => {
    const userId = await signedIn(req, reply);
    if (!userId) return reply;
    const p = z.object({ sessionId: z.string().uuid() }).safeParse(req.params);
    const b = z.object({ messageIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)).max(100).default([]), titleAtMs: z.number().int().nonnegative().optional() }).strict().safeParse(req.body ?? {});
    if (!p.success || !b.success) return reply.code(400).send({ error: "bad_request" });
    if (!deps.codeFailover) return reply.send({ ok: true, changed: false });
    const changed = await deps.codeFailover.e2eInboxDone(userId, p.data.sessionId, b.data);
    return reply.send({ ok: true, changed });
  });

  app.get("/portal/api/code/commands/:commandId", { config: { rateLimit: { max: 600, timeWindow: "1 minute" } } }, async (req, reply) => {
    const userId = await signedIn(req, reply);
    if (!userId) return reply;
    const p = z.object({ commandId: commandIdSchema }).safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: "bad_request" });
    // Answered by the cloud (code-failover.ts): recomputed from the session's synced conversation.
    if (p.data.commandId.startsWith("cloud-") && deps.codeFailover) {
      const t0 = performance.now();
      const steps: Array<[string, number]> = [];
      const r = await deps.codeFailover
        .result(userId, p.data.commandId, async (sessionId) => {
          // The read's own machine and session, as its POST found them: no coordinator is asked again.
          const hit = knownTarget(userId, sessionId);
          if (hit) return hit;
          const agentIds = await agentNodes(userId);
          const known = await coordinatorView(`acct-${userId}`, agentIds);
          steps.push(["coordinators", performance.now() - t0]);
          const cloud = await deps.codeFailover!.cloudView(userId).catch(() => null);
          const own = cloud?.machine.sessions.find((s) => s.sessionId === sessionId);
          if (cloud && own) return { machine: cloud.machine, session: own };
          for (const id of agentIds) {
            const machine = codeMachineView(id, known.get(id));
            const session = machine.sessions.find((s) => s.sessionId === sessionId);
            if (session) return { machine, session };
          }
          return null;
        })
        .catch(() => null);
      steps.push(["account", performance.now() - t0]);
      slowRead("result", steps, t0);
      if (r) return reply.code(r.status).send(r.body);
    }
    const state = await commandState(userId, p.data.commandId);
    const read = relayedReads.get(p.data.commandId);
    if (read && read.userId === userId && state?.status !== "pending" && state !== null) relayedReads.delete(p.data.commandId);
    // The Mac is slow to answer a read: the account's copy answers now (its live state follows on the next read).
    if (read && read.userId === userId && (!state || state.status === "pending") && nowMs() - read.atMs >= MAC_READ_FALLBACK_MS && deps.codeFailover) {
      const hit = knownTarget(userId, read.sessionId);
      const machine = hit?.machine ?? codeMachineView(read.agentId, (await coordinatorView(`acct-${userId}`, [read.agentId]).catch(() => new Map<string, CoordinatorCodeMachine>())).get(read.agentId));
      const session = hit?.session ?? machine.sessions.find((x) => x.sessionId === read.sessionId);
      const copy = session
        ? await deps.codeFailover.result(userId, `cloud-${read.action === "snapshot" ? "snap" : "msgs"}-${read.sessionId}`, async () => ({ machine, session })).catch(() => null)
        : null;
      if (copy && copy.status === 200) {
        relayedReads.delete(p.data.commandId);
        return reply.code(200).send(copy.body);
      }
    }
    return state ? reply.send(state) : reply.code(404).send({ error: "unknown_command" });
  });
}
