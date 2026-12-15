// Code sessions that run in the cloud (docs/cloud-workspaces.md): started here from a GitHub
// repository and branch, run on EdgeCoder's servers, no Mac needed. The portal owns them
// (POST /portal/api/code/cloud/sessions, src/portal/routes/code.ts); they're listed under the
// virtual "Cloud" machine (agentId cloud-workspaces) and driven with the same commands the web and
// the iPhone use. Changes go to an edgecoder/cloud/* branch, pulled with the existing Pull flow.

import { parseTasks, type TaskList } from "./background-tasks";

/** The virtual machine the portal lists cloud sessions under. */
export const CLOUD_SESSIONS_AGENT_ID = "cloud-workspaces";
export const CLOUD_BRANCH_PREFIX = "edgecoder/cloud/";

export interface CloudRepo {
  fullName: string;
  defaultBranch: string | null;
  private: boolean;
  pushedAtMs: number | null;
}

/** The portal's runner line for a session (never "offline"). */
export interface CloudRunner {
  state: string;
  text: string;
  canMessage?: boolean;
}

export interface CloudSessionSummary {
  sessionId: string;
  title: string;
  status: "idle" | "running" | "waiting";
  updatedAtMs: number;
  pendingApprovals: number;
  mode?: string;
  /** owner/repo and the branch it started from (null: the default branch). */
  repo: string | null;
  branch: string | null;
  runner?: CloudRunner;
}

interface MachinesAnswer {
  machines?: Array<{
    agentId?: string;
    projects?: Array<{ projectId?: string; remote?: string; branch?: string }>;
    sessions?: Array<{ sessionId?: string; projectId?: string; title?: string; status?: string; updatedAtMs?: number; pendingApprovals?: number; mode?: string; runner?: CloudRunner }>;
  }>;
}

/** The cloud sessions in GET /portal/api/code/machines, newest first. */
export function cloudSessionsFrom(answer: MachinesAnswer | null | undefined): CloudSessionSummary[] {
  const m = answer?.machines?.find((x) => x?.agentId === CLOUD_SESSIONS_AGENT_ID);
  if (!m) return [];
  const projects = new Map((m.projects ?? []).map((p) => [p.projectId, p]));
  return (m.sessions ?? [])
    .filter((s): s is typeof s & { sessionId: string } => typeof s?.sessionId === "string")
    .map((s): CloudSessionSummary => {
      const p = projects.get(s.projectId);
      const status: CloudSessionSummary["status"] = s.status === "running" || s.status === "waiting" ? s.status : "idle";
      return {
        sessionId: s.sessionId,
        title: s.title || "New session",
        status,
        updatedAtMs: Number(s.updatedAtMs) || 0,
        pendingApprovals: Number(s.pendingApprovals) || 0,
        ...(s.mode ? { mode: s.mode } : {}),
        repo: typeof p?.remote === "string" ? p.remote : null,
        branch: typeof p?.branch === "string" && p.branch ? p.branch : null,
        ...(s.runner && typeof s.runner.text === "string" ? { runner: s.runner } : {}),
      };
    })
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

/** The branch a cloud session pushes its commits to (src/portal/cloud-workspaces/logic.ts workBranchFor). */
export function cloudWorkBranch(sessionId: string): string {
  const id = sessionId.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 12) || "session";
  return `${CLOUD_BRANCH_PREFIX}${id}`;
}

/** The status line under a cloud session: the portal's runner text, else what the session is doing. */
export function cloudStatusText(s: Pick<CloudSessionSummary, "status" | "pendingApprovals" | "runner">): string {
  if (s.pendingApprovals > 0 || s.status === "waiting") return "Waiting for your approval";
  // Cloud is the default (owner, 2026-12-01): no "in the cloud" in a session's line.
  if (s.status === "running") return "Working…";
  const t = s.runner?.text ?? "";
  return t && !/^(running )?in the cloud$/i.test(t) ? t : "Idle";
}

/** owner/repo, as the portal takes it (also from a GitHub URL pasted in the search box). */
export function normalizeRepo(input: string): string | null {
  const s = input.trim().replace(/\.git$/, "").replace(/\/+$/, "");
  const m = /^(?:https?:\/\/github\.com\/|git@github\.com:)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100})$/.exec(s);
  return m ? m[1] : null;
}

