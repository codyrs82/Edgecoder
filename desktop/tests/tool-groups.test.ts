import { describe, expect, it } from "vitest";
import { applyAgentEvent, type AgentTurn } from "../src/lib/agent-events";
import type { IdeStreamEvent } from "../src/lib/api";
import { stepStatus, toolItems } from "../src/lib/tool-groups";
import type { ToolEvent } from "../src/lib/types";

const done = (id: string, tool: string, args: Record<string, unknown> = {}): ToolEvent => ({ type: "tool_call", id, tool, args, result: "ok", approval_status: "approved" });
const running = (id: string, tool: string, args: Record<string, unknown> = {}): ToolEvent => ({ type: "tool_call", id, tool, args, approval_status: "approved" });
const shellCall = (id: string, command: string): ToolEvent => running(id, "run_shell", { command });
const shellOut = (id: string, exit_code = 0, stdout = "a\nb\nc"): ToolEvent => ({ type: "shell_output", id, stdout, stderr: "", exit_code });

const shape = (events: ToolEvent[]) => toolItems(events).map((i) => (i.kind === "group" ? `group(${i.steps.map((s) => s.key).join(",")})` : i.kind === "step" ? `step(${i.step.key}:${i.step.status})` : `event(${i.event.type})`));

describe("tool groups", () => {
  it("folds finished calls in a row into one summary", () => {
    const items = toolItems([shellCall("a", "ls"), shellOut("a"), shellCall("b", "grep x ."), shellOut("b"), shellCall("c", "git diff"), shellOut("c")]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "group", summary: "Ran 3 commands", icon: "commands" });
  });

  it("pairs a command with its output, so the command counts as done (not still running)", () => {
    const items = toolItems([shellCall("a", "ls"), shellOut("a", 0, "x\ny")]);
    expect(items).toHaveLength(1);
    const it0 = items[0];
    expect(it0.kind).toBe("step");
    if (it0.kind === "step") {
      expect(it0.step.status).toBe("completed");
      expect(it0.step.shell).toMatchObject({ stdout: "x\ny", exitCode: 0 });
    }
  });

  it("mixes verbs in a mixed group", () => {
    const items = toolItems([done("1", "read_file", { path: "a" }), done("2", "read_file", { path: "b" }), shellCall("3", "npm test"), shellOut("3"), done("4", "edit_file", { path: "a" })]);
    expect(items).toEqual([expect.objectContaining({ kind: "group", summary: "Read 2 files, edited 1 file, ran 1 command", icon: "steps" })]);
  });

  it("keeps a running call on its own row, and folds it in once it finishes", () => {
    const events = [done("1", "read_file", { path: "a" }), done("2", "read_file", { path: "b" }), shellCall("3", "npm test")];
    expect(shape(events)).toEqual(["group(1,2)", "step(3:executing)"]);
    expect(shape([...events, shellOut("3")])).toEqual(["group(1,2,3)"]);
  });

  it("keeps the group's key while it grows (so an open group stays open)", () => {
    const before = toolItems([done("1", "read_file"), done("2", "read_file")]);
    const after = toolItems([done("1", "read_file"), done("2", "read_file"), done("3", "read_file")]);
    expect(before[0].key).toBe(after[0].key);
  });

  it("a single finished call is a row of its own, not a group of one", () => {
    expect(shape([done("1", "read_file")])).toEqual(["step(1:completed)"]);
  });

  it("never folds a failed call: an error, a non-zero exit or a sandbox block", () => {
    const failed: ToolEvent = { type: "tool_call", id: "2", tool: "read_file", args: { path: "x" }, error: "ENOENT", approval_status: "approved" };
    expect(shape([done("1", "read_file"), failed, done("3", "read_file")])).toEqual(["step(1:completed)", "step(2:failed)", "step(3:completed)"]);
    expect(shape([done("1", "read_file"), done("1b", "read_file"), shellCall("2", "false"), shellOut("2", 1)])).toEqual(["group(1,1b)", "step(2:failed)"]);
    expect(stepStatus(shellCall("s", "curl x"), { exitCode: 0, sandboxDenied: "network" })).toBe("failed");
  });

  it("carries a failed command's digest onto its step", () => {
    const digest = "[Failure digest] `npx tsc` failed (exit 2) · tsc\nsrc/a.ts:3:5: TS2322: nope\n> 3 | const x: number = 'a';";
    const items = toolItems([shellCall("t", "npx tsc"), { ...shellOut("t", 2), digest }]);
    const it0 = items[0] as { step: { shell?: { digest?: string }; status: string } };
    expect(it0.step.shell?.digest).toBe(digest);
    expect(it0.step.status).toBe("failed");
  });

  it("keeps a denied call visible", () => {
    const denied: ToolEvent = { type: "tool_call", id: "2", tool: "run_shell", args: { command: "rm -rf /" }, requires_approval: true, approval_status: "rejected" };
    expect(shape([done("1", "read_file"), denied, done("3", "read_file")])).toEqual(["step(1:completed)", "step(2:rejected)", "step(3:completed)"]);
  });

  it("keeps an approval card out on its own", () => {
    const asking: ToolEvent = { type: "tool_call", id: "3", tool: "write_file", args: { path: "a" }, requires_approval: true, approval_status: "pending" };
    const items = toolItems([done("1", "read_file"), done("2", "read_file"), asking]);
    expect(items.map((i) => i.kind)).toEqual(["group", "step"]);
    expect(items[1]).toMatchObject({ kind: "step", step: { asking: true, status: "pending" } });
  });

  it("shows plans, diffs and cost checks as they are, and they split groups", () => {
    const plan: ToolEvent = { type: "plan", steps: [], plan_status: "proposed" };
    const cost: ToolEvent = { type: "tool_call", id: "c", tool: "cost_check", args: {}, requires_approval: true, approval_status: "pending" };
    const diff: ToolEvent = { type: "diff", id: "d", file: "a", hunks: [] };
    expect(shape([done("1", "read_file"), done("2", "read_file"), plan, done("3", "read_file"), done("4", "read_file"), cost, diff])).toEqual([
      "group(1,2)", "event(plan)", "group(3,4)", "event(tool_call)", "event(diff)",
    ]);
  });

  it("shows command output that has no call before it as its own command row", () => {
    const items = toolItems([{ type: "shell_output", id: "z", command: "ls", stdout: "a", exit_code: 0 }]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "step", step: { status: "completed", call: { tool: "run_shell", args: { command: "ls" } }, shell: { stdout: "a" } } });
  });

  it("works on what the agent stream folds into a turn", () => {
    let turn: AgentTurn = { text: "", toolEvents: [] };
    const stream: IdeStreamEvent[] = [
      { type: "tool_call", id: "a", tool: "run_shell", args: { command: "ls" }, requires_approval: false },
      { type: "shell_output", id: "a", stdout: "x", stderr: "", exit_code: 0 },
      { type: "tool_call", id: "b", tool: "read_file", args: { path: "x" }, requires_approval: false },
      { type: "tool_result", id: "b", result: "hi" },
    ];
    for (const e of stream) turn = applyAgentEvent(turn, e).turn;
    expect(toolItems(turn.toolEvents)).toEqual([expect.objectContaining({ kind: "group", summary: "Read 1 file, ran 1 command" })]);
  });
});
