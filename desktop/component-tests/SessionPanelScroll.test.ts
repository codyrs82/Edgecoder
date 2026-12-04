// A Code session followed from this app (CloudSessionPanel, MachineSessionPanel) reads like a chat:
// it opens at the latest messages, follows new output while the reader is at the bottom, and leaves
// a reader who scrolled up where they are. App polls its session lists every 15 s and hands the
// panel a fresh `session` object each time; that must not reload the transcript (which emptied the
// thread and dropped the reader back at the top).
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/svelte";

const api = vi.hoisted(() => ({
  getCloudSnapshot: vi.fn(),
  cloudSessionCommand: vi.fn(),
  chooseCloudSessionRepo: vi.fn(),
  pullCodeCloudBranch: vi.fn(),
  machineCommandResult: vi.fn(),
  codeStepUpWithCode: vi.fn(),
  // Account copy (#816) and sealed copies (#818): none here, so the panels read the Mac's snapshot.
  machineSessionAccount: vi.fn().mockRejectedValue(new Error("no account copy")),
  portalE2EApi: {},
}));
vi.mock("../src/lib/api", () => api);
vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn().mockResolvedValue(undefined) }));

import CloudSessionPanel from "../src/components/CloudSessionPanel.svelte";
import MachineSessionPanel from "../src/components/MachineSessionPanel.svelte";
import type { CloudSessionSummary } from "../src/lib/cloud-sessions";
import type { RemoteCodeMachine, RemoteCodeSession } from "../src/lib/account-code";

Element.prototype.scrollTo ??= function () {};

// jsdom has no layout: the conversation region reports this size.
const layout = { scrollHeight: 2000, clientHeight: 500 };
const isRegion = (el: Element) => el.getAttribute?.("aria-label") === "Conversation";
const origSH = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!;
const origCH = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!;
beforeEach(() => {
  Object.defineProperty(Element.prototype, "scrollHeight", { configurable: true, get() { return isRegion(this) ? layout.scrollHeight : origSH.get!.call(this); } });
  Object.defineProperty(Element.prototype, "clientHeight", { configurable: true, get() { return isRegion(this) ? layout.clientHeight : origCH.get!.call(this); } });
  layout.scrollHeight = 2000;
  layout.clientHeight = 500;
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  Object.defineProperty(Element.prototype, "scrollHeight", origSH);
  Object.defineProperty(Element.prototype, "clientHeight", origCH);
});

const SID = "3f2a9c10-1111-4111-8111-111111111111";
const tail = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "assistant" : "user", content: `message ${i}`, at: i + 1 }));
const snapshot = (n: number, running: string | null = "Searching the code…") => ({
  session: { id: SID, title: "Fix the tests", mode: "ask", running: !!running, pending: 0, queued: 0 },
  running: running ? { turnId: "t1", text: running } : null,
  pending: [],
  tail: tail(n),
});

const region = () => screen.getByRole("region", { name: "Conversation" });
const jump = () => screen.queryByRole("button", { name: "Jump to latest" });
async function scrollTo(top: number) {
  region().scrollTop = top;
  await fireEvent.scroll(region());
}

const cloudSession = (): CloudSessionSummary => ({
  sessionId: SID, title: "Fix the tests", status: "running", updatedAtMs: Date.now(), pendingApprovals: 0, repo: "acme/app", branch: "main", runner: { state: "cloud", text: "In the cloud" },
});
const remoteSession = (): RemoteCodeSession => ({ agentId: "mac-2", sessionId: SID, title: "Fix the tests", projectName: "app", status: "running", updatedAtMs: Date.now(), pendingApprovals: 0 });
const machine = (): RemoteCodeMachine => ({ agentId: "mac-2", name: "Studio", online: true, controls: "on", lastSeenMs: Date.now(), sessions: [] });

describe.each([
  {
    name: "a session in the cloud",
    setSnapshot: (s: unknown) => api.getCloudSnapshot.mockResolvedValue(s),
    snapshotCalls: () => api.getCloudSnapshot.mock.calls.length,
    mount: () => render(CloudSessionPanel, { session: cloudSession() }),
    // App's 15 s poll: the same session, a new object.
    repoll: (r: ReturnType<typeof render>) => r.rerender({ session: cloudSession() }),
  },
  {
    name: "a session on another machine",
    setSnapshot: (s: unknown) => api.machineCommandResult.mockResolvedValue(s),
    snapshotCalls: () => api.machineCommandResult.mock.calls.filter((c) => c[1] === "snapshot").length,
    mount: () => render(MachineSessionPanel, { machine: machine(), session: remoteSession() }),
    repoll: (r: ReturnType<typeof render>) => r.rerender({ machine: machine(), session: remoteSession() }),
  },
])("$name: scroll", ({ setSnapshot, snapshotCalls, mount, repoll }) => {
  it("opens at the latest output and follows new output while the reader is at the bottom", async () => {
    setSnapshot(snapshot(20));
    mount();
    await screen.findByText("message 19");
    await waitFor(() => expect(region().scrollTop).toBe(2000));

    layout.scrollHeight = 2600;
    await fireEvent.load(region());
    await waitFor(() => expect(region().scrollTop).toBe(2600));
    expect(jump()).toBeNull();
  });

  it("the app's session-list poll keeps the transcript and the reader's place (no reload, no jump to the top)", async () => {
    setSnapshot(snapshot(20));
    const r = mount();
    await screen.findByText("message 19");
    await waitFor(() => expect(region().scrollTop).toBe(2000));
    const loads = snapshotCalls();

    await scrollTo(700);
    await repoll(r);
    await new Promise((res) => setTimeout(res, 30));
    expect(screen.queryByText("Loading the session…")).toBeNull();
    expect(screen.getByText("message 19")).toBeTruthy();
    expect(snapshotCalls()).toBe(loads);
    expect(region().scrollTop).toBe(700);
  });

  it("a reader who scrolled up stays put while output arrives; Jump to latest brings them back", async () => {
    setSnapshot(snapshot(20));
    mount();
    await screen.findByText("message 19");
    await waitFor(() => expect(region().scrollTop).toBe(2000));
    await scrollTo(600);
    expect(jump()).toBeTruthy();

    layout.scrollHeight = 3000;
    await fireEvent.load(region());
    await new Promise((res) => setTimeout(res, 50));
    expect(region().scrollTop).toBe(600);

    const spy = vi.spyOn(region(), "scrollTo");
    await fireEvent.click(jump()!);
    expect(spy).toHaveBeenCalledWith({ top: 3000, behavior: "smooth" });
  });
});