export interface CloudStartArgs {
  /** Left out: no repository (an empty project; choose a repo to push later). */
  repo?: string;
  branch?: string;
  title?: string;
  mode?: string;
  text?: string;
}

/** What New session sends: trimmed, the branch only when it isn't the default. */
export function cloudStartBody(i: { repo: string; branch?: string | null; defaultBranch?: string | null; text?: string; mode?: string }): CloudStartArgs {
  const repo = normalizeRepo(i.repo) ?? i.repo.trim();
  const branch = i.branch?.trim();
  const text = i.text?.trim();
  return {
    ...(repo ? { repo } : {}),
    ...(repo && branch && branch !== i.defaultBranch ? { branch } : {}),
    ...(i.mode ? { mode: i.mode } : {}),
    ...(text ? { text: text.slice(0, 32_000) } : {}),
  };
}

/** An error from the portal's Code API: its status, code and message. */
export interface PortalCodeError {
  status?: number;
  code?: string;
  message?: string;
}

/**
 * The portal's refusal as one friendly line (the reasons in CODE_BLOCK_TEXT, cloud-workspaces/logic.ts).
 * Settings › Integrations connects GitHub; the wallet is on the web and in Settings › Account.
 */
export function cloudErrorText(err: unknown): string {
  const e = (err ?? {}) as PortalCodeError;
  switch (e.code) {
    case "no_token":
      return e.message?.includes("again") ? "Your GitHub connection has expired. Connect GitHub again in Settings › Integrations." : "Connect GitHub in Settings › Integrations to start a session in the cloud.";
    case "unverified":
      return "Verify your email address to start a session in the cloud.";
    case "unfunded":
      return "Add cSats to your wallet to run sessions in the cloud.";
    case "wallet_spent":
      return "Your cSats balance is spent. Add cSats to keep working in the cloud.";
    case "e2e":
      return "Your chats are end-to-end encrypted, so the cloud can't read them. Turn off end-to-end encryption to use the cloud.";
    case "budget":
      return "Today's cloud budget is spent. It resets tomorrow.";
    case "account_full":
      return "Your other sessions are using the cloud right now. Try again when one finishes.";
    case "service_full":
      return "The cloud is full right now. Try again in a few minutes.";
    case "too_many":
      return e.message || "You have too many cloud sessions; delete one first.";
    case "cloud_sessions_off":
    case "github_off":
    case "server_off":
    case "workspaces_off":
    case "account_off":
      return "Sessions in the cloud aren't available on this server yet.";
    case "cloud_running":
      return "A turn is finishing in the cloud. Try again in a moment.";
    case "rate_limited":
      return "Too many messages; try again in a minute.";
    case "github_unavailable":
      return "GitHub didn't answer. Try again in a moment.";
    case "not_authenticated":
      return "Sign in to EdgeCoder to use the cloud.";
  }
  if (e.status === 401) return "Sign in to EdgeCoder to use the cloud.";
  if (e.status === 0) return "Can't reach EdgeCoder right now. Check your connection and try again.";
  if (e.status === 429) return "Too many requests; try again in a minute.";
  return e.message || "Couldn't start the session in the cloud. Try again.";
}

/** A message in a cloud session's transcript (the snapshot's tail). */
export interface CloudTailItem {
  id: string;
  role: "user" | "assistant" | "event";
  content: string;
  at: number;
  steps?: Array<{ tool?: string; detail?: string; status?: string }>;
  /** "web": a web turn (docs/chat-e2e.md "Web turns"), shown as sent from the web. */
  by?: string;
}

/** A cloud session as the snapshot command answers it (code-failover.ts snapshot()). */
export interface CloudSnapshot {
  /**
   * e2e: the session's account copy is end-to-end encrypted (docs/chat-e2e.md). While its Mac is
   * away a message always goes sealed with a turn key and the cloud runs it ("Cloud turns").
   * e2eAway: a billing or abuse limit stops the cloud right now; the portal's line says which and the fix.
   */
  session: { id: string; title: string; mode: string; running: boolean; pending: number; queued: number; e2e?: boolean; e2eCloud?: boolean; e2eAway?: string };
  /** The account conversation its messages are sealed for (account-copy reads only). */
  conversationId?: string;
  running: { turnId: string; text: string } | null;
  pending: Array<{ callId: string; tool: string; detail?: string; approvable?: boolean }>;
  tail: CloudTailItem[];
  /** Background tasks (the cloud turn), checked, and the portal's clock skew. */
  tasks: TaskList;
}

