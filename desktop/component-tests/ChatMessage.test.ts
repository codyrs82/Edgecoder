import { describe, it, expect, vi, afterEach } from "vitest";
import { render, cleanup, fireEvent, screen } from "@testing-library/svelte";

vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn().mockResolvedValue(undefined) }));

import ChatMessage from "../src/components/ChatMessage.svelte";
import { MAX_MARKDOWN, TRIMMED_TEXT } from "../src/lib/markdown";
import { applyAgentEvent, type AgentTurn } from "../src/lib/agent-events";
import type { IdeStreamEvent } from "../src/lib/api";

afterEach(cleanup);

describe("ChatMessage with a huge assistant reply", () => {
  // A small model writing whole files as text: markdown parsing of this is quadratic, and
  // rendered whole it pinned the app for tens of seconds.
  const huge = "Here is the plan." + " self._cache".repeat(25_000) + "\n\nAll done.";

  it("renders a 300 KB message quickly: its start and latest part, with the trim marker", () => {
    expect(huge.length).toBeGreaterThan(300_000);
    const t = performance.now();
    const { container } = render(ChatMessage, { role: "assistant", content: huge });
    expect(performance.now() - t).toBeLessThan(2_000);
    const text = container.querySelector(".markdown")?.textContent ?? "";
    expect(text).toMatch(/^Here is the plan\./);
    expect(text).toContain(TRIMMED_TEXT);
    expect(text.trim()).toMatch(/All done\.$/);
    expect(text.length).toBeLessThan(MAX_MARKDOWN + 100);
  });

  it("re-renders while streaming without slowing down", () => {
    const { rerender } = render(ChatMessage, { role: "assistant", content: "", streaming: true });
    const t = performance.now();
    for (let n = 1; n <= 40; n++) rerender({ role: "assistant", content: huge.slice(0, n * 7_500), streaming: true });
    expect(performance.now() - t).toBeLessThan(4_000);
  });
});

