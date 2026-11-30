// Restart automatically to finish a downloaded update, but only when nothing would be lost.
//
// Busy signals, from two places:
//  - In-window work registers itself with setBusy(key, reason) / clearBusy(key): a streaming chat
//    or editor-chat turn, a tool call waiting for approval, unsaved editor buffers, a model pull,
//    and first-time install of the local agent's runtime (Ollama / Docker VM).
//  - Probes asked just before a countdown starts and again at zero (see defaultProbes in App):
//    shared coding sessions on the IDE server (/v1/ide/sessions: a running turn or a pending
//    approval; older providers without the route count as idle), and network work on the local
//    agent. The agent exposes no "job running now" flag, so a job counts as active when the local
//    coordinator has queued tasks (/health/runtime coordinator.queued > 0) or the account recorded
//    a task within the last 30 s (/v1/ide/compute account.recent[].atMs).
//  - Reading: a chat turn (streaming or approval) ended under READING_GRACE_MS ago and the window
//    has focus. The reply was just written; whoever is reading it shouldn't be yanked away.
//
// The decision itself is restartDecision(), a pure function; AutoRestart wires it to timers.

export const AUTO_RESTART_KEY = "edgecoder_autoRestart";
export const UPDATED_TO_KEY = "edgecoder_updatedTo";
export const COUNTDOWN_S = 60;
export const LATER_MS = 60 * 60 * 1000;
export const STUCK_BUSY_MS = 24 * 60 * 60 * 1000;
export const NETWORK_JOB_GRACE_MS = 30_000;
export const POLL_MS = 15_000;
/** After a chat turn ends, a focused window counts as busy this long (the reply is being read). */
export const READING_GRACE_MS = 2 * 60_000;

export type BusyReason =
  | "streaming" | "approval" | "unsaved" | "session" | "network-job" | "install" | "model-pull"
  /** A chat's helper agents (tentacles) are still working or wait on a merge. */
  | "helpers"
  /** Text typed in a composer and not sent yet (it isn't saved anywhere). */
  | "draft"
  /** A turn ended under READING_GRACE_MS ago and the window has focus. */
  | "reading";

type Store = Pick<Storage, "getItem">;
export function autoRestartEnabled(store: Store | null = safeStorage()): boolean {
  return store?.getItem(AUTO_RESTART_KEY) !== "off";
}
export function setAutoRestartEnabled(on: boolean, store: Pick<Storage, "setItem"> | null = safeStorage()): void {
  try { store?.setItem(AUTO_RESTART_KEY, on ? "on" : "off"); } catch { /* storage unavailable */ }
}
function safeStorage(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}

// ---- In-window busy registry -------------------------------------------------------------
const busy = new Map<string, BusyReason>();
/** When the last chat turn (a "streaming" or "approval" entry) ended; 0 for never. */
let turnEndedAtMs = 0;
const TURN_REASONS: ReadonlySet<BusyReason> = new Set(["streaming", "approval"]);
export function setBusy(key: string, reason: BusyReason | null | false, nowMs = Date.now()): void {
  const was = busy.get(key);
  if (was && TURN_REASONS.has(was) && reason !== was) turnEndedAtMs = nowMs;
  if (reason) busy.set(key, reason);
  else busy.delete(key);
}
export function clearBusy(key: string, nowMs = Date.now()): void { setBusy(key, null, nowMs); }
export function busyReasons(): BusyReason[] { return [...new Set(busy.values())]; }
/** When the last chat turn ended (ms), or 0. */
export function lastTurnEndedAt(): number { return turnEndedAtMs; }

/** The reader rule: a turn ended under READING_GRACE_MS ago and the window has focus. */
export function readingBusy(turnEndedMs: number, focused: boolean, nowMs: number): boolean {
  return focused && turnEndedMs > 0 && nowMs - turnEndedMs < READING_GRACE_MS;
}

// ---- Network-job heuristic -------------------------------------------------------------
/**
 * `claims`: network jobs the agent reports running now (/v1/ide/compute claims; newer agents).
 * Restarting with one would abandon it, and the network counts abandoned jobs (BHV006).
 */
export function networkJobBusy(queued: number | undefined, recentAtMs: number[], nowMs: number, claims = 0): boolean {
  return claims > 0 || (queued ?? 0) > 0 || recentAtMs.some((t) => nowMs - t < NETWORK_JOB_GRACE_MS);
}

// ---- Drain before restarting -----------------------------------------------------------
export const DRAIN_TIMEOUT_MS = 8_000;
/**
 * The restart the controller runs: first ask the agent to drain (stop taking network work and
 * hand any job it holds to other agents, so nothing is left abandoned), then install and relaunch.
 * A drain that fails or is slow never blocks the update; if the install fails, the agent takes
 * work again.
 */
