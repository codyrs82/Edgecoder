// The account's Code sessions on its other machines (GET /portal/api/code/machines,
// src/portal/routes/code.ts): the Code sidebar lists them in one Sessions list with the cloud's,
// as the web's Code page and the iPhone's Code tab do. A session is an account item: no row or
// header names the machine it runs on (owner, 2026-12-01); at most "Desktop connected". Opening one
// follows it through the same portal relay the web and the iPhone use (POST
// /portal/api/code/:agentId/commands, then GET /portal/api/code/commands/:commandId). Never "Offline".
//
// The portal lists a machine for the account its agent is enrolled to. When this Mac's agent is
// enrolled to another account than the one signed in here, this Mac's sessions are missing from the
// account's other devices (and theirs from here): linkState says so, and linkThisMac moves it.

import { CLOUD_SESSIONS_AGENT_ID } from "./cloud-sessions";

/** The portal's hosted Cloud machine id (src/portal/cloud-bots/types.ts CLOUD_AGENT_ID). */
const CLOUD_AGENT_ID = "cloud";

export interface RemoteCodeSession {
  agentId: string;
  sessionId: string;
  title: string;
  projectName: string;
  status: "idle" | "running" | "waiting";
  updatedAtMs: number;
  pendingApprovals: number;
  /** The portal's status line while its desktop is away ("Continues in the cloud in 2 min"; never a machine name). */
  runner?: string;
}

export interface RemoteCodeMachine {
  agentId: string;
  name: string;
  online: boolean;
  /** "on": messages from here reach it; "view": read-only (Code from your phone is off there). */
  controls: "on" | "view" | "off";
  /** When it last reported (0: unknown). */
  lastSeenMs: number;
  sessions: RemoteCodeSession[];
}

interface MachinesAnswer {
  machines?: Array<{
    agentId?: unknown;
    name?: unknown;
    online?: unknown;
    controls?: unknown;
    hosting?: unknown;
    updatedAtMs?: unknown;
    projects?: Array<{ projectId?: unknown; name?: unknown }>;
    sessions?: Array<{ sessionId?: unknown; projectId?: unknown; title?: unknown; status?: unknown; updatedAtMs?: unknown; pendingApprovals?: unknown; runner?: { state?: unknown; text?: unknown } }>;
  }>;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * The account's other machines that have sessions, newest activity first; each machine's sessions
 * newest first. This Mac (by its agent id) and the cloud are left out (the sidebar lists those itself).
 */
export function otherMachines(answer: MachinesAnswer | null | undefined, thisAgentId: string | null): RemoteCodeMachine[] {
  const out: RemoteCodeMachine[] = [];
  for (const m of answer?.machines ?? []) {
    const agentId = str(m?.agentId);
    if (!agentId || agentId === thisAgentId || agentId === CLOUD_SESSIONS_AGENT_ID || agentId === CLOUD_AGENT_ID || m.hosting === "cloud") continue;
    const projects = new Map((m.projects ?? []).map((p) => [str(p?.projectId), str(p?.name)]));
    const sessions = (m.sessions ?? [])
      .filter((s) => typeof s?.sessionId === "string" && s.sessionId)
      .map((s): RemoteCodeSession => ({
        agentId,
        sessionId: s.sessionId as string,
        title: str(s.title) || "Untitled session",
        projectName: projects.get(str(s.projectId)) ?? "",
        status: s.status === "running" || s.status === "waiting" ? s.status : "idle",
        updatedAtMs: num(s.updatedAtMs),
        pendingApprovals: num(s.pendingApprovals),
        ...(m.online !== true && s.runner && s.runner.state !== "machine" && str(s.runner.text) ? { runner: str(s.runner.text).slice(0, 120) } : {}),
      }))
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    if (sessions.length === 0) continue;
    out.push({
      agentId,
      name: str(m.name) || "Your Mac",
      online: m.online === true,
      controls: m.controls === "on" ? "on" : m.controls === "view" ? "view" : "off",
      lastSeenMs: num(m.updatedAtMs),
      sessions,
    });
  }
  return out.sort((a, b) => (b.sessions[0]?.updatedAtMs ?? 0) - (a.sessions[0]?.updatedAtMs ?? 0));
}

/** "just now", "5m ago", "3h ago", "2d ago". */
export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

/** Where it runs, neutrally: "Desktop connected", else nothing to name (never a machine, never "Offline"). */
export function machineLine(m: Pick<RemoteCodeMachine, "online">): string {
  return m.online ? "Desktop connected" : "Messages run when its desktop app is back";
}

/** A session's line: what it's doing, else the portal's line while its desktop is away, else its last activity. */
export function sessionLine(s: RemoteCodeSession, now = Date.now()): string {
  if (s.pendingApprovals > 0 || s.status === "waiting") return "Waiting for approval";
  if (s.status === "running") return "Working…";
  if (s.runner) return s.runner;
  return s.updatedAtMs ? `Idle · ${ago(s.updatedAtMs, now)}` : "Idle";
}

/** A session in the sidebar's one list, with the machine that carries it (for opening it; never shown). */
export interface AccountSessionRow {
  key: string;
  machine: RemoteCodeMachine;
  session: RemoteCodeSession;
}

/** Every other machine's sessions in one list, newest first (no grouping by machine). */
export function accountSessions(machines: RemoteCodeMachine[]): AccountSessionRow[] {
  return machines
    .flatMap((machine) => machine.sessions.map((session) => ({ key: `${machine.agentId}/${session.sessionId}`, machine, session })))
    .sort((a, b) => b.session.updatedAtMs - a.session.updatedAtMs);
}

/**
 * Whether the portal lists this Mac for the signed-in account. "other_account": this Mac's agent is
 * enrolled, but not to this account (its sessions don't reach this account's other devices).
 * "unknown": not enrolled yet, or the list didn't load.
 */
export function linkState(answer: MachinesAnswer | null | undefined, thisAgentId: string | null): "linked" | "other_account" | "unknown" {
  if (!thisAgentId || !answer || !Array.isArray(answer.machines)) return "unknown";
  return answer.machines.some((m) => m?.agentId === thisAgentId) ? "linked" : "other_account";
}
