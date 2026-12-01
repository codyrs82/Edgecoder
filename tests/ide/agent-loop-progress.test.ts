import { describe, expect, it } from "vitest";
import { runAgentLoop, type ChatFn, type ChatMessage } from "../../src/apps/ide/agent-loop.js";
import { agentStepCeiling, DEFAULT_MAX_STEPS, ProgressGuard, REPEAT_STEPS, STALE_STEPS } from "../../src/apps/ide/progress-guard.js";
import type { IdeStreamEvent } from "../../src/apps/ide/tool-types.js";

type Call = { name: string; arguments: Record<string, unknown> };

/** A model that makes `steps[i]`'s calls on call i, then answers "Done." */
function model(steps: Call[][]) {
  const seen: ChatMessage[][] = [];
  const chat: ChatFn = async (req, onDelta) => {
    seen.push(structuredClone(req.messages));
    const calls = steps[seen.length - 1];
    if (calls) return { content: "", toolCalls: calls };
    onDelta?.("Done.");
    return { content: "Done.", toolCalls: [] };
  };
  return { chat, seen };
}

const textOf = (events: IdeStreamEvent[]) => events.filter((e) => e.type === "text").map((e) => (e as { content: string }).content).join("");

async function run(steps: Call[][], runTool: (tool: string, args: Record<string, unknown>) => Promise<string>, extra: Record<string, unknown> = {}) {
  const { chat, seen } = model(steps);
  const events: IdeStreamEvent[] = [];
  await runAgentLoop({ chat, systemPrompt: () => "sys", messages: [{ role: "user", content: "do the work" }], sendEvent: (e) => events.push(e), isCancelled: () => false, runTool, native: true, ...extra });
  return { seen, events, text: textOf(events) };
}

