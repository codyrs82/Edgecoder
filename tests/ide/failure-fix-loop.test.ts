import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FIX_MODEL_TRIES, makeToolRunner, runAgentLoop, toolSchemas, type ChatFn, type ChatMessage, type ChatResult } from "../../src/apps/ide/agent-loop.js";
import { projectFailureDigest, readProjectSource, fixRerunEnabled, fixSmallModelEnabled } from "../../src/apps/ide/failure-feedback.js";
import type { IdeStreamEvent } from "../../src/apps/ide/tool-types.js";
import { FAILURE_DIGEST_HEADER } from "../../src/common/failure-digest.js";
import type { Decision } from "../../src/apps/ide/permission-policy.js";

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "failure-fix-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/math.ts"), ["export function add(a: number, b: number): number {", "  return a - b;", "}", ""].join("\n"));
  writeFileSync(join(root, ".env"), "SECRET=1\n");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const TSC_FAIL = JSON.stringify({ stdout: "src/math.ts(2,3): error TS2322: Type 'string' is not assignable to type 'number'.", stderr: "", exit_code: 2 });
const PASS = JSON.stringify({ stdout: "ok", stderr: "", exit_code: 0 });

function scripted(replies: ChatResult[]) {
  const seen: ChatMessage[][] = [];
  const chat: ChatFn = async (req) => {
    seen.push(structuredClone(req.messages));
    const next = replies.shift();
    if (!next) throw new Error("no more replies");
    return next;
  };
  return { chat, seen };
}

function runner(o: { shell: string[]; decide?: (tool: string) => Decision; events?: IdeStreamEvent[]; approvals?: string[] }) {
  const outputs = [...o.shell];
  const executed: string[] = [];
  const run = makeToolRunner({
    execute: async (tool, args) => {
      executed.push(`${tool}:${String(args.command ?? args.path ?? "")}`);
      if (tool === "run_shell") return { result: outputs.shift() ?? PASS };
      return { result: "Edited src/math.ts — replaced 12 chars" };
    },
    sendEvent: (e) => o.events?.push(e),
    waitForApproval: async (_id, tool) => {
      o.approvals?.push(tool);
      return true;
    },
    captureBeforeWrite: () => null,
    turnId: "t",
    decide: (tool) => o.decide?.(tool) ?? { action: "run", reason: "test" },
    failureDigest: projectFailureDigest(root),
    autoRerun: true,
  });
  return { run, executed };
}

describe("tool runner: failure digests", () => {
  it("puts the digest and the nudge first, with source lines, and tells the app", async () => {
    const events: IdeStreamEvent[] = [];
    const { run } = runner({ shell: [TSC_FAIL], events });
    const text = await run("run_shell", { command: "npx tsc --noEmit" });
    expect(text.startsWith(`${FAILURE_DIGEST_HEADER} \`npx tsc --noEmit\` failed (exit 2) · tsc`)).toBe(true);
    expect(text).toContain("src/math.ts:2:3: TS2322");
    expect(text).toContain("> 2 |   return a - b;");
    expect(text).toContain("edit_file on src/math.ts with an exact old_string/new_string");
    expect(text).toContain("EdgeCoder re-runs the same command after your edit.");
    expect(text).toContain("Raw output (cut to its head and tail):");
    const out = events.find((e) => e.type === "shell_output") as Extract<IdeStreamEvent, { type: "shell_output" }>;
    expect(out.digest?.startsWith(FAILURE_DIGEST_HEADER)).toBe(true);
  });

  it("doesn't promise a re-run for a command the user had to approve", async () => {
    const { run } = runner({ shell: [TSC_FAIL], decide: () => ({ action: "ask", reason: "asks" }) });
    const text = await run("run_shell", { command: "npx tsc --noEmit" });
    expect(text).toContain("Then run the same command again to check.");
  });

  it("leaves passing commands alone", async () => {
    const { run } = runner({ shell: [PASS] });
    expect(await run("run_shell", { command: "npm test" })).toBe(PASS);
  });

  it("unattended runs only what the mode runs without asking", async () => {
    const approvals: string[] = [];
    const ask = runner({ shell: [PASS], decide: () => ({ action: "ask", reason: "asks" }), approvals });
    expect(await ask.run.unattended("run_shell", { command: "npm test" })).toBeNull();
    expect(ask.executed).toEqual([]);
    expect(approvals).toEqual([]);
    const refuse = runner({ shell: [PASS], decide: () => ({ action: "refuse", reason: "no" }) });
    expect(await refuse.run.unattended("run_shell", { command: "npm test" })).toBeNull();
    const ok = runner({ shell: [PASS] });
    expect(await ok.run.unattended("run_shell", { command: "npm test" })).toBe(PASS);
  });
});

