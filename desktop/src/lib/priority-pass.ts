// Signed priority pass (docs/plans-design.md "Built: step 3"): calls the app sends to the network
// through this machine's agent go straight to a coordinator, not through the portal, so they carry
// the account's plan priority only as a pass the portal signed. While someone is signed in, this
// asks the portal for one (Max and Ultra get one; Free, Pro and plans off get none), hands it to
// the local IDE server (which gives it to the agent), and asks again a few minutes before it ends.
// Any failure just means no pass: the calls go as standard.

/** Ask for a new pass this long before the held one ends. */
export const REFRESH_BEFORE_MS = 3 * 60_000;
/** Hand the held pass to the agent again at least this often (the agent may have restarted). */
export const REPUSH_EVERY_MS = 5 * 60_000;
/** Without a pass (standard, or plans off): ask again this often, in case the plan changed. */
export const NO_PASS_RECHECK_MS = 10 * 60_000;
/** After a failed ask or hand-off. */
export const RETRY_MS = 60_000;
/** While a pass is held but the ask or hand-off failed (it may still be refreshed in time). */
export const RETRY_SOON_MS = 30_000;

export interface PriorityPassDeps {
  fetchPass: () => Promise<{ pass: string | null; expiresAtMs?: number } | null>;
  pushPass: (pass: string | null) => Promise<boolean>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export class PriorityPassKeeper {
  private held: { pass: string; expiresAtMs: number } | null = null;
  private timer: unknown = null;
  private running = false;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;

  constructor(private readonly d: PriorityPassDeps) {
    this.now = d.now ?? Date.now;
    this.setTimer = d.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = d.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  /** The pass held now (tests and diagnostics). */
  current(): string | null {
    return this.held && this.held.expiresAtMs > this.now() ? this.held.pass : null;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.tick();
  }

  /** Signed out: forget the pass here and at the agent. */
  stop(): void {
    this.running = false;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    const had = this.held !== null;
    this.held = null;
    if (had) void this.d.pushPass(null).catch(() => false);
  }

  /** One round: refresh when due, hand the pass to the agent, and schedule the next round. Returns the wait. */
  async tick(): Promise<number> {
    const now = this.now();
    let failed = false;
    if (!this.held || this.held.expiresAtMs - now <= REFRESH_BEFORE_MS) {
      const r = await this.d.fetchPass().catch(() => null);
      if (!r) {
        failed = true;
        if (this.held && this.held.expiresAtMs <= this.now()) this.held = null;
      } else {
        this.held = r.pass && typeof r.expiresAtMs === "number" && r.expiresAtMs > this.now() ? { pass: r.pass, expiresAtMs: r.expiresAtMs } : null;
      }
    }
    if (!this.running) return 0;
    const pushed = await this.d.pushPass(this.held?.pass ?? null).catch(() => false);
    if (!pushed) failed = true;
    const wait = this.held
      ? failed ? RETRY_SOON_MS : Math.min(REPUSH_EVERY_MS, Math.max(RETRY_SOON_MS, this.held.expiresAtMs - this.now() - REFRESH_BEFORE_MS))
      : failed ? RETRY_MS : NO_PASS_RECHECK_MS;
    if (this.running) {
      if (this.timer !== null) this.clearTimer(this.timer);
      this.timer = this.setTimer(() => void this.tick(), wait);
    }
    return wait;
  }
}

let keeper: PriorityPassKeeper | null = null;
let generation = 0;

/** Signed in (App.svelte): keep this account's pass at the local agent. */
export async function startPriorityPass(): Promise<void> {
  if (keeper) return;
  const mine = ++generation;
  const { fetchPriorityPass, idePushPriorityPass } = await import("./api");
  if (mine !== generation || keeper) return;
  keeper = new PriorityPassKeeper({ fetchPass: fetchPriorityPass, pushPass: idePushPriorityPass });
  keeper.start();
}

/** Signed out. */
export function stopPriorityPass(): void {
  generation++;
  keeper?.stop();
  keeper = null;
}
