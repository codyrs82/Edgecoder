// A bit on another of the account's desktops, opened in the app (RemoteBitView.svelte): its
// conversation and controls through the portal's relay, never the browser, never a machine name.
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/svelte";

const api = vi.hoisted(() => ({
  getRemoteBit: vi.fn(),
  remoteBitCommand: vi.fn(),
}));
vi.mock("../src/lib/api", () => api);
vi.mock("../src/lib/bots-store", () => ({ refreshCloudBots: vi.fn() }));
const shell = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-shell", () => shell);

import RemoteBitView from "../src/pages/RemoteBitView.svelte";
import type { RemoteBit } from "../src/lib/account-bits";

const bit = (over: Partial<RemoteBit> = {}): RemoteBit => ({ id: "h1", name: "Harry", role: "Lead Developer", status: "idle", enabled: true, statusLine: "Idle", agentId: "mac-2", connected: true, ...over });
const answer = (over: Record<string, unknown> = {}) => ({
  bot: { id: "h1", name: "Harry", role: "Lead Developer", status: "idle", enabled: true, tail: [{ id: "m1", role: "assistant", content: "Tests are green.", atMs: 1 }] },
  machine: { agentId: "mac-2", machineName: "MAW-MB-02", online: true, controls: "on" },
  runner: { state: "machine", text: "Desktop connected", canMessage: false },
  ...over,
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("RemoteBitView", () => {
  it("shows the conversation, messages it and pauses it through the relay; no machine name, no browser", async () => {
    api.getRemoteBit.mockResolvedValue(answer());
    api.remoteBitCommand.mockResolvedValue({ ok: true, commandId: "cmd-12345678" });
    render(RemoteBitView, { props: { bit: bit() } });
    expect(await screen.findByText("Tests are green.")).toBeTruthy();
    expect(api.getRemoteBit).toHaveBeenCalledWith("mac-2", "h1");
    expect(screen.getByText(/Desktop connected/)).toBeTruthy();
    await fireEvent.input(screen.getByLabelText("Message Harry"), { target: { value: "Ship it" } });
    await fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(api.remoteBitCommand).toHaveBeenCalledWith("mac-2", "h1", "message", { content: "Ship it" }));
    await fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(api.remoteBitCommand).toHaveBeenCalledWith("mac-2", "h1", "pause"));
    expect(document.body.textContent).not.toMatch(/MAW-MB-02|\bOn \w|Cloud/);
    expect(shell.open).not.toHaveBeenCalled();
  });

  it("while its desktop is away: the cloud's line when it carries on, else messages wait", async () => {
    api.getRemoteBit.mockResolvedValue(answer({ machine: { online: false, controls: "on" }, runner: { state: "grace", text: "Continues in the cloud in 2 min", canMessage: true } }));
    render(RemoteBitView, { props: { bit: bit({ connected: false }) } });
    expect(await screen.findByText(/Continues in the cloud in 2 min/)).toBeTruthy();
    expect((screen.getByLabelText("Message Harry") as HTMLTextAreaElement).disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
    cleanup();
    api.getRemoteBit.mockResolvedValue(answer({ machine: { online: false, controls: "on" }, runner: { state: "waiting", text: "", canMessage: false } }));
    render(RemoteBitView, { props: { bit: bit({ connected: false }) } });
    expect(await screen.findByText(/Messages run when its desktop app is back\./)).toBeTruthy();
    expect((screen.getByLabelText("Message Harry") as HTMLTextAreaElement).disabled).toBe(true);
  });

  it("a bit only reported (no relay): its status, read-only, with the one line", async () => {
    render(RemoteBitView, { props: { bit: bit({ agentId: undefined, connected: false, status: "paused", statusLine: "Paused" }) } });
    expect(screen.getByText(/Messages reach it when its desktop app is connected\./)).toBeTruthy();
    expect(api.getRemoteBit).not.toHaveBeenCalled();
    expect((screen.getByLabelText("Message Harry") as HTMLTextAreaElement).disabled).toBe(true);
  });
});
