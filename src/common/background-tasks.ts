// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * A chat's or a Code session's background tasks (docs/background-tasks.md): what runs beside the
 * reply, for the "N running tasks" link above the message box and its "Background tasks" sheet.
 *
 * One pure board per chat or session, fed the events its stream already carries:
 *
 *   shell   run_shell calls while they run (tool_call -> shell_output / tool_result); stop kills that
 *           command only (running-shells.ts), the turn goes on with what it printed
 *   agent   helper agents (tentacle_* events, docs/tentacles.md); stop is the tentacle cancel; their
 *           steps are kept for "View transcript"
 *   web     web_search / read_page calls; they can't be stopped alone: stop stops the reply
 *   queued  messages waiting for the running turn; stop removes them (unqueue)
 *   cloud   a turn running in a cloud workspace (code-failover.ts builds that one itself)
 *   bit     reserved for Bit runs a chat starts (none do yet)
 *
 * `stop` says what stopping does: "task" stops only this task, "turn" stops the reply it belongs
 * to (the app confirms that first). No `stop`: it can't be stopped.
 */

export type BackgroundTaskKind = "shell" | "agent" | "web" | "queued" | "cloud" | "bit";
export type BackgroundTaskState = "running" | "finished" | "failed" | "cancelled";

export interface BackgroundTask {
  id: string;
  kind: BackgroundTaskKind;
  /** One short line: the command, the helper's task, the search, the queued message. */
  title: string;
  /** Epoch ms (the server's clock; the tasks event carries `now` so a client can correct for skew). */
  startedAt: number;
  endedAt?: number;
  state: BackgroundTaskState;
  /** cSats spent so far, when known. */
  cSats?: number;
  stop?: "task" | "turn";
  /** A helper agent: its steps can be read (GET …/tasks/:taskId). */
  transcript?: true;
  /** The turn it belongs to (shell and web calls). */
  turnId?: string;
}

/** One line of a helper's transcript. */
export interface TaskLogLine {
  at: number;
  text: string;
}

export const MAX_TASK_TITLE = 160;
/** Finished tasks a board keeps (the newest); running ones are always kept. */
export const MAX_FINISHED_TASKS = 30;
const MAX_LOG_LINES = 200;
const MAX_LOG_TEXT = 500;

/** One short line: whitespace collapsed, cut with an ellipsis. */
export function taskTitle(text: unknown, max = MAX_TASK_TITLE): string {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** A web call's title: `Search: query` or the page's host and path. */
function webTitle(tool: string, args: Record<string, unknown>): string {
  if (tool === "web_search") return taskTitle(`Search: ${String(args.query ?? "")}`);
  const raw = String(args.url ?? "");
  try {
    const u = new URL(raw);
    return taskTitle(`Read ${u.host}${u.pathname === "/" ? "" : u.pathname}`);
  } catch {
    return taskTitle(`Read ${raw}`);
  }
}

type Ev = { type: string; [k: string]: unknown };

const TENTACLE_RUNNING = new Set(["queued", "running", "verifying"]);
function tentacleState(status: unknown): BackgroundTaskState {
  if (typeof status !== "string" || TENTACLE_RUNNING.has(status)) return "running";
  if (status === "passed") return "finished";
  if (status === "cancelled") return "cancelled";
  return "failed";
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1000) / 1000 : undefined);

/**
 * The board. `apply` takes any event of a session stream (`{type: "agent", turnId, event}`
 * wrappers included) or of a chat stream, and says whether the list changed.
 */
export class TaskBoard {
  private tasks = new Map<string, BackgroundTask>();
  /** Calls waiting for approval: they become tasks when approved. */
  private asking = new Map<string, BackgroundTask>();
  private logs = new Map<string, TaskLogLine[]>();
  /** Tasks the user stopped: their end reads "cancelled", whatever exit code follows. */
  private stopped = new Set<string>();
  private turnId: string | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  list(): BackgroundTask[] {
    return [...this.tasks.values()].map((t) => ({ ...t }));
  }

  get(id: string): BackgroundTask | undefined {
    const t = this.tasks.get(id);
    return t ? { ...t } : undefined;
  }

  running(): number {
    let n = 0;
    for (const t of this.tasks.values()) if (t.state === "running") n++;
    return n;
  }