describe("readProjectSource", () => {
  it("reads project files only: no secrets, no escapes, no .git", () => {
    expect(readProjectSource(root, "src/math.ts")).toContain("return a - b;");
    expect(readProjectSource(root, ".env")).toBeNull();
    expect(readProjectSource(root, "../etc/passwd")).toBeNull();
    expect(readProjectSource(root, "/etc/passwd")).toBeNull();
    expect(readProjectSource(root, ".git/config")).toBeNull();
    const outside = mkdtempSync(join(tmpdir(), "failure-out-"));
    writeFileSync(join(outside, "x.ts"), "secret");
    symlinkSync(outside, join(root, "link"));
    expect(readProjectSource(root, "link/x.ts")).toBeNull();
    rmSync(outside, { recursive: true, force: true });
  });

  it("switches", () => {
    expect(fixRerunEnabled({})).toBe(true);
    expect(fixRerunEnabled({ EDGECODER_FIX_RERUN: "0" })).toBe(false);
    expect(fixSmallModelEnabled({})).toBe(false);
    expect(fixSmallModelEnabled({ EDGECODER_FIX_SMALL_MODEL: "1" })).toBe(true);
  });
});

const failCall = { content: "", toolCalls: [{ name: "run_shell", arguments: { command: "npx tsc --noEmit", timeout: 120 } }] };
const editCall = { content: "", toolCalls: [{ name: "edit_file", arguments: { path: "src/math.ts", old_string: "a - b", new_string: "a + b" } }] };
const done = { content: "Fixed.", toolCalls: [] };

describe("runAgentLoop: automatic re-run after a fix", () => {
  it("re-runs the failed command once after the edit, with its original arguments", async () => {
    const { run, executed } = runner({ shell: [TSC_FAIL, PASS] });
    const rerunArgs: Array<Record<string, unknown>> = [];
    const { chat, seen } = scripted([failCall, editCall, done]);
    const events: IdeStreamEvent[] = [];
    await runAgentLoop({
      chat,
      systemPrompt: () => "sys",
      messages: [{ role: "user", content: "fix the build" }],
      sendEvent: (e) => events.push(e),
      isCancelled: () => false,
      runTool: run,
      native: true,
      autoFix: {
        rerun: (args) => {
          rerunArgs.push(args);
          return run.unattended("run_shell", args);
        },
      },
    });
    expect(executed).toEqual(["run_shell:npx tsc --noEmit", "edit_file:src/math.ts", "run_shell:npx tsc --noEmit"]);
    expect(rerunArgs).toEqual([{ command: "npx tsc --noEmit", timeout: 120 }]);
    // The model's third call sees the re-run's result on the edit's result.
    const last = seen[2][seen[2].length - 1];
    expect(last.role).toBe("tool");
    expect(last.content).toContain("[EdgeCoder re-ran `npx tsc --noEmit` after your edit (automatic re-run 1/3)]:");
    expect(last.content).toContain('"exit_code":0');
    expect(events.some((e) => e.type === "status" && /Re-running `npx tsc --noEmit` after the fix \(1\/3\)/.test(e.message))).toBe(true);
  });

  it("stops after the cap and says so once", async () => {
    const { run, executed } = runner({ shell: Array(10).fill(TSC_FAIL) });
    const { chat, seen } = scripted([failCall, editCall, editCall, editCall, editCall, done]);
    await runAgentLoop({ chat, systemPrompt: () => "sys", messages: [{ role: "user", content: "fix" }], sendEvent: () => {}, isCancelled: () => false, runTool: run, native: true, autoFix: { rerun: (a) => run.unattended("run_shell", a), max: 3 } });
    expect(executed.filter((x) => x.startsWith("run_shell"))).toHaveLength(4); // 1 + 3 re-runs
    const notes = seen.flat().filter((m) => m.content.includes("still fails after 3 automatic re-runs"));
    expect(new Set(notes.map((m) => m.content)).size).toBe(1);
  });

  it("never re-runs a command that would ask, and never in Plan mode", async () => {
    const approvals: string[] = [];
    const asked = runner({ shell: [TSC_FAIL], decide: (tool) => (tool === "run_shell" ? { action: "ask", reason: "asks" } : { action: "run", reason: "ok" }), approvals });
    const a = scripted([failCall, editCall, done]);
    await runAgentLoop({ chat: a.chat, systemPrompt: () => "sys", messages: [{ role: "user", content: "fix" }], sendEvent: () => {}, isCancelled: () => false, runTool: asked.run, native: true, autoFix: { rerun: (x) => asked.run.unattended("run_shell", x) } });
    expect(asked.executed.filter((x) => x.startsWith("run_shell"))).toHaveLength(1);
    expect(approvals).toEqual(["run_shell"]);

    let reruns = 0;
    const plan = runner({ shell: [TSC_FAIL] });
    const p = scripted([failCall, editCall, done]);
    await runAgentLoop({ chat: p.chat, systemPrompt: () => "sys", messages: [{ role: "user", content: "fix" }], sendEvent: () => {}, isCancelled: () => false, runTool: plan.run, native: true, plan: true, autoFix: { rerun: async () => { reruns++; return null; } } });
    expect(reruns).toBe(0);
  });

  it("text mode re-runs too", async () => {
    const { run, executed } = runner({ shell: [TSC_FAIL, PASS] });
    const block = (tool: string, args: object) => "```tool_call\n" + JSON.stringify({ tool, args }) + "\n```";
    const { chat } = scripted([
      { content: block("run_shell", { command: "npx tsc --noEmit" }), toolCalls: [] },
      { content: block("edit_file", { path: "src/math.ts", old_string: "a - b", new_string: "a + b" }), toolCalls: [] },
      { content: "Fixed.", toolCalls: [] },
    ]);
    await runAgentLoop({ chat, systemPrompt: () => "sys", messages: [{ role: "user", content: "fix" }], sendEvent: () => {}, isCancelled: () => false, runTool: run, native: false, autoFix: { rerun: (a) => run.unattended("run_shell", a) } });
    expect(executed.filter((x) => x.startsWith("run_shell"))).toHaveLength(2);
  });
});

