// A chat's or a Code session's background tasks (src/common/background-tasks.ts on the provider):
// the "N running tasks" link above the message box and its "Background tasks" sheet. The list comes
// in whole with each `tasks` event (a session's event stream, a chat's own stream, the phone relay's
// snapshot). Pure, so it is tested without the app.

export type BackgroundTaskKind = "shell" | "agent" | "web" | "queued" | "cloud" | "bit";
export type BackgroundTaskState = "running" | "finished" | "failed" | "cancelled";

export interface BackgroundTask {
  id: string;
  kind: BackgroundTaskKind;
  title: string;
  startedAt: number;
  endedAt?: number;
  state: BackgroundTaskState;
  cSats?: number;
  /** "task": stops this task only; "turn": stops the reply it belongs to. None: can't be stopped. */
  stop?: "task" | "turn";
  /** A helper agent: its transcript can be read. */
  transcript?: true;
  turnId?: string;
}

export interface TaskLogLine {
  at: number;
  text: string;
}

/** The list, and how far this computer's clock is ahead of the server's (ms). */
export interface TaskList {
  tasks: BackgroundTask[];
  skewMs: number;
}

export const emptyTasks = (): TaskList => ({ tasks: [], skewMs: 0 });

const KINDS: ReadonlySet<string> = new Set(["shell", "agent", "web", "queued", "cloud", "bit"]);
const STATES: ReadonlySet<string> = new Set(["running", "finished", "failed", "cancelled"]);

/** A list as a server sent it, checked (anything malformed is dropped). */
export function parseTasks(raw: unknown, serverNow?: unknown, clientNow = Date.now()): TaskList {
  const tasks = (Array.isArray(raw) ? raw : []).filter(
    (t): t is BackgroundTask =>
      !!t && typeof t === "object" && typeof t.id === "string" && KINDS.has(t.kind) && STATES.has(t.state) && typeof t.title === "string" && typeof t.startedAt === "number",
  );
  const skewMs = typeof serverNow === "number" && Number.isFinite(serverNow) ? clientNow - serverNow : 0;
  return { tasks, skewMs };
}

/** A `tasks` event (or any other: the list is kept). */
export function applyTasksEvent(list: TaskList, e: { type?: unknown; tasks?: unknown; now?: unknown }, clientNow = Date.now()): TaskList {
  return e.type === "tasks" ? parseTasks(e.tasks, e.now, clientNow) : list;
}

export const isRunning = (t: BackgroundTask) => t.state === "running";
export const runningCount = (list: BackgroundTask[]) => list.filter(isRunning).length;

/** Running ones by start (oldest first, like a queue); finished ones newest first. */
export function tasksFor(list: BackgroundTask[], filter: "running" | "finished"): BackgroundTask[] {
  if (filter === "running") return list.filter(isRunning).sort((a, b) => a.startedAt - b.startedAt);
  return list.filter((t) => !isRunning(t)).sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt));
}

/** "Shell", "Agent", ... */
export function kindLabel(k: BackgroundTaskKind): string {
  return { shell: "Shell", agent: "Agent", web: "Web", queued: "Queued", cloud: "Cloud", bit: "Bit" }[k];
}

/** "4s", "31m 57s", "2h 05m". */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** How long it has run (or ran), on this computer's clock. */
export function elapsedOf(t: BackgroundTask, skewMs: number, now = Date.now()): string {
  const end = t.endedAt !== undefined ? t.endedAt : now - skewMs;
  return formatElapsed(end - t.startedAt);
}

export function costLabel(c: number | undefined): string | null {
  if (c === undefined || !(c > 0)) return null;
  return `${c < 10 ? c.toFixed(1) : Math.round(c)} cSats`;
}

/** "9 running tasks", "1 running task". */
export function runningLabel(n: number): string {
  return `${n} running task${n === 1 ? "" : "s"}`;
}

/** What stopping asks first (null: stops at once). */
export function stopConfirm(t: BackgroundTask): string | null {
  if (t.kind === "queued") return null;
  if (t.stop === "turn") return "Stop the reply?";
  if (t.kind === "shell") return "Stop this command?";
  if (t.kind === "agent") return "Stop this helper? Its work so far is dropped.";
  return "Stop this task?";
}

export function stateLabel(t: BackgroundTask): string {
  return t.state === "running" ? "Running" : t.state === "finished" ? "Done" : t.state === "failed" ? "Failed" : "Stopped";
}

/** A card's second line: "Shell · 31m 57s · 1.6 cSats", and how it ended once it has. */
export function metaLine(t: BackgroundTask, skewMs: number, now = Date.now()): string {
  return [kindLabel(t.kind), elapsedOf(t, skewMs, now), costLabel(t.cSats), t.state === "running" ? null : stateLabel(t)].filter(Boolean).join(" · ");
}