  /** A helper's transcript lines (empty for other kinds). */
  log(id: string): TaskLogLine[] {
    return (this.logs.get(id) ?? []).map((l) => ({ ...l }));
  }

  /** The user asked to stop it: its end is "cancelled". */
  markStopped(id: string): void {
    this.stopped.add(id);
  }

  apply(raw: Ev): boolean {
    if (raw.type === "agent" && raw.event && typeof raw.event === "object") {
      if (typeof raw.turnId === "string") this.turnId = raw.turnId;
      return this.apply(raw.event as Ev);
    }
    const e = raw;
    switch (e.type) {
      case "turn":
        if (typeof e.id === "string") this.turnId = e.id;
        return false;
      case "tool_call":
        return this.toolCall(e);
      case "approval":
        return this.approval(e);
      case "shell_output":
        return this.end(String(e.id), Number(e.exit_code) === 0 ? "finished" : "failed");
      case "tool_result":
        return this.end(String(e.id), typeof e.error === "string" && e.error ? "failed" : "finished");
      case "web":
        return this.webCost(e);
      case "turn_end":
      case "done":
        return this.endTurn(e.type === "turn_end" && e.stopped === true);
      case "queued":
        return this.queued(e);
      case "unqueued": {
        const ids = Array.isArray(e.ids) ? e.ids.map(String) : typeof e.id === "string" ? [e.id] : [];
        let changed = false;
        for (const id of ids) {
          const t = this.tasks.get(id);
          if (t?.kind === "queued") {
            this.tasks.delete(id);
            changed = true;
          }
        }
        return changed;
      }
      case "tentacle_started":
      case "tentacle_finished":
      case "tentacle_merge":
        return this.tentacle(e);
      case "tentacle_progress":
      case "tentacle_usage":
        return this.tentacleStep(e);
      case "cleared": {
        // The transcript was cleared: finished tasks go, running ones (helpers between turns) stay.
        let changed = false;
        for (const t of [...this.tasks.values()]) {
          if (t.state === "running") continue;
          this.tasks.delete(t.id);
          this.logs.delete(t.id);
          changed = true;
        }
        return changed;
      }
      case "deleted": {
        const had = this.tasks.size > 0;
        this.tasks.clear();
        this.asking.clear();
        this.logs.clear();
        return had;
      }
      default:
        return false;
    }
  }

  private add(t: BackgroundTask): boolean {
    this.tasks.set(t.id, t);
    this.prune();
    return true;
  }