describe("runAgentLoop: the fix model", () => {
  it("makes the fix from the digest alone, then the session model goes on", async () => {
    const { run, executed } = runner({ shell: [TSC_FAIL, PASS] });
    const lead = scripted([failCall, done]);
    const small = scripted([editCall]);
    const smallTools: string[][] = [];
    const fixChat: ChatFn = async (req, d) => {
      smallTools.push((req.tools ?? []).map((t) => t.function.name));
      return small.chat(req, d);
    };
    await runAgentLoop({ chat: lead.chat, systemPrompt: () => "sys", messages: [{ role: "user", content: "fix" }], sendEvent: () => {}, isCancelled: () => false, runTool: run, native: true, tools: toolSchemas(), autoFix: { rerun: (a) => run.unattended("run_shell", a), fixChat } });
    expect(executed).toEqual(["run_shell:npx tsc --noEmit", "edit_file:src/math.ts", "run_shell:npx tsc --noEmit"]);
    expect(smallTools).toEqual([["edit_file"]]);
    // It saw only its prompt and the digest.
    expect(small.seen[0]).toHaveLength(2);
    expect(small.seen[0][1].content.startsWith(FAILURE_DIGEST_HEADER)).toBe(true);
    expect(lead.seen).toHaveLength(2);
    expect(lead.seen[1][lead.seen[1].length - 1].content).toContain("automatic re-run 1/3");
  });

  it(`hands back to the session model after ${FIX_MODEL_TRIES} failed fixes`, async () => {
    const { run } = runner({ shell: Array(10).fill(TSC_FAIL) });
    const lead = scripted([failCall, editCall, done]);
    let smallCalls = 0;
    const fixChat: ChatFn = async () => {
      smallCalls++;
      return { content: "", toolCalls: [{ name: "edit_file", arguments: { path: "src/math.ts", old_string: "x", new_string: "y" } }] };
    };
    await runAgentLoop({ chat: lead.chat, systemPrompt: () => "sys", messages: [{ role: "user", content: "fix" }], sendEvent: () => {}, isCancelled: () => false, runTool: run, native: true, tools: toolSchemas(), autoFix: { rerun: (a) => run.unattended("run_shell", a), fixChat } });
    expect(smallCalls).toBe(FIX_MODEL_TRIES);
    expect(lead.seen).toHaveLength(3);
  });

  it("a fix model that makes no edit counts as a failure and the session model takes the step", async () => {
    const { run } = runner({ shell: [TSC_FAIL] });
    const lead = scripted([failCall, done]);
    const fixChat: ChatFn = async () => ({ content: "I think…", toolCalls: [] });
    await runAgentLoop({ chat: lead.chat, systemPrompt: () => "sys", messages: [{ role: "user", content: "fix" }], sendEvent: () => {}, isCancelled: () => false, runTool: run, native: true, tools: toolSchemas(), autoFix: { rerun: (a) => run.unattended("run_shell", a), fixChat } });
    expect(lead.seen).toHaveLength(2);
  });
});
