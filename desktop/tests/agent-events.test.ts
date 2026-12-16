import { describe, expect, it } from "vitest";
import { applyAgentEvent, markApproval, type AgentTurn } from "../src/lib/agent-events";
import { detectLanguage, joinPath, parentDir } from "../src/lib/editor-store";

const empty: AgentTurn = { text: "", toolEvents: [] };

describe("applyAgentEvent", () => {
  it("a call that ran on the capacity fallback: its line shows with the reply, once", () => {
    const e = { type: "status", message: "qwen3-coder:30b was busy; used deepseek-v4.1-flash.", fallback: "qwen3-coder:30b was busy; used deepseek-v4.1-flash" } as Parameters<typeof applyAgentEvent>[1];
    let t = applyAgentEvent(empty, e).turn;
    t = applyAgentEvent(t, e).turn;
    expect(t.costNotes).toEqual(["qwen3-coder:30b was busy; used deepseek-v4.1-flash"]);
    // Other status lines don't add notes.
    expect(applyAgentEvent(empty, { type: "status", message: "Compacted the conversation" } as Parameters<typeof applyAgentEvent>[1]).turn.costNotes).toBeUndefined();
  });
  it("retract: a call that broke off and is retried takes its text back (src/common/stream-retract.ts)", () => {
    let t = applyAgentEvent(empty, { type: "text", content: "Reading." }).turn;
    t = applyAgentEvent(t, { type: "tool_call", id: "c", tool: "read_file", args: {}, requires_approval: false }).turn;
    t = applyAgentEvent(t, { type: "text", content: "\n\nHalf an ans" }).turn;
    t = applyAgentEvent(t, { type: "retract", chars: "\n\nHalf an ans".length }).turn;
    t = applyAgentEvent(t, { type: "text", content: "\n\nThe answer." }).turn;
    expect(t.text).toBe("Reading.\n\nThe answer.");
    expect(t.toolEvents[0].text_at).toBe("Reading.".length);
    // Nonsense amounts change nothing.
    expect(applyAgentEvent(t, { type: "retract", chars: -3 }).turn.text).toBe(t.text);
    expect(applyAgentEvent({ ...empty, text: "ab" }, { type: "retract", chars: 9 }).turn.text).toBe("");
  });
  it("keeps a call's rules and the web-page guard mark for its approval card", () => {
    const e = { type: "tool_call", id: "c", tool: "run_shell", args: { command: "x | head" }, requires_approval: true, allow_rule: "x:*", allow_rules: ["x:*", "y:*"], web_guard: true } as Parameters<typeof applyAgentEvent>[1];
    expect(applyAgentEvent(empty, e).turn.toolEvents[0]).toMatchObject({ allow_rule: "x:*", allow_rules: ["x:*", "y:*"], web_guard: true });
  });
  it("keeps what Allow for this session covers, and a call it let run", () => {
    const ask = applyAgentEvent(empty, { type: "tool_call", id: "a", tool: "run_shell", args: { command: "npm test" }, requires_approval: true, allow_session: "npm test commands" }).turn;
    expect(ask.toolEvents[0].allow_session).toBe("npm test commands");
    const ran = applyAgentEvent(empty, { type: "tool_call", id: "b", tool: "run_shell", args: { command: "npm test" }, requires_approval: false, session_allowed: "npm test commands" }).turn;
    expect(ran.toolEvents[0]).toMatchObject({ session_allowed: "npm test commands", approval_status: "approved" });
    // Never offered on a web-page guard ask.
    const guarded = applyAgentEvent(empty, { type: "tool_call", id: "c", tool: "run_shell", args: {}, requires_approval: true, web_guard: true, allow_session: "x" }).turn;
    expect(guarded.toolEvents[0].allow_session).toBeUndefined();
  });
  it("puts the checkout line first among the reply's notes; an update reloads open files", () => {
    const up = applyAgentEvent(empty, { type: "checkout", message: "Updated to origin/main (421 new commits)", updated: true, base: "origin/main" });
    expect(up.turn.costNotes).toEqual(["Updated to origin/main (421 new commits)"]);
    expect(up.filesChanged).toBe(true);
    const behind = applyAgentEvent({ ...empty, costNotes: ["saved"] }, { type: "checkout", message: "3 commits behind origin/main: not updated, because there are uncommitted changes", behind: 3 });
    expect(behind.turn.costNotes?.[0]).toMatch(/^3 commits behind/);
    expect(behind.filesChanged).toBe(false);
  });
  it("accumulates text and pairs tool results with their calls", () => {
    let t = applyAgentEvent(empty, { type: "text", content: "Reading " }).turn;
    t = applyAgentEvent(t, { type: "tool_call", id: "1", tool: "read_file", args: { path: "a.ts" }, requires_approval: false }).turn;
    const r = applyAgentEvent(t, { type: "tool_result", id: "1", result: "x" });
    expect(r.turn.text).toBe("Reading ");
    expect(r.turn.toolEvents).toHaveLength(1);
    expect(r.turn.toolEvents[0]).toMatchObject({ tool: "read_file", result: "x", approval_status: "approved" });
    expect(r.filesChanged).toBe(false);
  });

  it("reports changed files only when a write tool succeeds", () => {
    const call = applyAgentEvent(empty, { type: "tool_call", id: "w", tool: "write_file", args: {}, requires_approval: true }).turn;
    expect(call.toolEvents[0].approval_status).toBe("pending");
    expect(applyAgentEvent(call, { type: "tool_result", id: "w", result: "ok" }).filesChanged).toBe(true);
    expect(applyAgentEvent(call, { type: "tool_result", id: "w", error: "rejected" }).filesChanged).toBe(false);
  });

  it("ignores results for unknown calls and leaves the turn untouched for status events", () => {
    expect(applyAgentEvent(empty, { type: "tool_result", id: "nope" }).turn).toBe(empty);
    expect(applyAgentEvent(empty, { type: "status", message: "thinking" }).turn).toBe(empty);
  });

  it("records the turn id and each file the turn wrote, once", () => {
    let t = applyAgentEvent(empty, { type: "turn", id: "turn-1" }).turn;
    const a = applyAgentEvent(t, { type: "file_change", turnId: "turn-1", path: "src/a.ts" });
    expect(a.filesChanged).toBe(true);
    t = applyAgentEvent(a.turn, { type: "file_change", turnId: "turn-1", path: "src/a.ts" }).turn;
    t = applyAgentEvent(t, { type: "file_change", turnId: "turn-1", path: "b.md" }).turn;
    expect(t.turnId).toBe("turn-1");
    expect(t.changedFiles).toEqual(["src/a.ts", "b.md"]);
  });

  it("treats shell output as a possible file change", () => {
    expect(applyAgentEvent(empty, { type: "shell_output", id: "s", stdout: "", stderr: "", exit_code: 0 }).filesChanged).toBe(true);
  });

  it("marks approvals", () => {
    const t = applyAgentEvent(empty, { type: "tool_call", id: "s", tool: "run_shell", args: {}, requires_approval: true }).turn;
    expect(markApproval(t.toolEvents, "s", false)[0].approval_status).toBe("rejected");
  });
});

