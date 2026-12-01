// Where a reply ran (lib/ran-note.ts, the portal's run-routing.ts ranNote): "Ran on Desktop" or
// "Ran in the cloud" under each reply in Code sessions and bits, never a machine's name.
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/svelte";

const api = vi.hoisted(() => ({
  getCloudSnapshot: vi.fn(),
  cloudSessionCommand: vi.fn(),
  chooseCloudSessionRepo: vi.fn(),
  pullCodeCloudBranch: vi.fn(),
  getRemoteBit: vi.fn(),
  remoteBitCommand: vi.fn(),
  getCloudBot: vi.fn(),
  messageCloudBot: vi.fn(),
  botMessages: vi.fn(),
  botHistory: vi.fn(),
  updateBot: vi.fn(),
  botErrorText: (e: unknown) => String(e),
}));
vi.mock("../src/lib/api", () => api);
vi.mock("../src/lib/bots-store", () => ({ refreshCloudBots: vi.fn(), refreshBots: vi.fn().mockResolvedValue([]) }));
vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
Element.prototype.scrollTo ??= function () {};

import ChatMessage from "../src/components/ChatMessage.svelte";
import CloudSessionPanel from "../src/components/CloudSessionPanel.svelte";
import RemoteBitView from "../src/pages/RemoteBitView.svelte";
import BotView from "../src/pages/BotView.svelte";
import { bitReplyWhere, codeReplyWhere, ranNote } from "../src/lib/ran-note";
import type { Bot } from "../src/lib/bots";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const notes = () => screen.queryAllByTestId("ran-note").map((n) => n.textContent);

describe("ran note rule", () => {
  it("Code replies: the cloud when the session or the turn ran there, else Desktop", () => {
    expect(ranNote(codeReplyWhere({ syncExtra: { ranIn: "cloud" } }))).toBe("Ran in the cloud");
    expect(ranNote(codeReplyWhere({ ranIn: "cloud" }))).toBe("Ran in the cloud");
    expect(ranNote(codeReplyWhere({}, true))).toBe("Ran in the cloud");
    expect(ranNote(codeReplyWhere({ syncExtra: {} }))).toBe("Ran on Desktop");
  });
  it("bit replies: a cloud bit or a cloud-… turn ran in the cloud, else Desktop", () => {
    expect(bitReplyWhere({ id: "m1" }, "cloud")).toBe("cloud");
    expect(bitReplyWhere({ id: "cloud-42" })).toBe("cloud");
    expect(bitReplyWhere({ id: "m1" }, "mac-2")).toBe("desktop");
  });
});

describe("the note in the Code session views", () => {
  it("the Code view chat's reply (ChatMessage): Ran on Desktop, or Ran in the cloud for a cloud turn", () => {
    render(ChatMessage, { role: "assistant", content: "Done here.", ranWhere: codeReplyWhere({ syncExtra: {} }) });
    render(ChatMessage, { role: "assistant", content: "Done there.", ranWhere: codeReplyWhere({ syncExtra: { ranIn: "cloud" } }) });
    expect(notes()).toEqual(["Ran on Desktop", "Ran in the cloud"]);
  });
  it("no note while streaming, nor on a user message", () => {
    render(ChatMessage, { role: "assistant", content: "Working", streaming: true, ranWhere: "desktop" });
    render(ChatMessage, { role: "user", content: "Hi" });
    expect(notes()).toEqual([]);
  });
  it("a cloud session: each reply says Ran in the cloud", async () => {
    api.getCloudSnapshot.mockResolvedValue({
      session: { id: "3f2a9c10-1111-4111-8111-111111111111", title: "T", mode: "ask", running: false, pending: 0, queued: 0 },
      running: null,
      pending: [],
      tail: [{ id: "m1", role: "user", content: "Fix it", at: 1 }, { id: "m2", role: "assistant", content: "All green now.", at: 2 }],
    });
    render(CloudSessionPanel, { session: { sessionId: "3f2a9c10-1111-4111-8111-111111111111", title: "T", status: "idle", updatedAtMs: 1, pendingApprovals: 0, repo: "acme/app", branch: "dev", runner: { state: "cloud", text: "In the cloud" } } });
    expect(await screen.findByText("All green now.")).toBeTruthy();
    expect(notes()).toEqual(["Ran in the cloud"]);
  });
});

describe("the note in the bit views", () => {
  it("another desktop's bit: its own replies Ran on Desktop, the cloud's while it was away Ran in the cloud; no machine name", async () => {
    api.getRemoteBit.mockResolvedValue({
      bot: { id: "h1", name: "Harry", role: "Dev", status: "idle", enabled: true, tail: [{ id: "m1", role: "assistant", content: "Tests are green.", atMs: 1 }, { id: "cloud-7", role: "assistant", content: "Carried on.", atMs: 2 }] },
      machine: { agentId: "mac-2", machineName: "MAW-MB-02", online: true, controls: "on" },
      runner: { state: "machine", text: "Desktop connected", canMessage: false },
    });
    render(RemoteBitView, { props: { bit: { id: "h1", name: "Harry", role: "Dev", status: "idle", enabled: true, statusLine: "Idle", agentId: "mac-2", connected: true } } });
    expect(await screen.findByText("Carried on.")).toBeTruthy();
    expect(notes()).toEqual(["Ran on Desktop", "Ran in the cloud"]);
    expect(document.body.textContent).not.toContain("MAW-MB-02");
  });
  it("a bit on this computer: its reply Ran on Desktop", async () => {
    const bot = { id: "bot_h", name: "Harry", role: "Dev", instructions: "", projectRoot: "/tmp/x", enabled: true, schedule: "", budgetCSatsPerDay: 100, allowedTools: [], autoApproveEdits: true, compute: { policy: "local_first" }, color: "#0090ff", createdAtMs: 0, updatedAtMs: 0, status: "idle", spentTodayCSats: 0, pending: [], queuedMessages: 0 } as unknown as Bot;
    api.botHistory.mockResolvedValue([]);
    api.updateBot.mockResolvedValue(bot);
    api.botMessages.mockResolvedValue([{ id: "a1", role: "assistant", content: "Checked the logs.", atMs: 0, events: [{ type: "text", content: "Checked the logs." }] }]);
    render(BotView, { bot, onEdit: vi.fn(), onDeleted: vi.fn(), onOpenSettings: vi.fn() });
    expect(await screen.findByText("Checked the logs.")).toBeTruthy();
    expect(notes()).toEqual(["Ran on Desktop"]);
  });
});