describe("ChatMessage: a failed reply", () => {
  it("out of cSats: one compact notice with Buy cSats, not a raw error bubble", async () => {
    const { get } = await import("svelte/store");
    const { buyRequest, openWalletRequest } = await import("../src/lib/buy-csats");
    const { fireEvent, screen } = await import("@testing-library/svelte");
    const err = "Not enough cSats: your balance is 0.01 cSats. This step needs about 0.4 cSats on the network.";
    render(ChatMessage, { role: "assistant", content: `Error: ${err}` });
    const note = screen.getByTestId("reply-failure");
    expect(note.textContent).toMatch(/^Couldn't run: out of cSats · your balance is 0\.01 cSats\./);
    expect(document.body.textContent).not.toMatch(/Error:/);
    expect(document.body.textContent!.split("your balance is 0.01 cSats").length - 1).toBe(1);
    const before = get(openWalletRequest);
    await fireEvent.click(screen.getByRole("button", { name: "Buy cSats" }));
    expect(get(openWalletRequest)).toBe(before + 1);
    expect(get(buyRequest)).toMatchObject({ returnTo: "the chat", amountSats: 5_000 });
    buyRequest.set(null);
  });

  it("keeps the reply's text above the notice; other failures have no Buy button", async () => {
    const { screen } = await import("@testing-library/svelte");
    render(ChatMessage, { role: "assistant", content: "I read the file.\n\nError contacting model: No GPU machines online. Available now: CPU (9)." });
    expect(document.body.textContent).toMatch(/I read the file\./);
    expect(screen.getByTestId("reply-failure").textContent).toMatch(/Couldn't run: no machines of that class online · No GPU machines online/);
    expect(screen.queryByRole("button", { name: "Buy cSats" })).toBeNull();
  });

  it("shows the error's own words on an unclassified failure, so it is never a bare \"Couldn't run\"", async () => {
    const { screen } = await import("@testing-library/svelte");
    render(ChatMessage, { role: "assistant", content: "Error contacting model: Anthropic returned 401: invalid x-api-key" });
    const note = screen.getByTestId("reply-failure");
    expect(note.textContent).toMatch(/^Couldn't run · Anthropic returned 401: invalid x-api-key/);
    expect(note.getAttribute("title")).toBe("Anthropic returned 401: invalid x-api-key");
  });
});

describe("ChatMessage: tool output folded like Claude Code's transcript", () => {
  const shellCall = (id: string, command: string) => ({ type: "tool_call" as const, id, tool: "run_shell", args: { command }, requires_approval: false, approval_status: "approved" as const });
  const shellOut = (id: string, stdout: string, exit_code = 0) => ({ type: "shell_output" as const, id, stdout, stderr: "", exit_code });
  const lots = Array.from({ length: 40 }, (_, i) => `file-${i}.ts`).join("\n");

  it("folds finished commands into one summary; opening it shows rows, and each row opens its output", async () => {
    render(ChatMessage, { role: "assistant", content: "Done.", toolEvents: [shellCall("a", "ls -la"), shellOut("a", lots), shellCall("b", "grep -rn x ."), shellOut("b", "x"), shellCall("c", "git diff"), shellOut("c", "diff")] });
    expect(document.body.textContent).not.toContain("file-12.ts");
    const group = screen.getByRole("button", { name: /Ran 3 commands/ });
    expect(group.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(group);
    expect(group.getAttribute("aria-expanded")).toBe("true");
    const row = screen.getByRole("button", { name: /Ran\s*ls -la/ });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(document.body.textContent).not.toContain("file-12.ts");
    await fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(document.body.textContent).toContain("file-12.ts");
    await fireEvent.click(row);
    expect(document.body.textContent).not.toContain("file-12.ts");
    await fireEvent.click(group);
    expect(screen.queryByRole("button", { name: /Ran\s*ls -la/ })).toBeNull();
  });

  it("while streaming: a running command is the live line under the work line, its output hidden once it lands", async () => {
    const { rerender } = render(ChatMessage, { role: "assistant", content: "", streaming: true, toolEvents: [shellCall("a", "npm test")] });
    const work = screen.getByRole("button", { name: /^Working… · ran 1 command$/ });
    expect(work.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("work-latest").textContent).toBe("Running npm test");
    await rerender({ role: "assistant", content: "", streaming: true, toolEvents: [shellCall("a", "npm test"), shellOut("a", lots)] });
    expect(document.body.textContent).not.toContain("file-12.ts");
    expect(screen.getByTestId("work-latest").textContent).toBe("Ran npm test");
  });

  it("a failed command stays out of the group, marked", () => {
    render(ChatMessage, { role: "assistant", content: "", toolEvents: [shellCall("a", "ls"), shellOut("a", "x"), shellCall("b", "pwd"), shellOut("b", "/"), shellCall("c", "npm test"), shellOut("c", "1 failing", 1)] });
    expect(screen.getByRole("button", { name: /^Ran 3 commands$/ })).toBeTruthy();
    const failed = screen.getByRole("button", { name: /npm test/ });
    expect(failed.textContent).toContain("exit 1");
    expect(failed.querySelector("[aria-label='Failed']")).toBeTruthy();
  });

  it("an approval card stays open with Allow / Deny next to a folded group", () => {
    render(ChatMessage, { role: "assistant", content: "", streaming: true, onToolApproval: vi.fn(), toolEvents: [
      shellCall("a", "ls"), shellOut("a", "x"), shellCall("b", "pwd"), shellOut("b", "/"),
      { type: "tool_call", id: "w", tool: "write_file", args: { path: "a.txt", content: "hi" }, requires_approval: true, approval_status: "pending" },
    ] });
    expect(screen.getByRole("button", { name: /^Working… · .*ran 2 commands/ })).toBeTruthy();
    expect(screen.getByTestId("approval-details")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });
});

describe("ChatMessage: the work folds into one line, the answer stays full size", () => {
  const text = (content: string) => ({ type: "text", content }) as IdeStreamEvent;
  const call = (id: string, tool: string, args: Record<string, unknown> = {}) => ({ type: "tool_call", id, tool, args, requires_approval: false }) as IdeStreamEvent;
  const result = (id: string, r = "ok", error?: string) => ({ type: "tool_result", id, result: r, ...(error ? { error } : {}) }) as IdeStreamEvent;
  function fold(events: IdeStreamEvent[]): AgentTurn {
    let t: AgentTurn = { text: "", toolEvents: [] };
    for (const e of events) t = applyAgentEvent(t, e).turn;
    return t;
  }
  const narrated = [
    text("Let me search for the Network tab:"), call("a", "search_files", { pattern: "Network" }), result("a"),
    text("\n\nLet me read SettingsView.swift:"), call("b", "read_file", { path: "SettingsView.swift" }), result("b"),
    text("\n\nLet me read DashboardView.swift:"), call("c", "read_file", { path: "DashboardView.swift" }), result("c"),
  ];

  it("running: one work line with the counts and the newest step; no narration paragraphs", () => {
    const t = fold([...narrated, text("\n\nLet me re-read SwarmView.swift:")]);
    render(ChatMessage, { role: "assistant", content: t.text, toolEvents: t.toolEvents, streaming: true });
    const work = screen.getByRole("button", { name: /^Working… · read 2 files, searched 1 time$/ });
    expect(work.getAttribute("aria-expanded")).toBe("false");
    const live = screen.getByTestId("work-latest");
    expect(live.getAttribute("role")).toBe("status");
    expect(live.getAttribute("aria-live")).toBe("polite");
    expect(live.textContent).toBe("Let me re-read SwarmView.swift:");
    expect(document.body.textContent).not.toContain("Let me read SettingsView.swift");
  });

  it("done: \"Worked for …\" with the counts, the answer full size; opening it shows every note and step", async () => {
    const t = fold([...narrated, text("\n\nThe Network tab is in RootTabView.swift.")]);
    render(ChatMessage, { role: "assistant", content: t.text, toolEvents: t.toolEvents, workedMs: 130_000 });
    const work = screen.getByRole("button", { name: "Worked for 2m 10s · read 2 files, searched 1 time" });
    expect(screen.queryByTestId("work-latest")).toBeNull();
    expect(document.querySelector("[data-quotable] .markdown")?.textContent?.trim()).toBe("The Network tab is in RootTabView.swift.");
    expect(document.body.textContent).not.toContain("Let me read SettingsView.swift");
    await fireEvent.click(work);
    expect(work.getAttribute("aria-expanded")).toBe("true");
    const steps = document.getElementById(work.getAttribute("aria-controls")!)!;
    expect(steps.textContent).toContain("Let me read SettingsView.swift:");
    expect(steps.querySelectorAll(".work-note")).toHaveLength(3);
    expect(screen.getByRole("button", { name: /Read\s*DashboardView\.swift/ })).toBeTruthy();
    await fireEvent.click(work);
    expect(document.body.textContent).not.toContain("Let me read SettingsView.swift");
  });

  it("edits and errors stay visible outside the folded work", () => {
    const t = fold([
      text("Let me read a.ts:"), call("a", "read_file", { path: "a.ts" }), result("a"),
      call("b", "edit_file", { path: "a.ts", old_string: "x", new_string: "y" }), result("b"),
      call("c", "read_file", { path: "gone.ts" }), result("c", "", "ENOENT: no such file"),
      text("\n\nFixed a.ts."),
    ]);
    render(ChatMessage, { role: "assistant", content: t.text, toolEvents: t.toolEvents });
    expect(screen.getByRole("button", { name: /^Read 2 files, edited 1 file, 1 failed$/ }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("button", { name: /Edited\s*a\.ts/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /gone\.ts/ }).querySelector("[aria-label='Failed']")).toBeTruthy();
    expect(document.body.textContent).not.toContain("Let me read a.ts");
    expect(document.body.textContent).toContain("Fixed a.ts.");
  });
});
