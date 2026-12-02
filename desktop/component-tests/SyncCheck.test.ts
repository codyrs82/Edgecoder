import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/svelte";

const api = vi.hoisted(() => ({
  fetchAccountBits: vi.fn(),
  portalSyncIndex: vi.fn(),
  listCodeMachines: vi.fn(),
  listBots: vi.fn(),
  listPublishedSessions: vi.fn(),
  listLocalSessionIds: vi.fn(),
}));
vi.mock("../src/lib/api", () => api);
const store = vi.hoisted(() => ({ listConversations: vi.fn() }));
vi.mock("../src/lib/chat-store", () => store);
vi.mock("../src/lib/chat-cloud-app", () => ({ chatCloud: { otherAccountIds: async () => new Set<string>() } }));
vi.mock("../src/lib/network-enrollment", () => ({ thisMacAgentId: async () => null }));
vi.mock("../src/lib/account-bits", async (orig) => ({ ...(await orig<object>()), desktopDeviceId: () => "d_thismac0001" }));

import SyncCheck from "../src/components/SyncCheck.svelte";

/* Settings › Account › Sync check: read-only, "In sync" or the exact differences. */
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function lists(portalSessions: Array<{ sessionId: string; title: string }>) {
  api.fetchAccountBits.mockResolvedValue({ bots: [], desktopBits: [{ id: "cyber", name: "Cyber SIMP", status: "idle", deviceId: "d_thismac0001" }] });
  api.portalSyncIndex.mockResolvedValue({ conversations: [{ conversationId: "c1", title: "Plan", source: "chat" }], complete: true });
  api.listCodeMachines.mockResolvedValue({ machines: [{ agentId: "app-d_other", online: true, projects: [], sessions: portalSessions }] });
  api.listBots.mockResolvedValue([{ id: "cyber", name: "Cyber SIMP" }]);
  api.listPublishedSessions.mockResolvedValue([]);
  api.listLocalSessionIds.mockResolvedValue(new Set());
  store.listConversations.mockResolvedValue([{ id: "c1", title: "Plan", messages: [{}], source: "chat" }]);
}

describe("SyncCheck", () => {
  it("says In sync when the lists match", async () => {
    lists([{ sessionId: "s1", title: "Docs pass" }]);
    render(SyncCheck);
    await fireEvent.click(screen.getByRole("button", { name: "Check sync" }));
    expect(await screen.findByText("In sync: 1 bit, 1 chat, 1 session")).toBeTruthy();
  });

  it("names the differences, and says so when the account can't be reached", async () => {
    lists([{ sessionId: "s1", title: "Docs pass" }]);
    store.listConversations.mockResolvedValue([]);
    render(SyncCheck);
    await fireEvent.click(screen.getByRole("button", { name: "Check sync" }));
    expect(await screen.findByText("1 chat on your account isn't shown here: Plan")).toBeTruthy();
    api.portalSyncIndex.mockRejectedValue(new Error("offline"));
    await fireEvent.click(screen.getByRole("button", { name: "Check sync" }));
    expect(await screen.findByText("Couldn't reach your account. Try again.")).toBeTruthy();
  });
});
