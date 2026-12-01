import { describe, expect, it } from "vitest";
import { applyTasksEvent, elapsedOf, emptyTasks, formatElapsed, parseTasks, runningLabel, stopConfirm, tasksFor, type BackgroundTask } from "../src/lib/background-tasks";

const t = (over: Partial<BackgroundTask>): BackgroundTask => ({ id: "x", kind: "shell", title: "ls", startedAt: 0, state: "running", ...over });

describe("background tasks (desktop)", () => {
  it("takes a tasks event whole, drops malformed entries, and corrects for the server's clock", () => {
    const list = applyTasksEvent(emptyTasks(), { type: "tasks", tasks: [t({ id: "a" }), { id: 1 }, t({ id: "b", kind: "nope" as never })], now: 1_000 }, 1_500);
    expect(list.tasks.map((x) => x.id)).toEqual(["a"]);
    expect(list.skewMs).toBe(500);
    expect(applyTasksEvent(list, { type: "text" })).toBe(list);
    // 10 s of the server's time, on a clock 500 ms ahead.
    expect(elapsedOf(t({ startedAt: 0 }), 500, 10_500)).toBe("10s");
    expect(elapsedOf(t({ startedAt: 0, endedAt: 3_000, state: "finished" }), 500, 99_999)).toBe("3s");
  });

  it("formats elapsed times and labels", () => {
    expect(formatElapsed(4_200)).toBe("4s");
    expect(formatElapsed((31 * 60 + 57) * 1000)).toBe("31m 57s");
    expect(formatElapsed((2 * 3600 + 5 * 60) * 1000)).toBe("2h 05m");
    expect(runningLabel(1)).toBe("1 running task");
    expect(runningLabel(9)).toBe("9 running tasks");
  });

  it("running oldest first, finished newest first", () => {
    const list = [t({ id: "r2", startedAt: 5 }), t({ id: "r1", startedAt: 1 }), t({ id: "f1", state: "finished", startedAt: 0, endedAt: 2 }), t({ id: "f2", state: "cancelled", startedAt: 0, endedAt: 9 })];
    expect(tasksFor(list, "running").map((x) => x.id)).toEqual(["r1", "r2"]);
    expect(tasksFor(list, "finished").map((x) => x.id)).toEqual(["f2", "f1"]);
  });

  it("asks before a stop that loses work; a queued message goes at once", () => {
    expect(stopConfirm(t({ kind: "queued", stop: "task" }))).toBeNull();
    expect(stopConfirm(t({ kind: "web", stop: "turn" }))).toBe("Stop the reply?");
    expect(stopConfirm(t({ kind: "shell", stop: "task" }))).toBe("Stop this command?");
    expect(stopConfirm(t({ kind: "agent", stop: "task" }))).toMatch(/helper/);
  });

  it("reads a list without the server's clock", () => {
    expect(parseTasks(undefined)).toEqual({ tasks: [], skewMs: 0 });
  });
});
