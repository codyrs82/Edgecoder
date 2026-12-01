import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/svelte";

const api = vi.hoisted(() => ({
  pullBotCloudBranch: vi.fn(),
  dismissBotCloudBranch: vi.fn(),
  getCloudFailover: vi.fn(),
  setCloudFailover: vi.fn(),
  listBots: vi.fn(),
  listCloudBots: vi.fn(),
  botErrorText: (e: unknown) => (e as Error).message,
}));
vi.mock("../src/lib/api", () => api);
const shell = vi.hoisted(() => ({ open: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@tauri-apps/plugin-shell", () => shell);
const toast = vi.hoisted(() => ({ notify: vi.fn() }));
vi.mock("../src/lib/toast", () => toast);

import CloudBranchAsk from "../src/components/CloudBranchAsk.svelte";
import CloudFailoverSettings from "../src/components/CloudFailoverSettings.svelte";
import { announceCloudBranch } from "../src/lib/bots-store";
import type { Bot } from "../src/lib/bots";

/* Cloud failover hand-back (docs/cloud-workspaces.md): ask, never pull on its own. */
const bot = (over: Partial<Bot> = {}): Bot =>
  ({
    id: "bot_harry",
    name: "Harry",
    role: "Engineer",
    instructions: "",
    projectRoot: "/Users/me/app",
    repository: "acme/app",
    enabled: true,
    schedule: "",
    budgetCSatsPerDay: 100,
    allowedTools: [],
    autoApproveEdits: true,
    color: "#0090ff",
    createdAtMs: 0,
    updatedAtMs: 0,
    status: "idle",
    spentTodayCSats: 0,
    pending: [],
    queuedMessages: 0,
    cloudBranch: { branch: "edgecoder/cloud/fix-ci", url: "https://github.com/acme/app/pull/7", number: 7, epoch: 2, atMs: 1 },
    ...over,
  }) as Bot;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("CloudBranchAsk", () => {
  it("asks with the branch and its PR, and pulls nothing until asked", () => {
    render(CloudBranchAsk, { bot: bot() });
    expect(screen.getByText("Continued in the cloud: pull its branch?")).toBeTruthy();
    expect(screen.getByText("edgecoder/cloud/fix-ci")).toBeTruthy();
    expect(screen.getByText(/PR #7/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pull" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Not now" })).toBeTruthy();
    expect(api.pullBotCloudBranch).not.toHaveBeenCalled();
  });

  it("shows nothing without a cloud branch", () => {
    render(CloudBranchAsk, { bot: bot({ cloudBranch: undefined }) });
    expect(screen.queryByTestId("cloud-branch-ask")).toBeNull();
  });

  it("Pull on a clean checkout reports the new bot", async () => {
    const onChange = vi.fn();
    const after = bot({ cloudBranch: undefined });
    api.pullBotCloudBranch.mockResolvedValue({ ok: true, branch: "edgecoder/cloud/fix-ci", message: "Pulled", bot: after });
    render(CloudBranchAsk, { bot: bot(), onChange });
    await fireEvent.click(screen.getByRole("button", { name: "Pull" }));
    expect(api.pullBotCloudBranch).toHaveBeenCalledWith("bot_harry");
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(after));
  });

  it("a dirty checkout: says what's uncommitted and offers Open on GitHub", async () => {
    const onChange = vi.fn();
    api.pullBotCloudBranch.mockResolvedValue({
      ok: false,
      reason: "dirty",
      dirty: ["src/a.ts"],
      message: "Uncommitted changes in this folder (src/a.ts). Commit or stash them, then pull, or open the branch on GitHub.",
      url: "https://github.com/acme/app/pull/7",
      bot: bot(),
    });
    render(CloudBranchAsk, { bot: bot(), onChange });
    await fireEvent.click(screen.getByRole("button", { name: "Pull" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Uncommitted changes in this folder (src/a.ts)"));
    expect(onChange).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Open on GitHub" }));
    expect(shell.open).toHaveBeenCalledWith("https://github.com/acme/app/pull/7");
  });

  it("Not now forgets the ask", async () => {
    const onChange = vi.fn();
    const after = bot({ cloudBranch: undefined });
    api.dismissBotCloudBranch.mockResolvedValue(after);
    render(CloudBranchAsk, { bot: bot(), onChange });
    await fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(api.dismissBotCloudBranch).toHaveBeenCalledWith("bot_harry");
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(after));
    expect(api.pullBotCloudBranch).not.toHaveBeenCalled();
  });

  it("one-line notice once per failover", () => {
    const said: string[] = [];
    const say = (t: string) => said.push(t);
    announceCloudBranch([bot()], say);
    announceCloudBranch([bot()], say);
    expect(said).toEqual(["Harry continued in the cloud: pull its branch?"]);
    announceCloudBranch([bot({ cloudBranch: undefined })], say);
    announceCloudBranch([bot({ cloudBranch: { branch: "edgecoder/cloud/next", epoch: 3, atMs: 2 } })], say);
    expect(said).toHaveLength(2);
  });
});

describe("CloudFailoverSettings", () => {
  it("one switch, shown when the server has failover on; turning it off saves", async () => {
    api.getCloudFailover.mockResolvedValue({ serverEnabled: true, enabled: true });
    api.setCloudFailover.mockResolvedValue({ serverEnabled: true, enabled: false });
    render(CloudFailoverSettings);
    const sw = await screen.findByRole("switch", { name: "Continue in the cloud" });
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("When this Mac is away, its bits and Code sessions keep working on GitHub in the cloud.")).toBeTruthy();
    await fireEvent.click(sw);
    expect(api.setCloudFailover).toHaveBeenCalledWith(false);
    await waitFor(() => expect(sw.getAttribute("aria-checked")).toBe("false"));
  });

  it("hidden when the server has it off or the account isn't signed in", async () => {
    api.getCloudFailover.mockResolvedValue({ serverEnabled: false, enabled: true });
    render(CloudFailoverSettings);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("switch")).toBeNull();
    cleanup();
    api.getCloudFailover.mockRejectedValue(new Error("401"));
    render(CloudFailoverSettings);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("a failed save puts it back", async () => {
    api.getCloudFailover.mockResolvedValue({ serverEnabled: true, enabled: true });
    api.setCloudFailover.mockRejectedValue(new Error("Try again."));
    render(CloudFailoverSettings);
    const sw = await screen.findByRole("switch");
    await fireEvent.click(sw);
    await waitFor(() => expect(toast.notify).toHaveBeenCalledWith("Couldn't save: Try again.", "error"));
    expect(sw.getAttribute("aria-checked")).toBe("true");
  });
});