export function restartWithDrain(
  drain: (resume: boolean) => Promise<unknown>,
  install: (version: string) => Promise<void>,
  timeoutMs = DRAIN_TIMEOUT_MS,
): (version: string) => Promise<void> {
  return async (version) => {
    await Promise.race([
      drain(false).catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
    try {
      await install(version);
    } catch (err) {
      void drain(true).catch(() => undefined);
      throw err;
    }
  };
}
export function sessionsBusy(sessions: Array<{ running?: boolean; pending?: number }>): boolean {
  return sessions.some((s) => s.running || (s.pending ?? 0) > 0);
}

// ---- Policy ----------------------------------------------------------------------------
export interface RestartInputs {
  autoUpdate: boolean;
  autoRestart: boolean;
  /** An update is downloaded and verified. */
  ready: boolean;
  busy: BusyReason[];
  nowMs: number;
  postponedUntilMs: number;
  readySinceMs: number;
  /** When the last chat turn ended (0: none yet) and whether the window has focus (the reader rule). */
  turnEndedAtMs?: number;
  focused?: boolean;
}
export type RestartDecision =
  /** Nothing to do (no update, or updates are off). */
  | { action: "none" }
  /** The setting is off, or the app has been busy over a day: only "Restart to update". */
  | { action: "manual" }
  | { action: "wait"; reasons: BusyReason[] }
  | { action: "countdown" };

export function restartDecision(i: RestartInputs): RestartDecision {
  if (!i.autoUpdate || !i.ready) return { action: "none" };
  if (!i.autoRestart) return { action: "manual" };
  if (i.nowMs < i.postponedUntilMs) return { action: "wait", reasons: [] };
  const busy = readingBusy(i.turnEndedAtMs ?? 0, i.focused ?? false, i.nowMs) && !i.busy.includes("reading") ? [...i.busy, "reading" as const] : i.busy;
  if (busy.length > 0) {
    // Never force it: past a day the prompt stays on the persistent "Restart to update" row.
    if (i.nowMs - i.readySinceMs > STUCK_BUSY_MS) return { action: "manual" };
    return { action: "wait", reasons: busy };
  }
  return { action: "countdown" };
}

// ---- Controller ------------------------------------------------------------------------
export type AutoRestartView =
  | { phase: "off" }
  | { phase: "waiting"; reasons: BusyReason[]; stuck: boolean }
  | { phase: "countdown"; version: string; secondsLeft: number }
  | { phase: "restarting" };

export interface AutoRestartDeps {
  autoUpdate: () => boolean;
  autoRestart: () => boolean;
  /** Version of the downloaded update, or null when none is ready. */
  readyVersion: () => string | null;
  /** Everything busy right now (registry plus probes). Probes that fail count as idle. */
  checkBusy: () => Promise<BusyReason[]>;
  /**
   * In-window work right now, without the probes (checked every second of the countdown: a turn
   * started, or text typed, during it stops the countdown at once). Defaults to none.
   */
  busyNow?: () => BusyReason[];
  /** When the last chat turn ended and whether the window has focus (the reader rule). */
  turnEndedAt?: () => number;
  focused?: () => boolean;
  restart: (version: string) => Promise<void>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
}

export class AutoRestart {
  private view: AutoRestartView = { phase: "off" };
  private listeners: Array<(v: AutoRestartView) => void> = [];
  private timer: unknown = null;
  private postponedUntilMs = 0;
  private readySinceMs = 0;
  private readyVersion: string | null = null;
  private stopped = false;
  private evaluating = false;
  private now: () => number;
  private setTimer: (fn: () => void, ms: number) => unknown;
  private clearTimer: (id: unknown) => void;

  constructor(private deps: AutoRestartDeps) {
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  }

  get state(): AutoRestartView { return this.view; }
  /** A countdown or restart began while the busy check was in flight. */
  private busyElsewhere(): boolean { return this.view.phase === "countdown" || this.view.phase === "restarting"; }
  subscribe(fn: (v: AutoRestartView) => void): () => void {
    this.listeners.push(fn);
    fn(this.view);
    return () => { this.listeners = this.listeners.filter((f) => f !== fn); };
  }
  private emit(v: AutoRestartView) {
    this.view = v;
    for (const fn of this.listeners) fn(v);
  }
  private reader(): { turnEndedAtMs: number; focused: boolean } {
    return { turnEndedAtMs: this.deps.turnEndedAt?.() ?? 0, focused: this.deps.focused?.() ?? false };
  }
  /** Work that started during the countdown (in-window signals and the reader rule; no probes). */
  private busyDuringCountdown(): boolean {
    if ((this.deps.busyNow?.() ?? []).length > 0) return true;
    const r = this.reader();
    return readingBusy(r.turnEndedAtMs, r.focused, this.now());
  }
  private schedule(fn: () => void, ms: number) {
    if (this.timer != null) this.clearTimer(this.timer);
    this.timer = this.setTimer(() => { this.timer = null; fn(); }, ms);
  }

  /** Re-evaluate now (call when update status changes; also runs itself every POLL_MS). */
  async evaluate(): Promise<void> {
    if (this.evaluating) return;
    this.evaluating = true;
    try { await this.evaluateOnce(); } finally { this.evaluating = false; }
  }

  private async evaluateOnce(): Promise<void> {
    if (this.stopped || this.view.phase === "countdown" || this.view.phase === "restarting") return;
    const version = this.deps.readyVersion();
    if (version !== this.readyVersion) {
      this.readyVersion = version;
      this.readySinceMs = this.now();
    }
    const busy = version && this.deps.autoUpdate() && this.deps.autoRestart() && this.now() >= this.postponedUntilMs
      ? await this.deps.checkBusy().catch(() => [] as BusyReason[])
      : [];
    if (this.stopped || this.busyElsewhere()) return;
    const d = restartDecision({
      autoUpdate: this.deps.autoUpdate(), autoRestart: this.deps.autoRestart(), ready: version != null,
      busy, nowMs: this.now(), postponedUntilMs: this.postponedUntilMs, readySinceMs: this.readySinceMs, ...this.reader(),
    });
    if (d.action === "none" || (d.action === "manual" && busy.length === 0)) {
      this.emit({ phase: "off" });
      if (d.action === "none" || !version) return; // status changes call evaluate() again
    } else if (d.action === "manual" || d.action === "wait") {
      this.emit({ phase: "waiting", reasons: d.action === "wait" ? d.reasons : busy, stuck: d.action === "manual" });
    } else {
      this.startCountdown(version!);
      return;
    }
    this.schedule(() => void this.evaluate(), POLL_MS);
  }

  private startCountdown(version: string) {
    let left = COUNTDOWN_S;
    this.emit({ phase: "countdown", version, secondsLeft: left });
    const step = () => {
      // Work began meanwhile: no restart now; the next evaluation shows what it waits for.
      if (this.busyDuringCountdown()) {
        this.emit({ phase: "off" });
        void this.evaluate();
        return;
      }
      left -= 1;
      if (left > 0) {
        this.emit({ phase: "countdown", version, secondsLeft: left });
        this.schedule(step, 1000);
      } else {
        void this.finish(version);
      }
    };
    this.schedule(step, 1000);
  }

  /** At zero: re-check, and restart only if it is still safe. */
  private async finish(version: string) {
    const busy = await this.deps.checkBusy().catch(() => [] as BusyReason[]);
    if (this.stopped || this.view.phase !== "countdown") return;
    const d = restartDecision({
      autoUpdate: this.deps.autoUpdate(), autoRestart: this.deps.autoRestart(), ready: this.deps.readyVersion() != null,
      busy, nowMs: this.now(), postponedUntilMs: this.postponedUntilMs, readySinceMs: this.readySinceMs, ...this.reader(),
    });
    if (d.action === "countdown") return this.restartNow(version);
    this.emit({ phase: "off" });
    void this.evaluate();
  }

  async restartNow(version = this.readyVersion ?? ""): Promise<void> {
    if (this.timer != null) { this.clearTimer(this.timer); this.timer = null; }
    this.emit({ phase: "restarting" });
    await this.deps.restart(version);
  }

  /** "Later": no automatic restart for an hour, then at the next safe moment. */
  later(): void {
    this.postponedUntilMs = this.now() + LATER_MS;
    this.emit({ phase: "off" });
    this.schedule(() => void this.evaluate(), LATER_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer != null) { this.clearTimer(this.timer); this.timer = null; }
  }
}

// ---- "Updated to x" after the relaunch -------------------------------------------------
export function rememberUpdatingTo(version: string, store: Pick<Storage, "setItem"> | null = safeStorage()): void {
  try { store?.setItem(UPDATED_TO_KEY, version); } catch { /* ignore */ }
}
/** The version just updated to, once: returns it and forgets it, if this build is that version. */
export function takeUpdatedTo(currentVersion: string, store: Pick<Storage, "getItem" | "removeItem"> | null = safeStorage()): string | null {
  try {
    const v = store?.getItem(UPDATED_TO_KEY);
    if (!v) return null;
    store!.removeItem(UPDATED_TO_KEY);
    return v === currentVersion ? v : null;
  } catch { return null; }
}
