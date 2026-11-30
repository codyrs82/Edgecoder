// Cloud workspaces for Code chats (docs/cloud-workspaces.md, Phase 2). While this Mac was away a
// Code chat may have continued in the cloud: its turns arrive through chat sync (marked
// `ranIn: "cloud"`), and the hand-back ("Continued in the cloud: 3 turns, 2 commits on
// edgecoder/cloud/abc123") is offered here with Pull. Before running a turn after being away the
// app asks the portal for the chat's lease, so the cloud and this Mac never run the chat at once.
import type { ChatMessage } from "./types";

export interface CloudHandback {
  turns: number;
  commits: number;
  branch: string;
  repo?: string;
  epoch?: number;
  text?: string;
}

/** The newest hand-back in a chat's messages, unless it was dismissed (by its epoch). */
export function latestHandback(messages: ChatMessage[], dismissedEpoch: number | null = null): (CloudHandback & { messageId: string }) | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const h = messages[i].syncExtra?.cloudHandback as Partial<CloudHandback> | undefined;
    if (!h || typeof h.branch !== "string" || !h.branch.startsWith("edgecoder/cloud/")) continue;
    if (dismissedEpoch !== null && h.epoch === dismissedEpoch) return null;
    return {
      messageId: messages[i].id,
      turns: Number(h.turns) || 0,
      commits: Number(h.commits) || 0,
      branch: h.branch,
      ...(typeof h.repo === "string" ? { repo: h.repo } : {}),
      ...(typeof h.epoch === "number" ? { epoch: h.epoch } : {}),
    };
  }
  return null;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function handbackLine(h: Pick<CloudHandback, "turns" | "commits" | "branch">): string {
  return `Continued in the cloud: ${plural(h.turns, "turn")}, ${plural(h.commits, "commit")} on ${h.branch}`;
}

/** Whether a message ran in the cloud (its turn says so). */
export function ranInCloud(m: ChatMessage): boolean {
  return m.syncExtra?.ranIn === "cloud";
}

/**
 * Notices this app was away (asleep, offline, or just started): a clock tick that comes late means
 * the machine slept. Each chat is checked once after each time away.
 */
export class AwayTracker {
  private lastTick: number;
  private awaySince: number;
  private readonly checked = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now, private readonly gapMs = 2 * 60_000) {
    this.lastTick = now();
    // Just started: the chat may have continued in the cloud while the app was closed.
    this.awaySince = this.lastTick;
  }

  /** Call every ~30 s (and when the network comes back). */
  tick(online = true): void {
    const t = this.now();
    if (!online || t - this.lastTick > this.gapMs) this.awaySince = t;
    this.lastTick = t;
  }

  needsCheck(conversationId: string): boolean {
    this.tick();
    const at = this.checked.get(conversationId);
    return at === undefined || at < this.awaySince;
  }

  markChecked(conversationId: string): void {
    this.checked.set(conversationId, this.now());
  }
}

/** The app's one tracker (every Code chat panel shares it). */
export const awayTracker = new AwayTracker();

export type LeaseGate = { ok: true; handback: CloudHandback | null } | { ok: false; message: string };

/**
 * Before a Code turn: after being away, ask the portal for the chat's lease. A cloud turn that's
 * still stopping is waited for (up to ~30 s). A portal that can't be reached, or a signed-out app,
 * never blocks this Mac.
 */
export async function leaseBeforeTurn(
  conversationId: string,
  tracker: AwayTracker,
  ask: (conversationId: string) => Promise<{ ok: boolean; handback?: CloudHandback | null }>,
  opts: { sleep?: (ms: number) => Promise<void>; tries?: number } = {},
): Promise<LeaseGate> {
  if (!tracker.needsCheck(conversationId)) return { ok: true, handback: null };
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const tries = opts.tries ?? 6;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await ask(conversationId);
      tracker.markChecked(conversationId);
      return { ok: true, handback: r.handback ?? null };
    } catch (err) {
      const e = err as { status?: number; code?: string };
      if (e.status === 409 && e.code === "cloud_running") {
        await sleep(5_000);
        continue;
      }
      // Unreachable, signed out, an older portal: go ahead on this Mac.
      tracker.markChecked(conversationId);
      return { ok: true, handback: null };
    }
  }
  return { ok: false, message: "A turn is still finishing in the cloud. Try again in a moment." };
}

/** "Not now" for a hand-back, kept per chat on this computer. */
export function dismissedEpoch(conversationId: string): number | null {
  try {
    const v = Number(localStorage.getItem(`codeCloudDismissed:${conversationId}`));
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

export function dismissHandback(conversationId: string, epoch: number | undefined): void {
  try {
    localStorage.setItem(`codeCloudDismissed:${conversationId}`, String(epoch ?? Date.now()));
  } catch {
    /* private mode */
  }
}
