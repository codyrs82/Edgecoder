import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SwarmQueue } from "../../src/swarm/queue.js";
import type { Subtask } from "../../src/common/types.js";

/*
 * Plans step 3 (docs/plans-design.md): waiting model calls go by the buyer's plan (top, then
 * priority, then standard), aged so a standard call is never starved, with today's order when no
 * call carries a plan rank, and a call held for its host (prompt-cache affinity) still going there.
 */
const policy = { allowIdleOnly: false, maxCpuPercent: 100, maxMemoryMb: 4096 } as any;
const AGING = 5_000;

function call(taskId: string, account = taskId): Omit<Subtask, "id"> {
  return {
    taskId,
    kind: "inference",
    language: "python",
    input: "{}",
    timeoutMs: 60_000,
    snapshotRef: "inference",
    requestedModel: "m",
    projectMeta: { projectId: `inference:${account}`, resourceClass: "gpu", priority: 60 },
  };
}

function drain(q: SwarmQueue, agent = "a1"): string[] {
  const out: string[] = [];
  for (let s = q.claim(agent, "m"); s; s = q.claim(agent, "m")) out.push(s.taskId);
  return out;
}

describe("queue priority from the buyer's plan", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => vi.useRealTimers());

  it("takes top, then priority, then standard among calls waiting together", () => {
    const q = new SwarmQueue(null, {}, { planAgingMs: AGING });
    q.registerAgent("a1", policy);
    q.enqueueSubtask(call("free"));
    q.enqueueSubtask(call("max"), { planRank: 1 });
    q.enqueueSubtask(call("ultra"), { planRank: 2 });
    q.enqueueSubtask(call("pro"));
    expect(drain(q)).toEqual(["ultra", "max", "free", "pro"]);
  });

  it("keeps today's order when no call carries a plan rank", () => {
    const ranked = new SwarmQueue(null, {}, { planAgingMs: AGING });
    const plain = new SwarmQueue(null, {}, { planAgingMs: 0 });
    for (const q of [ranked, plain]) {
      q.registerAgent("a1", policy);
      for (const id of ["c1", "c2", "c3"]) q.enqueueSubtask(call(id));
      vi.advanceTimersByTime(30_000);
      q.enqueueSubtask(call("c4"));
    }
    expect(drain(ranked)).toEqual(["c1", "c2", "c3", "c4"]);
    expect(drain(plain)).toEqual(["c1", "c2", "c3", "c4"]);
  });

  it("ignores plan rank when aging is 0 (PLAN_PRIORITY_AGING_MS=0)", () => {
    const q = new SwarmQueue(null, {}, { planAgingMs: 0 });
    q.registerAgent("a1", policy);
    q.enqueueSubtask(call("free"));
    q.enqueueSubtask(call("ultra"), { planRank: 2 });
    expect(drain(q)).toEqual(["free", "ultra"]);
  });

  it("does not starve a standard call: after 2 aging steps it competes with top calls and, older, goes first", () => {
    const q = new SwarmQueue(null, {}, { planAgingMs: AGING });
    q.registerAgent("a1", policy);
    q.enqueueSubtask(call("free"));
    // A stream of top calls keeps arriving; one host takes one call per second.
    const order: string[] = [];
    for (let i = 0; i < 20; i++) {
      q.enqueueSubtask(call(`ultra-${i}`, "ultra"), { planRank: 2 });
      const s = q.claim("a1", "m");
      if (s) {
        order.push(s.taskId);
        q.complete({ subtaskId: s.id, taskId: s.taskId, agentId: "a1", ok: true, output: "", durationMs: 1 } as any);
      }
      vi.advanceTimersByTime(1_000);
    }
    const at = order.indexOf("free");
    expect(at).toBeGreaterThanOrEqual(0);
    // Waited at most 2 × aging (10 s at one call a second), plus the one it ties with.
    expect(at).toBeLessThanOrEqual(2 * (AGING / 1_000) + 1);
    expect(at).toBeGreaterThan(0);
  });

  it("a priority call ages to top after one step", () => {
    const q = new SwarmQueue(null, {}, { planAgingMs: AGING });
    q.registerAgent("a1", policy);
    q.enqueueSubtask(call("max"), { planRank: 1 });
    vi.advanceTimersByTime(AGING);
    q.enqueueSubtask(call("ultra"), { planRank: 2 });
    // Equal rank now: the older call goes first.
    expect(drain(q)).toEqual(["max", "ultra"]);
  });

  it("clamps a rank out of range and remembers it per item", () => {
    const q = new SwarmQueue(null, {}, { planAgingMs: AGING });
    const a = q.enqueueSubtask(call("x"), { planRank: 9 });
    const b = q.enqueueSubtask(call("y"), { planRank: -3 });
    expect(q.planRankOf(a.id)).toBe(2);
    expect(q.planRankOf(b.id)).toBe(0);
  });

  it("keeps prompt-cache affinity: a call held for this host is claimed before a higher-tier call", () => {
    const q = new SwarmQueue(null, {}, { planAgingMs: AGING });
    q.registerAgent("a1", policy);
    const held = q.enqueueSubtask(call("free-held"));
    q.enqueueSubtask(call("ultra"), { planRank: 2 });
    // routes/tasks.ts /pull: first the calls preferred for this agent, then anything it may take.
    const heldFor = new Set([held.id]);
    const first = q.claim("a1", "m", "a1", (s) => heldFor.has(s.id)) ?? q.claim("a1", "m");
    expect(first?.taskId).toBe("free-held");
    expect(q.claim("a1", "m")?.taskId).toBe("ultra");
  });

  it("never lets plan rank pick a call this host may not take", () => {
    const q = new SwarmQueue(null, {}, { planAgingMs: AGING });
    q.registerAgent("a1", policy);
    q.enqueueSubtask(call("free"));
    q.enqueueSubtask(call("ultra"), { planRank: 2, excludeAgents: ["a1"] });
    expect(q.claim("a1", "m")?.taskId).toBe("free");
    expect(q.claim("a1", "m")).toBeUndefined();
  });
});