describe("agent loop: no small step cap", () => {
  it("the default ceiling is 500, and EDGECODER_AGENT_MAX_STEPS sets it", () => {
    expect(DEFAULT_MAX_STEPS).toBe(500);
    expect(agentStepCeiling({})).toBe(500);
    expect(agentStepCeiling({ EDGECODER_AGENT_MAX_STEPS: "1200" })).toBe(1200);
    expect(agentStepCeiling({ EDGECODER_AGENT_MAX_STEPS: "0" })).toBe(500);
    expect(agentStepCeiling({ EDGECODER_AGENT_MAX_STEPS: "lots" })).toBe(500);
  });

  it("runs well past 40 steps while each step learns something new, and finishes", async () => {
    const steps = Array.from({ length: 75 }, (_, i) => [{ name: "read_file", arguments: { path: `src/f${i}.ts` } }]);
    const { seen, text } = await run(steps, async (_t, args) => `contents of ${String(args.path)}`);
    expect(seen).toHaveLength(76);
    expect(text).toBe("Done.");
    expect(text).not.toMatch(/Stopped/);
  });

  it("reaching the ceiling says what happened plainly", async () => {
    const steps = Array.from({ length: 10 }, (_, i) => [{ name: "read_file", arguments: { path: `f${i}.ts` } }]);
    const { seen, text } = await run(steps, async (_t, args) => String(args.path), { maxIterations: 6 });
    expect(seen).toHaveLength(6);
    expect(text).toMatch(/Stopped after 6 steps without finishing: that's the safety limit for one reply\. Reply "continue" to pick up where it left off\./);
  });

  it("a caller's own ceiling note replaces the default one (a bit's maxTurns)", async () => {
    const steps = Array.from({ length: 5 }, (_, i) => [{ name: "read_file", arguments: { path: `f${i}.ts` } }]);
    const { text } = await run(steps, async (_t, args) => String(args.path), { maxIterations: 2, ceilingNote: (n: number) => `limit ${n}` });
    expect(text).toMatch(/limit 2$/);
  });
});

describe("agent loop: stuck detection", () => {
  it("tells the model once, then stops, when it repeats the same call with the same result", async () => {
    const same = [{ name: "read_file", arguments: { path: "src/SettingsView.swift" } }];
    const { seen, text } = await run(Array.from({ length: 100 }, () => same), async () => "struct SettingsView {}");
    // One new read, REPEAT_STEPS repeats (then the note), REPEAT_STEPS more (then the stop).
    expect(seen).toHaveLength(1 + 2 * REPEAT_STEPS);
    const nudged = seen[REPEAT_STEPS + 1].some((m) => m.content.includes("[EdgeCoder: You repeated the same call, read_file(src/SettingsView.swift), 5 times in a row"));
    expect(nudged).toBe(true);
    expect(text).toMatch(/_Stopped: the agent was going in circles \(read_file\(src\/SettingsView\.swift\) repeated 5 times in a row with the same result\) without making progress\./);
    expect(text).not.toMatch(/safety limit/);
  });

  it("argument order doesn't hide a repeat", async () => {
    const steps = Array.from({ length: 100 }, (_, i) => [{ name: "search_files", arguments: i % 2 ? { pattern: "x", path: "src" } : { path: "src", pattern: "x" } }]);
    const { seen, text } = await run(steps, async () => "src/a.ts:1: x");
    expect(seen).toHaveLength(1 + 2 * REPEAT_STEPS);
    expect(text).toMatch(/going in circles/);
  });

  it("stops after a long run of steps that only repeat earlier calls (A, B, C, A, B, C…)", async () => {
    const paths = ["a.ts", "b.ts", "c.ts"];
    const steps = Array.from({ length: 200 }, (_, i) => [{ name: "read_file", arguments: { path: paths[i % 3] } }]);
    const { seen, text } = await run(steps, async (_t, args) => `body of ${String(args.path)}`);
    // Three new reads, STALE_STEPS stale ones (the note), STALE_STEPS more (the stop).
    expect(seen).toHaveLength(3 + 2 * STALE_STEPS);
    expect(text).toMatch(/going in circles \(12 steps in a row that only repeated earlier calls with the same results\)/);
  });

  it("a command whose output changes is progress (polling a build), and so is an edit", async () => {
    let n = 0;
    const poll = Array.from({ length: 30 }, () => [{ name: "run_shell", arguments: { command: "npm test" } }]);
    const r1 = await run(poll, async () => `run ${n++}`);
    expect(r1.text).toBe("Done.");
    // Read, edit, read the same file again, test again (same output), over and over: edits reset the count.
    const cycle = Array.from({ length: 60 }, (_, i) => [
      i % 3 === 0 ? { name: "read_file", arguments: { path: "a.ts" } } : i % 3 === 1 ? { name: "edit_file", arguments: { path: "a.ts", old_string: "a", new_string: "b" } } : { name: "run_shell", arguments: { command: "npm test" } },
    ]);
    const r2 = await run(cycle, async (tool) => (tool === "edit_file" ? "Edited a.ts" : "same output"));
    expect(r2.text).toBe("Done.");
  });

  it("failing calls repeated with the same error count as stuck too", async () => {
    const steps = Array.from({ length: 100 }, () => [{ name: "edit_file", arguments: { path: "a.ts", old_string: "zzz", new_string: "y" } }]);
    const { seen, text } = await run(steps, async () => "[Error]: old_string not found in a.ts");
    expect(seen.length).toBeLessThanOrEqual(1 + 2 * REPEAT_STEPS);
    expect(text).toMatch(/going in circles/);
  });

  it("helper polling (await_tentacles) never counts", () => {
    const g = new ProgressGuard();
    for (let i = 0; i < 50; i++) {
      g.noteCall("await_tentacles", { timeoutS: 30 }, "still running");
      expect(g.endStep().action).toBe("go");
    }
  });
});

describe("agent loop: fewer wasted re-reads", () => {
  const FILE = ["export function alpha() {}", "export class Beta {}", ...Array.from({ length: 80 }, (_, i) => `// line ${i} ${"x".repeat(30)}`)].join("\n");

  it("an unchanged re-read gets a short 'unchanged since step N' pointer instead of the file", async () => {
    const steps = [[{ name: "read_file", arguments: { path: "a.ts" } }], [{ name: "read_file", arguments: { path: "a.ts" } }]];
    const { seen } = await run(steps, async () => FILE, { waste: {} });
    const last = seen.at(-1)!;
    const results = last.filter((m) => m.role === "tool").map((m) => m.content);
    expect(results[0]).toBe(FILE);
    expect(results[1]).toMatch(/^\[Unchanged since step 1: a\.ts is exactly what read_file returned at step 1/);
  });

  it("a compacted read keeps the file's key facts, so the model needn't read it again", async () => {
    // A paid lead acting on waste compacts older tool results to their labels after re-reads.
    let v = 0;
    const steps = [["a.ts"], ["b.ts"], ["a.ts"], ["b.ts"], ["c.ts"], ["d.ts"], ["e.ts"], ["f.ts"]].map(([p]) => [{ name: "read_file", arguments: { path: p } }]);
    const { seen } = await run(steps, async (_t, args) => `// ${String(args.path)} v${v++}\n${FILE}`, { waste: { act: true } });
    const compacted = seen.at(-1)!.filter((m) => m.content.startsWith("[Earlier result, compacted: read_file(a.ts)"));
    expect(compacted.length).toBeGreaterThan(0);
    expect(compacted[0].content).toMatch(/export function alpha\(\) \{\} \| export class Beta \{\}/);
    expect(compacted[0].content).toMatch(/only if you need its exact output/);
  });
});
