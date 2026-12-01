// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * How long one agent reply (agent-loop.ts) may run. There is no small fixed step cap: a reply runs
 * until the model finishes, the user stops it, a cost guard stops it (cSats balance, a bit's or a
 * cloud session's budget), or one of these:
 *
 * - The safety ceiling: EDGECODER_AGENT_MAX_STEPS model calls (default 500). Only a runaway reaches it.
 * - No progress (ProgressGuard): the model keeps making calls that tell it nothing new. A call is
 *   "nothing new" when the same tool with the same arguments already returned exactly the same
 *   result since the last successful edit. A step (one model reply) whose calls are all like that is
 *   a stale step. REPEAT_STEPS stale steps in a row that are the very same call(s), or
 *   STALE_STEPS stale steps in a row of any mix, count as stuck. The first time, the model gets a
 *   note to change approach (and the counts start over); the second time, the reply stops with a
 *   short message.
 *
 * Helper calls (delegate, await_tentacles, cancel_tentacle) are polling by design and never count.
 */

import { createHash } from "node:crypto";
import { TENTACLE_TOOLS, type ToolName } from "./tool-types.js";

/** The ceiling when nothing sets one (env EDGECODER_AGENT_MAX_STEPS). */
export const DEFAULT_MAX_STEPS = 500;
/**
 * A helper's ceiling (tentacles.ts): helpers do one narrow piece while the lead waits, so one still
 * going after this many steps is a runaway. Still far above a real lookup or fix.
 */
export const HELPER_MAX_STEPS = 150;
/** Stale steps in a row that are the same call(s) with the same result(s). */
export const REPEAT_STEPS = 5;
/** Stale steps in a row of any mix (A, B, A, B…: every result already seen). */
export const STALE_STEPS = 12;

/** The step ceiling: EDGECODER_AGENT_MAX_STEPS when it's a whole number from 1 up, else DEFAULT_MAX_STEPS. */
export function agentStepCeiling(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.EDGECODER_AGENT_MAX_STEPS?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_MAX_STEPS;
}

/** What the user reads when a reply reaches the ceiling. */
export function ceilingNote(steps: number): string {
  return `_Stopped after ${steps} steps without finishing: that's the safety limit for one reply. Reply "continue" to pick up where it left off._`;
}

/** What the model hears the first time it looks stuck. */
export function stuckNudge(what: string): string {
  return `[EdgeCoder: ${what}, and nothing has changed in between. Repeating it won't give anything new: use what you already have, try a different approach, or finish with a summary of where things stand.]`;
}

/** What the user reads when the reply stops for lack of progress. */
export function stuckNote(what: string): string {
  return `_Stopped: the agent was going in circles (${what}) without making progress. Reply with more direction, or "continue" to let it try again._`;
}

/** Arguments in a stable form (object keys sorted), so the same call always gives the same key. */
function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])]));
  return v;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** "read_file(src/a.ts)" for the messages. */
function describe(tool: string, args: Record<string, unknown>): string {
  const main = args.path ?? args.command ?? args.pattern ?? args.query ?? args.url ?? "";
  const s = String(main);
  return s ? `${tool}(${s.length > 80 ? `${s.slice(0, 79)}…` : s})` : tool;
}

const EDIT_TOOLS = new Set(["write_file", "edit_file"]);
const FAILED = /^\[(Error|Rejected|Refused)\]/;

export type ProgressVerdict = { action: "go" } | { action: "nudge"; message: string } | { action: "stop"; message: string };

export class ProgressGuard {
  /** call key + result hash, since the last successful edit. */
  private seen = new Map<string, number>();
  private step: { keys: string[]; stale: boolean; counted: boolean; first: string } = { keys: [], stale: true, counted: false, first: "" };
  private lastSig = "";
  private repeatRun = 0;
  private staleRun = 0;
  private nudged = false;

  /** One tool call and its result (as the tool returned it). */
  noteCall(tool: ToolName | string, args: Record<string, unknown>, result: string): void {
    if (TENTACLE_TOOLS.has(tool as ToolName)) return;
    this.step.counted = true;
    if (EDIT_TOOLS.has(tool) && !FAILED.test(result)) {
      // A change: everything read before may read differently now.
      this.seen.clear();
      this.step.stale = false;
      this.step.keys.push(`edit:${hash(JSON.stringify(stable(args)))}`);
      return;
    }
    const callKey = `${tool}:${hash(JSON.stringify(stable(args)))}`;
    const key = `${callKey}#${hash(result)}`;
    const n = (this.seen.get(key) ?? 0) + 1;
    this.seen.set(key, n);
    if (n === 1) this.step.stale = false;
    this.step.keys.push(key);
    if (!this.step.first) this.step.first = describe(tool, args);
  }

  /** The step (one model reply and its calls) is over: go on, nudge the model once, or stop. */
  endStep(): ProgressVerdict {
    const s = this.step;
    this.step = { keys: [], stale: true, counted: false, first: "" };
    // Only helper calls (or none): neither progress nor repetition.
    if (!s.counted) return { action: "go" };
    if (!s.stale) {
      this.staleRun = 0;
      this.repeatRun = 0;
      this.lastSig = "";
      return { action: "go" };
    }
    this.staleRun++;
    const sig = [...s.keys].sort().join("|");
    this.repeatRun = sig === this.lastSig ? this.repeatRun + 1 : 1;
    this.lastSig = sig;
    let model: string | null = null;
    let user = "";
    if (this.repeatRun >= REPEAT_STEPS) {
      model = `You repeated the same call, ${s.first}, ${this.repeatRun} times in a row and got the same result each time`;
      user = `${s.first} repeated ${this.repeatRun} times in a row with the same result`;
    } else if (this.staleRun >= STALE_STEPS) {
      model = `Your last ${this.staleRun} steps only repeated calls you had already made, with the same results`;
      user = `${this.staleRun} steps in a row that only repeated earlier calls with the same results`;
    }
    if (!model) return { action: "go" };
    this.staleRun = 0;
    this.repeatRun = 0;
    this.lastSig = "";
    if (!this.nudged) {
      this.nudged = true;
      return { action: "nudge", message: stuckNudge(model) };
    }
    return { action: "stop", message: stuckNote(user) };
  }
}
