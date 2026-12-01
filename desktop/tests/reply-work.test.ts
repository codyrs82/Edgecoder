import { describe, expect, it } from "vitest";
import { applyAgentEvent, type AgentTurn } from "../src/lib/agent-events";
import type { IdeStreamEvent } from "../src/lib/api";
import { durationText, replyWork, turnMs, workLine } from "../src/lib/reply-work";

function fold(events: IdeStreamEvent[]): AgentTurn {
  let t: AgentTurn = { text: "", toolEvents: [] };
  for (const e of events) t = applyAgentEvent(t, e).turn;
  return t;
}
const text = (content: string) => ({ type: "text", content }) as IdeStreamEvent;
const call = (id: string, tool: string, args: Record<string, unknown> = {}, requires_approval = false) => ({ type: "tool_call", id, tool, args, requires_approval }) as IdeStreamEvent;
const result = (id: string, r = "ok", error?: string) => ({ type: "tool_result", id, result: r, ...(error ? { error } : {}) }) as IdeStreamEvent;

describe("reply work: the notes and calls before the answer", () => {
  const turn = fold([
    text("Let me search for the tabs:"), call("a", "search_files", { pattern: "Tab" }), result("a"),
    text("\n\nLet me read SettingsView.swift:"), call("b", "read_file", { path: "SettingsView.swift" }), result("b"),
    text("\n\nThe tabs live in RootTabView.swift."),
  ]);

  it("folds the notes and steps; the answer is the text after the last call", () => {
    const w = replyWork(turn.text, turn.toolEvents);
    expect(w.answer.trim()).toBe("The tabs live in RootTabView.swift.");
    expect(w.entries.map((e) => (e.kind === "note" ? `note:${e.text}` : `step:${e.step.call.tool}`))).toEqual([
      "note:Let me search for the tabs:", "step:search_files", "note:Let me read SettingsView.swift:", "step:read_file",
    ]);
    expect(w.shown).toEqual([]);
    expect(w.counts).toBe("Read 1 file, searched 1 time");
  });

  it("names the turn's time when done, and the counts while running", () => {
    const w = replyWork(turn.text, turn.toolEvents);
    expect(workLine(w, false, 130_000)).toBe("Worked for 2m 10s · read 1 file, searched 1 time");
    expect(workLine(w, false)).toBe("Read 1 file, searched 1 time");
    expect(workLine(w, true)).toBe("Working… · read 1 file, searched 1 time");
  });

  it("while running, a trailing note before the next call joins the work and is the live line", () => {
    const t = fold([call("a", "read_file", { path: "a.ts" }), result("a"), text("\n\nLet me re-read b.ts:")]);
    const w = replyWork(t.text, t.toolEvents, true);
    expect(w.answer).toBe("");
    expect(w.latest).toBe("Let me re-read b.ts:");
    // Done, the same text is the answer.
    expect(replyWork(t.text, t.toolEvents, false).answer.trim()).toBe("Let me re-read b.ts:");
  });

  it("the live line names a running step", () => {
    const t = fold([call("a", "run_shell", { command: "npm test" })]);
    expect(replyWork(t.text, t.toolEvents, true).latest).toBe("Running npm test");
  });

  it("edits, failures and approval cards stay out of the fold", () => {
    const t = fold([
      call("a", "read_file", { path: "a.ts" }), result("a"),
      call("b", "edit_file", { path: "a.ts", old_string: "x", new_string: "y" }), result("b"),
      call("c", "read_file", { path: "gone.ts" }), result("c", "", "ENOENT"),
      call("d", "run_shell", { command: "rm -rf build" }, true),
    ]);
    const w = replyWork(t.text, t.toolEvents, true);
    expect(w.entries.map((e) => e.key)).toEqual(["a"]);
    expect(w.shown.map((i) => i.key)).toEqual(["b", "c", "d"]);
    expect(w.counts).toBe("Read 2 files, edited 1 file, ran 1 command, 1 failed");
  });

  it("a reply saved before text_at keeps all its text as the answer", () => {
    const w = replyWork("Let me look:\n\nDone.", [{ type: "tool_call", id: "a", tool: "read_file", args: {}, result: "ok" }]);
    expect(w.answer).toBe("Let me look:\n\nDone.");
    expect(w.entries).toHaveLength(1);
  });
});

describe("turn time", () => {
  it("formats durations", () => {
    expect(durationText(4_200)).toBe("4s");
    expect(durationText(130_000)).toBe("2m 10s");
    expect(durationText(120_000)).toBe("2m");
    expect(durationText(3_900_000)).toBe("1h 5m");
  });
  it("from the latest message since the user's to the reply", () => {
    const list = [{ role: "user", at: 1000 }, { role: "assistant", at: 5000 }, { role: "user", at: 3000 }, { role: "assistant", at: 9000 }];
    expect(turnMs(list, 1)).toBe(4000);
    // Queued during the first turn: counted from when that turn ended.
    expect(turnMs(list, 3)).toBe(4000);
    expect(turnMs([{ role: "assistant", timestamp: 5 }], 0)).toBeUndefined();
  });
});
