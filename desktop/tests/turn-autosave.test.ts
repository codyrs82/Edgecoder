import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTOSAVE_INTERVAL_MS, INTERRUPTED_NOTICE, createAutosaver, interruptedReply, partialMessage, settleInterrupted, snapshotWithPartial, urgentEvent,
} from "../src/lib/turn-autosave";
import type { Conversation } from "../src/lib/types";

const chat = (): Conversation => ({
  id: "c1", title: "Fix it", createdAt: 1, updatedAt: 1, source: "editor",
  messages: [{ id: "u1", role: "user", content: "Fix the build", timestamp: 1 }],
});

describe("the reply so far", () => {
  it("is saved as an in-progress assistant message with its tool events; the live chat is untouched", () => {
    const c = chat();
    const snap = snapshotWithPartial(c, {
      id: "a1", startedAt: 2, text: "Looking at the build…", turnId: "t1",
      toolEvents: [{ type: "tool_call", id: "x", tool: "run_command", approval_status: "pending" }],
    });
    expect(c.messages).toHaveLength(1);
    expect(snap.messages[1]).toMatchObject({ id: "a1", role: "assistant", content: "Looking at the build…", inProgress: true, turnId: "t1" });
    expect(snap.messages[1].toolEvents?.[0]).toMatchObject({ tool: "run_command" });
  });

  it("nothing streamed yet: just the chat (its user message)", () => {
    expect(snapshotWithPartial(chat(), { id: "a1", startedAt: 2, text: "" }).messages).toHaveLength(1);
    expect(snapshotWithPartial(chat(), null).messages).toHaveLength(1);
  });

  it("replaces the same message on the next save", () => {
    const c = chat();
    c.messages.push(partialMessage({ id: "a1", startedAt: 2, text: "old" }));
    const snap = snapshotWithPartial(c, { id: "a1", startedAt: 2, text: "newer" });
    expect(snap.messages).toHaveLength(2);
    expect(snap.messages[1].content).toBe("newer");
  });
});

describe("an interrupted reply", () => {
  it("is the last message when it is still in progress", () => {
    const c = chat();
    expect(interruptedReply(c)).toBeNull();
    c.messages.push(partialMessage({ id: "a1", startedAt: 2, text: "half" }));
    expect(interruptedReply(c)?.id).toBe("a1");
  });

  it("settles with a note; a pending approval can't be answered any more", () => {
    const c = chat();
    c.messages.push(partialMessage({ id: "a1", startedAt: 2, text: "half", toolEvents: [{ type: "tool_call", id: "x", approval_status: "pending" }] }));
    expect(settleInterrupted(c)).toBe(true);
    expect(c.messages[1].inProgress).toBeUndefined();
    expect(c.messages[1].notice).toBe(INTERRUPTED_NOTICE);
    expect(c.messages[1].toolEvents?.[0].approval_status).toBe("rejected");
    expect(interruptedReply(c)).toBeNull();
    expect(settleInterrupted(c)).toBe(false);
  });
});

describe("createAutosaver", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function make() {
    const saves: string[] = [];
    let text = "a";
    const saver = createAutosaver(() => ({ ...chat(), title: text }), async (c) => { saves.push(c.title); });
    return { saver, saves, set: (t: string) => (text = t) };
  }

  it("saves at most every 2 s while text streams", async () => {
    const { saver, saves, set } = make();
    saver.touch();
    await vi.advanceTimersByTimeAsync(0);
    expect(saves).toEqual(["a"]);
    for (let i = 0; i < 10; i++) { set(`t${i}`); saver.touch(); await vi.advanceTimersByTimeAsync(100); }
    expect(saves).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(AUTOSAVE_INTERVAL_MS);
    expect(saves).toEqual(["a", "t9"]);
  });

  it("a tool call or approval saves at once", async () => {
    const { saver, saves, set } = make();
    saver.touch();
    await vi.advanceTimersByTimeAsync(0);
    set("tool");
    saver.touch(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(saves).toEqual(["a", "tool"]);
  });

  it("stop() waits for a save on its way and no save follows (the final save isn't overwritten)", async () => {
    const order: string[] = [];
    let release!: () => void;
    const saver = createAutosaver(() => chat(), () => new Promise<void>((r) => { order.push("autosave"); release = () => { order.push("autosave landed"); r(); }; }));
    void saver.flush();
    await vi.advanceTimersByTimeAsync(0);
    saver.touch();
    const stopped = saver.stop().then(() => order.push("stopped"));
    release();
    await stopped;
    await vi.advanceTimersByTimeAsync(10 * AUTOSAVE_INTERVAL_MS);
    expect(order).toEqual(["autosave", "autosave landed", "stopped"]);
  });

  it("a failing save doesn't stop later ones", async () => {
    let n = 0;
    const saver = createAutosaver(() => chat(), async () => { n++; if (n === 1) throw new Error("disk full"); });
    await saver.flush();
    await saver.flush();
    expect(n).toBe(2);
  });

  it("urgent events: tool calls, results, approvals, file changes", () => {
    for (const t of ["tool_call", "tool_result", "approval", "file_change", "shell_output"]) expect(urgentEvent(t)).toBe(true);
    for (const t of ["text", "status", "usage", undefined]) expect(urgentEvent(t)).toBe(false);
  });
});