  private prune(): void {
    const done = [...this.tasks.values()].filter((t) => t.state !== "running");
    if (done.length <= MAX_FINISHED_TASKS) return;
    done.sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt));
    for (const t of done.slice(0, done.length - MAX_FINISHED_TASKS)) {
      this.tasks.delete(t.id);
      this.logs.delete(t.id);
      this.stopped.delete(t.id);
    }
  }

  private toolCall(e: Ev): boolean {
    const id = typeof e.id === "string" ? e.id : "";
    const tool = String(e.tool ?? "");
    const args = (e.args && typeof e.args === "object" ? e.args : {}) as Record<string, unknown>;
    if (!id) return false;
    let t: BackgroundTask | null = null;
    const base = { id, startedAt: this.now(), state: "running" as const, ...(this.turnId ? { turnId: this.turnId } : {}) };
    if (tool === "run_shell") t = { ...base, kind: "shell", title: taskTitle(args.command) || "Command", stop: "task" };
    else if (tool === "web_search" || tool === "read_page") t = { ...base, kind: "web", title: webTitle(tool, args), stop: "turn" };
    if (!t) return false;
    if (e.requires_approval === true) {
      this.asking.set(id, t);
      return false;
    }
    return this.add(t);
  }

  private approval(e: Ev): boolean {
    const id = String(e.id ?? "");
    const t = this.asking.get(id);
    if (!t) return false;
    this.asking.delete(id);
    return e.approved === true ? this.add({ ...t, startedAt: this.now() }) : false;
  }

  private end(id: string, state: BackgroundTaskState): boolean {
    this.asking.delete(id);
    const t = this.tasks.get(id);
    if (!t || t.state !== "running" || t.kind === "agent" || t.kind === "queued") return false;
    t.state = this.stopped.has(id) ? "cancelled" : state;
    t.endedAt = this.now();
    this.prune();
    return true;
  }

  private endTurn(stopped: boolean): boolean {
    let changed = false;
    this.asking.clear();
    for (const t of this.tasks.values()) {
      if (t.state !== "running" || (t.kind !== "shell" && t.kind !== "web")) continue;
      t.state = stopped || this.stopped.has(t.id) ? "cancelled" : "finished";
      t.endedAt = this.now();
      changed = true;
    }
    if (changed) this.prune();
    return changed;
  }

  /** The web event is the reply's running total: the latest web call gets what was just added. */
  private webCost(e: Ev): boolean {
    const added = num(e.addedCSats);
    if (!added) return false;
    const last = [...this.tasks.values()].filter((t) => t.kind === "web").at(-1);
    if (!last) return false;
    last.cSats = Math.round(((last.cSats ?? 0) + added) * 1000) / 1000;
    return true;
  }

  private queued(e: Ev): boolean {
    const q = e.entry as { id?: unknown; text?: unknown; at?: unknown } | undefined;
    if (!q || typeof q.id !== "string") return false;
    return this.add({ id: q.id, kind: "queued", title: taskTitle(q.text) || "Message", startedAt: num(q.at) ?? this.now(), state: "running", stop: "task" });
  }

  private tentacle(e: Ev): boolean {
    const v = e.tentacle as { id?: unknown; task?: unknown; status?: unknown; createdAt?: unknown; startedAt?: unknown; finishedAt?: unknown; cSats?: unknown; result?: { summary?: unknown } } | undefined;
    if (!v || typeof v.id !== "string") return false;
    const prev = this.tasks.get(v.id);
    const state = tentacleState(v.status);
    const t: BackgroundTask = {
      id: v.id,
      kind: "agent",
      title: taskTitle(v.task) || "Helper",
      startedAt: num(v.startedAt) ?? num(v.createdAt) ?? prev?.startedAt ?? this.now(),
      state,
      transcript: true,
      ...(num(v.cSats) !== undefined ? { cSats: num(v.cSats) } : prev?.cSats !== undefined ? { cSats: prev.cSats } : {}),
      ...(state === "running" ? { stop: "task" as const } : { endedAt: num(v.finishedAt) ?? prev?.endedAt ?? this.now() }),
    };
    if (e.type === "tentacle_started") this.note(v.id, `Started: ${taskTitle(v.task, 300)}`);
    if (e.type === "tentacle_finished") {
      const summary = typeof v.result?.summary === "string" ? v.result.summary : "";
      this.note(v.id, `Finished (${String(v.status ?? "")})${summary ? `: ${summary}` : ""}`);
    }
    const same = prev && JSON.stringify(prev) === JSON.stringify(t);
    if (same) return false;
    return this.add(t);
  }

  private tentacleStep(e: Ev): boolean {
    const id = String(e.id ?? "");
    const t = this.tasks.get(id);
    if (!t || t.kind !== "agent") return false;
    if (e.type === "tentacle_progress" && typeof e.progress === "string" && e.progress) this.note(id, e.progress);
    if (e.type === "tentacle_usage" && typeof e.line === "string") this.note(id, e.line);
    let changed = false;
    const c = num(e.cSats);
    if (c !== undefined && c !== t.cSats) {
      t.cSats = c;
      changed = true;
    }
    if (e.type === "tentacle_progress") {
      const state = tentacleState(e.status);
      if (state !== t.state) {
        t.state = state;
        if (state === "running") t.stop = "task";
        else {
          delete t.stop;
          t.endedAt = this.now();
        }
        changed = true;
      }
    }
    return changed;
  }

  private note(id: string, text: string): void {
    const log = this.logs.get(id) ?? [];
    const line = text.length > MAX_LOG_TEXT ? `${text.slice(0, MAX_LOG_TEXT - 1)}…` : text;
    if (log.at(-1)?.text === line) return;
    log.push({ at: this.now(), text: line });
    if (log.length > MAX_LOG_LINES) log.splice(0, log.length - MAX_LOG_LINES);
    this.logs.set(id, log);
  }
}

/** The event a stream carries when a board changed: the whole list and the server's clock. */
export function tasksEvent(board: TaskBoard, now = Date.now()): { type: "tasks"; tasks: BackgroundTask[]; now: number } {
  return { type: "tasks", tasks: board.list(), now };
}
