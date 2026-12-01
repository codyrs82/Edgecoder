import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/svelte";
import BackgroundTasks from "../src/components/BackgroundTasks.svelte";
import { parseTasks, type BackgroundTask } from "../src/lib/background-tasks";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const now = Date.now();
const shell: BackgroundTask = { id: "tc_1", kind: "shell", title: "npm test -- --watch", startedAt: now - (31 * 60 + 57) * 1000, state: "running", stop: "task" };
const agent: BackgroundTask = { id: "t1234567", kind: "agent", title: "Write tests for parseFileRef", startedAt: now - 5_000, state: "running", stop: "task", transcript: true, cSats: 1.6 };
const web: BackgroundTask = { id: "tc_w", kind: "web", title: "Search: svelte runes", startedAt: now - 1_000, state: "running", stop: "turn" };
const queued: BackgroundTask = { id: "q1", kind: "queued", title: "then fix the docs", startedAt: now - 2_000, state: "running", stop: "task" };
const done: BackgroundTask = { id: "tc_0", kind: "shell", title: "ls", startedAt: now - 9_000, endedAt: now - 8_000, state: "failed" };

describe("BackgroundTasks", () => {
  it("is hidden with nothing running", () => {
    render(BackgroundTasks, { list: parseTasks([done]) });
    expect(screen.queryByRole("button", { name: /running task/ })).toBeNull();
  });

  it("opens the sheet from the link: cards with kind, elapsed time, cost and a transcript for helpers", async () => {
    const loadTranscript = vi.fn(async () => [{ at: now, text: "edit_file src/a.ts" }]);
    render(BackgroundTasks, { list: parseTasks([shell, agent, done], now, now), onStop: vi.fn(), loadTranscript });
    await fireEvent.click(screen.getByRole("button", { name: "2 running tasks" }));
    expect(await screen.findByRole("heading", { name: "Background tasks" })).toBeTruthy();
    expect(screen.getByText("npm test -- --watch")).toBeTruthy();
    expect(screen.getByText(/Shell · 31m 5[78]s/)).toBeTruthy();
    expect(screen.getByText(/Agent · [56]s · 1\.6 cSats/)).toBeTruthy();
    // Finished ones only under Finished.
    expect(screen.queryByText("ls")).toBeNull();
    await fireEvent.change(screen.getByLabelText("Show"), { target: { value: "finished" } });
    expect(await screen.findByText("ls")).toBeTruthy();
    expect(screen.getByText(/Shell · 1s · Failed/)).toBeTruthy();
    await fireEvent.change(screen.getByLabelText("Show"), { target: { value: "running" } });

    // Only the helper has a transcript.
    const links = screen.getAllByRole("button", { name: "View transcript" });
    expect(links).toHaveLength(1);
    await fireEvent.click(links[0]);
    expect(await screen.findByText(/edit_file src\/a\.ts/)).toBeTruthy();
    expect(loadTranscript).toHaveBeenCalledWith(expect.objectContaining({ id: "t1234567" }));
    await fireEvent.click(screen.getByRole("button", { name: "‹ Back" }));
    expect(await screen.findByText("npm test -- --watch")).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Background tasks" })).toBeNull());
  });

  it("asks before stopping a command or the reply; a queued message goes at once", async () => {
    const onStop = vi.fn(async () => undefined);
    render(BackgroundTasks, { list: parseTasks([shell, web, queued]), onStop });
    await fireEvent.click(screen.getByRole("button", { name: "3 running tasks" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Stop npm test -- --watch" }));
    expect(screen.getByText("Stop this command?")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Keep" }));
    expect(onStop).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Stop Search: svelte runes" }));
    expect(screen.getByText("Stop the reply?")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(onStop).toHaveBeenCalledWith(expect.objectContaining({ id: "tc_w" })));
    await fireEvent.click(screen.getByRole("button", { name: "Stop then fix the docs" }));
    await waitFor(() => expect(onStop).toHaveBeenCalledWith(expect.objectContaining({ id: "q1" })));
  });

  it("without a stop handler there are no stop buttons; a task that can't stop has none", async () => {
    const { unmount } = render(BackgroundTasks, { list: parseTasks([shell]) });
    await fireEvent.click(screen.getByRole("button", { name: "1 running task" }));
    expect(screen.queryByRole("button", { name: /^Stop / })).toBeNull();
    unmount();
    render(BackgroundTasks, { list: parseTasks([{ ...shell, stop: undefined }]), onStop: vi.fn() });
    await fireEvent.click(screen.getByRole("button", { name: "1 running task" }));
    expect(screen.queryByRole("button", { name: /^Stop / })).toBeNull();
  });
});