describe("editor-store paths", () => {
  it("detects languages by extension and well-known names", () => {
    expect(detectLanguage("src/App.tsx")).toBe("typescript");
    expect(detectLanguage("Dockerfile")).toBe("dockerfile");
    expect(detectLanguage("deploy/Dockerfile.agent")).toBe("dockerfile");
    expect(detectLanguage("fly.toml")).toBe("ini");
    expect(detectLanguage("LICENSE")).toBe("plaintext");
  });

  it("joins and splits project-relative paths", () => {
    expect(joinPath("", "a.ts")).toBe("a.ts");
    expect(joinPath("src/lib", "a.ts")).toBe("src/lib/a.ts");
    expect(parentDir("src/lib/a.ts")).toBe("src/lib");
    expect(parentDir("a.ts")).toBe("");
  });
});

describe("reply usage", () => {
  it("adds up cost across a turn's model calls and keeps where Auto ran", async () => {
    const { applyAgentEvent } = await import("../src/lib/agent-events");
    let turn = { text: "", toolEvents: [] } as Parameters<typeof applyAgentEvent>[0];
    turn = applyAgentEvent(turn, { type: "status", message: "Auto: network gpu (0.043 cSats/s, cheapest for this job) · qwen2.5-coder:14b" }).turn;
    turn = applyAgentEvent(turn, { type: "usage", cSats: 0.25, where: "network gpu · qwen2.5-coder:14b" }).turn;
    turn = applyAgentEvent(turn, { type: "usage", cSats: 0.125 }).turn;
    expect(turn.usage).toMatchObject({ cSats: 0.375, where: "network gpu · qwen2.5-coder:14b" });
    expect(turn.usage?.calls?.map((c) => c.cSats)).toEqual([0.25, 0.125]);
    expect(applyAgentEvent(turn, { type: "status", message: "Thinking" }).turn.usage).toEqual(turn.usage);
  });
});