/** The snapshot's parts this view uses, checked. */
export function parseCloudSnapshot(raw: unknown): CloudSnapshot | null {
  const r = raw as Partial<CloudSnapshot> | null | undefined;
  if (!r || typeof r !== "object" || !r.session || typeof r.session.id !== "string") return null;
  const tail = (Array.isArray(r.tail) ? r.tail : [])
    .filter((t) => t && typeof t.id === "string" && typeof t.content === "string" && (t.role === "user" || t.role === "assistant" || t.role === "event"))
    .map((t) => ({ id: t.id, role: t.role, content: t.content, at: Number(t.at) || 0, ...(Array.isArray(t.steps) ? { steps: t.steps.slice(0, 50) } : {}) }));
  return {
    session: { id: r.session.id, title: String(r.session.title ?? ""), mode: String(r.session.mode ?? "ask"), running: r.session.running === true, pending: Number(r.session.pending) || 0, queued: Number(r.session.queued) || 0, ...(r.session.e2e === true ? { e2e: true } : {}), ...((r.session as { e2eCloud?: unknown }).e2eCloud === true ? { e2eCloud: true } : {}), ...e2eAwayOf(r.session) },
    ...(typeof r.conversationId === "string" ? { conversationId: r.conversationId } : {}),
    running: r.running && typeof r.running === "object" ? { turnId: String(r.running.turnId ?? ""), text: String(r.running.text ?? "") } : null,
    pending: (Array.isArray(r.pending) ? r.pending : []).filter((p) => p && typeof p.callId === "string").map((p) => ({ callId: p.callId, tool: String(p.tool ?? ""), ...(p.detail ? { detail: String(p.detail) } : {}), approvable: p.approvable !== false })),
    tail,
    tasks: parseTasks((r as { tasks?: unknown }).tasks, (r as { now?: unknown }).now),
  };
}

/**
 * A session's thread: the account's copy (read first) and the machine's newest (its live snapshot),
 * one of each message by id (the newest copy of it), oldest first.
 */
export function mergeTails(account: CloudTailItem[], live: CloudTailItem[]): CloudTailItem[] {
  const byId = new Map<string, CloudTailItem>();
  for (const m of [...account, ...live]) byId.set(m.id, m);
  return [...byId.values()].map((m, i) => ({ m, i })).sort((a, b) => a.m.at - b.m.at || a.i - b.i).map((x) => x.m);
}

/**
 * The line for an end-to-end encrypted session while its Mac is away: the portal's billing or abuse
 * line (`e2eAway`, e.g. "Add cSats to continue in the cloud."), else none: the cloud runs it.
 */
export function e2eAwayLine(snap: Pick<CloudSnapshot, "session"> | null | undefined): string | null {
  return snap?.session.e2eAway ?? null;
}

/** The portal's line for it (`e2eAway`), checked. */
function e2eAwayOf(session: unknown): { e2eAway?: string } {
  const t = (session as { e2eAway?: unknown }).e2eAway;
  return typeof t === "string" && t.trim() ? { e2eAway: t.trim().slice(0, 200) } : {};
}

/** A GitHub URL for the work branch (shown when Pull can't run here). */
export function cloudBranchUrl(repo: string | null, branch: string): string | null {
  return repo && normalizeRepo(repo) ? `https://github.com/${normalizeRepo(repo)}/tree/${branch}` : null;
}

/** "owner/repo" of a git remote URL (to match a local folder to the session's repository). */
export function repoOfRemote(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = /github\.com[/:]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? m[1] : null;
}

/** A local folder that is a checkout of `repo` (its remembered GitHub remote), the open one first. */
export function localCheckoutFor(repo: string | null, roots: string[], remoteOf: (root: string) => string | null, current: string | null = null): string | null {
  if (!repo) return null;
  const want = repo.toLowerCase();
  const ordered = current ? [current, ...roots.filter((r) => r !== current)] : roots;
  return ordered.find((r) => repoOfRemote(remoteOf(r))?.toLowerCase() === want) ?? null;
}

