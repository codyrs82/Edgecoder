import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/svelte";

const api = vi.hoisted(() => ({
  listCloudRepos: vi.fn(),
  listCloudBranches: vi.fn(),
  startCloudSession: vi.fn(),
  getCloudSnapshot: vi.fn(),
  cloudSessionCommand: vi.fn(),
  chooseCloudSessionRepo: vi.fn(),
  pullCodeCloudBranch: vi.fn(),
  machineCommandResult: vi.fn(),
  machineSessionCommand: vi.fn(),
}));
vi.mock("../src/lib/api", () => api);
// End-to-end encrypted accounts (docs/chat-e2e.md "Sessions started in the cloud"): sealing is the crypto's job, tested elsewhere.
const e2e = vi.hoisted(() => ({ available: false, sealedFirstMessage: vi.fn() }));
vi.mock("../src/lib/chat-e2e-app", () => ({ chatE2E: {}, chatE2EAvailable: () => e2e.available }));
vi.mock("../src/lib/session-e2e-sync", () => ({ sealedFirstMessage: e2e.sealedFirstMessage }));
const dialog = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
const shell = vi.hoisted(() => ({ open: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@tauri-apps/plugin-shell", () => shell);

import NewCloudSessionDialog from "../src/components/NewCloudSessionDialog.svelte";
import CloudSessionPanel from "../src/components/CloudSessionPanel.svelte";
import { rememberProject, rememberProjectRemote } from "../src/lib/projects";
import type { CloudSessionSummary } from "../src/lib/cloud-sessions";

const SID = "3f2a9c10-1111-4111-8111-111111111111";
const portalError = (status: number, code: string, message?: string) => Object.assign(new Error(message ?? code), { status, code, message: message ?? code });

beforeEach(() => {
  localStorage.clear();
  api.listCloudRepos.mockResolvedValue([
    { fullName: "acme/app", defaultBranch: "main", private: true, pushedAtMs: 2 },
    { fullName: "acme/site", defaultBranch: "trunk", private: false, pushedAtMs: 1 },
  ]);
  api.listCloudBranches.mockResolvedValue({ defaultBranch: "main", branches: ["main", "dev"] });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("New session: no computer to pick", () => {
  const props = (over = {}) => ({ onClose: vi.fn(), onStarted: vi.fn(), onThisMac: vi.fn(), onConnectGitHub: vi.fn(), ...over });

  it("asks for no computer: runs in the cloud, and Open a folder instead starts the usual coding chat here", async () => {
    const p = props();
    render(NewCloudSessionDialog, p);
    await screen.findByRole("dialog", { name: "New session" });
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByText(/This Mac|Where it runs/)).toBeNull();
    expect(screen.getByTestId("new-session-where").textContent).toBe("Runs in the cloud. Uses this computer when it needs a folder here.");
    await fireEvent.click(screen.getByRole("button", { name: "Open a folder instead" }));
    expect(p.onThisMac).toHaveBeenCalled();
    expect(api.startCloudSession).not.toHaveBeenCalled();
  });

  it("lists the account's repositories, picks a branch and starts the session with the first message", async () => {
    api.startCloudSession.mockResolvedValue({ sessionId: SID, agentId: "cloud-workspaces" });
    const p = props();
    render(NewCloudSessionDialog, p);
    const start = screen.getByRole("button", { name: "Start" });
    await fireEvent.click(await screen.findByRole("button", { name: /acme\/app/ }));
    expect(api.listCloudBranches).toHaveBeenCalledWith("acme/app");
    await fireEvent.input(screen.getByRole("textbox", { name: /First message/ }), { target: { value: "Fix the failing tests" } });
    await fireEvent.click(start);
    await waitFor(() => expect(p.onStarted).toHaveBeenCalled());
    // The default branch isn't sent (the portal uses it anyway).
    expect(api.startCloudSession).toHaveBeenCalledWith({ repo: "acme/app", mode: "ask", text: "Fix the failing tests" });
    expect(p.onStarted.mock.calls[0][0]).toEqual({ sessionId: SID, repo: "acme/app", branch: null, title: "Fix the failing tests" });
  });

  it("starts with no repo by default: an empty project, nothing about a branch sent", async () => {
    api.startCloudSession.mockResolvedValue({ sessionId: SID, agentId: "cloud-workspaces" });
    const p = props();
    render(NewCloudSessionDialog, p);
    expect((await screen.findByRole("button", { name: /No repo/ })).getAttribute("aria-pressed")).toBe("true");
    const start = screen.getByRole("button", { name: "Start" });
    expect(start).toHaveProperty("disabled", false);
    await fireEvent.input(screen.getByRole("textbox", { name: /First message/ }), { target: { value: "Make a landing page" } });
    await fireEvent.click(start);
    await waitFor(() => expect(api.startCloudSession).toHaveBeenCalledWith({ mode: "ask", text: "Make a landing page" }));
    expect(p.onStarted.mock.calls[0][0]).toEqual({ sessionId: SID, repo: null, branch: null, title: "Make a landing page" });
  });

  it("takes a typed owner/repo that isn't in the list", async () => {
    api.startCloudSession.mockResolvedValue({ sessionId: SID, agentId: "cloud-workspaces" });
    api.listCloudBranches.mockRejectedValue(portalError(502, "github_unavailable"));
    const p = props();
    render(NewCloudSessionDialog, p);
    await screen.findByRole("button", { name: /acme\/app/ });
    await fireEvent.input(screen.getByRole("textbox", { name: "Search your repositories" }), { target: { value: "https://github.com/other/tool" } });
    await fireEvent.click(await screen.findByRole("button", { name: "other/tool" }));
    await fireEvent.input(screen.getByRole("textbox", { name: "Branch" }), { target: { value: "feature/x" } });
    await fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(api.startCloudSession).toHaveBeenCalledWith({ repo: "other/tool", branch: "feature/x", mode: "ask" }));
  });

  it("an encrypted account: starts it empty, sends the first message and the title sealed; trying again reuses that session", async () => {
    e2e.available = true;
    api.startCloudSession.mockImplementation(async (b: { text?: string }) => {
      if (b.text) throw portalError(409, "e2e_first_message", "Your sessions are end-to-end encrypted: update the app to start one in the cloud.");
      return { sessionId: SID, agentId: "cloud-workspaces" };
    });
    const sealed = { message: { sessionId: SID, e2e: { messageId: "cq-x" }, cloud: {} }, title: { sessionId: SID, e2eTitle: { kid: "k" } } };
    e2e.sealedFirstMessage.mockResolvedValue(sealed);
    api.machineCommandResult.mockRejectedValueOnce(portalError(0, "timeout", "Can't reach EdgeCoder right now.")).mockResolvedValue({});
    api.machineSessionCommand.mockResolvedValue({ commandId: "cloud-done-x" });
    const p = props();
    render(NewCloudSessionDialog, p);
    await fireEvent.click(await screen.findByRole("button", { name: /acme\/app/ }));
    await fireEvent.input(screen.getByRole("textbox", { name: /First message/ }), { target: { value: "Fix the failing tests" } });
    await fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await screen.findByRole("alert");
    expect(api.startCloudSession).toHaveBeenCalledTimes(2);
    expect(api.startCloudSession.mock.calls[1][0]).toEqual({ repo: "acme/app", mode: "ask" });
    expect(e2e.sealedFirstMessage).toHaveBeenCalledWith({}, SID, "Fix the failing tests", "Fix the failing tests");
    expect(p.onStarted).not.toHaveBeenCalled();
    // Again: the same empty session, not a second one.
    await fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(p.onStarted).toHaveBeenCalled());
    expect(api.startCloudSession).toHaveBeenCalledTimes(2);
    expect(api.machineCommandResult).toHaveBeenLastCalledWith("cloud-workspaces", "message", sealed.message);
    expect(api.machineSessionCommand).toHaveBeenCalledWith("cloud-workspaces", "settings", sealed.title);
    expect(p.onStarted.mock.calls[0][0]).toMatchObject({ sessionId: SID, repo: "acme/app" });
    e2e.available = false;
  });

  it("shows the portal's refusal as a friendly line", async () => {
    api.startCloudSession.mockRejectedValue(portalError(409, "unfunded", "Can't start it in the cloud: add cSats to continue in the cloud."));
    const p = props();
    render(NewCloudSessionDialog, p);
    await fireEvent.click(await screen.findByRole("button", { name: /acme\/site/ }));
    await fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Add cSats to your wallet to run sessions in the cloud.");
    expect(p.onStarted).not.toHaveBeenCalled();
  });

  it("GitHub not connected: says so and offers Connect GitHub", async () => {
    api.listCloudRepos.mockRejectedValue(portalError(409, "no_token", "Connect GitHub to start a session in the cloud."));
    const p = props();
    render(NewCloudSessionDialog, p);
    expect(await screen.findByText(/Connect GitHub in Settings › Integrations/)).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Connect GitHub" }));
    expect(p.onConnectGitHub).toHaveBeenCalled();
  });
});

describe("A session in the cloud, in the Code view", () => {
  const session = (over: Partial<CloudSessionSummary> = {}): CloudSessionSummary => ({
    sessionId: SID, title: "Fix the failing tests", status: "idle", updatedAtMs: 1, pendingApprovals: 0, repo: "acme/app", branch: "dev", runner: { state: "cloud", text: "In the cloud" }, ...over,
  });
  const snapshot = (over: Record<string, unknown> = {}) => ({
    session: { id: SID, title: "Fix the failing tests", mode: "ask", running: false, pending: 0, queued: 0 },
    running: null,
    pending: [],
    tail: [{ id: "m1", role: "user", content: "Fix the failing tests", at: 1 }, { id: "m2", role: "assistant", content: "All green now.", at: 2 }],
    ...over,
  });

  it("shows the transcript, the runner status and the edgecoder/cloud branch; never Offline", async () => {
    api.getCloudSnapshot.mockResolvedValue(snapshot());
    render(CloudSessionPanel, { session: session() });
    expect(await screen.findByText("All green now.")).toBeTruthy();
    expect(screen.getByText(/acme\/app · from dev/)).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Idle");
    expect(screen.getByText("edgecoder/cloud/3f2a9c10-111")).toBeTruthy();
    expect(document.body.textContent?.toLowerCase()).not.toContain("offline");
  });

  it("a session with no repo yet: Choose a repo to push, then Pull and GitHub show up", async () => {
    api.getCloudSnapshot.mockResolvedValue(snapshot());
    api.chooseCloudSessionRepo.mockResolvedValue({ repo: "acme/app", workBranch: "edgecoder/cloud/3f2a9c10-111", pushed: true });
    render(CloudSessionPanel, { session: session({ repo: null, branch: null }) });
    expect(await screen.findByText(/No repo yet/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Pull/ })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Choose a repo to push" }));
    await fireEvent.input(screen.getByRole("textbox", { name: "Repository to push to" }), { target: { value: "https://github.com/acme/app" } });
    await fireEvent.click(screen.getByRole("button", { name: "Push here" }));
    await waitFor(() => expect(api.chooseCloudSessionRepo).toHaveBeenCalledWith(SID, "acme/app"));
    expect(await screen.findByText("Pushed to acme/app on edgecoder/cloud/3f2a9c10-111.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open on GitHub" })).toBeTruthy();
    expect(document.body.textContent?.toLowerCase()).not.toContain("offline");
  });

  it("shows what the cloud is doing, and Stop cancels the turn", async () => {
    api.getCloudSnapshot.mockResolvedValue(snapshot({ session: { id: SID, title: "T", mode: "ask", running: true, pending: 0, queued: 0 }, running: { turnId: "t1", text: "Running npm test…" } }));
    api.cloudSessionCommand.mockResolvedValue({ commandId: "cloud-done-x" });
    render(CloudSessionPanel, { session: session({ status: "running" }) });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Running npm test…"));
    await fireEvent.click(screen.getByRole("button", { name: /Stop/ }));
    expect(api.cloudSessionCommand).toHaveBeenCalledWith("cancel", { sessionId: SID });
  });

  it("sends a message and answers an approval", async () => {
    api.getCloudSnapshot.mockResolvedValue(snapshot({ pending: [{ callId: "c1", tool: "run_command", detail: "npm install" }] }));
    api.cloudSessionCommand.mockResolvedValue({ commandId: "cloud-msg-x" });
    render(CloudSessionPanel, { session: session() });
    await screen.findByRole("group", { name: "Approval for run_command" });
    expect(screen.getByRole("status").textContent).toBe("Waiting for your approval");
    await fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(api.cloudSessionCommand).toHaveBeenCalledWith("approve", { sessionId: SID, callId: "c1", approved: true });
    await fireEvent.input(screen.getByLabelText("Message the session"), { target: { value: "Now add a test" } });
    await fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(api.cloudSessionCommand).toHaveBeenCalledWith("message", { sessionId: SID, text: "Now add a test" }));
  });

  it("a refused message keeps the draft and says why", async () => {
    api.getCloudSnapshot.mockResolvedValue(snapshot());
    api.cloudSessionCommand.mockRejectedValue(portalError(409, "wallet_spent"));
    render(CloudSessionPanel, { session: session() });
    await screen.findByText("All green now.");
    const box = screen.getByLabelText("Message the session") as HTMLTextAreaElement;
    await fireEvent.input(box, { target: { value: "More" } });
    await fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByRole("alert")).textContent).toContain("cSats balance is spent");
    expect(box.value).toBe("More");
  });

  it("Pull checks the branch out in a local checkout of the repository", async () => {
    rememberProject("/Users/me/code/app");
    rememberProjectRemote("/Users/me/code/app", "https://github.com/acme/app.git");
    api.getCloudSnapshot.mockResolvedValue(snapshot());
    api.pullCodeCloudBranch.mockResolvedValue({ ok: true, branch: "edgecoder/cloud/3f2a9c10-111", message: "ok" });
    const onPulled = vi.fn();
    render(CloudSessionPanel, { session: session(), onPulled });
    await fireEvent.click(await screen.findByRole("button", { name: "Pull into app" }));
    await waitFor(() => expect(onPulled).toHaveBeenCalledWith("/Users/me/code/app"));
    expect(api.pullCodeCloudBranch).toHaveBeenCalledWith("/Users/me/code/app", "edgecoder/cloud/3f2a9c10-111");
  });

  it("without a local checkout, Pull asks for a folder", async () => {
    api.getCloudSnapshot.mockResolvedValue(snapshot());
    api.pullCodeCloudBranch.mockResolvedValue({ ok: false, message: "This folder has uncommitted changes: a.ts" });
    dialog.open.mockResolvedValue("/Users/me/elsewhere");
    render(CloudSessionPanel, { session: session() });
    await fireEvent.click(await screen.findByRole("button", { name: "Pull into a folder…" }));
    expect((await screen.findByRole("alert")).textContent).toContain("uncommitted changes");
    expect(api.pullCodeCloudBranch).toHaveBeenCalledWith("/Users/me/elsewhere", "edgecoder/cloud/3f2a9c10-111");
  });
});
