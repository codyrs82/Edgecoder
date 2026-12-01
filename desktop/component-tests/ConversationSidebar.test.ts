// #161: ConversationSidebar has no nested interactive controls, and its row menu follows the
// menu-button pattern (focus in on open, arrow keys, Escape returns focus to the trigger).
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/svelte";

const store = vi.hoisted(() => ({
  listConversationsBySource: vi.fn(),
  deleteConversation: vi.fn().mockResolvedValue(undefined),
  renameConversation: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/lib/chat-store", () => store);
const cloudApp = vi.hoisted(() => ({
  archiveChat: vi.fn().mockResolvedValue(undefined),
  refreshChatList: vi.fn().mockResolvedValue(undefined),
  chatCloud: { otherAccountIds: vi.fn(async (_ids: string[]) => new Set<string>()) },
}));
vi.mock("../src/lib/chat-cloud-app", () => cloudApp);
vi.mock("../src/lib/api", () => ({
  portalDeleteConversation: vi.fn().mockResolvedValue(undefined),
  portalRenameConversation: vi.fn().mockResolvedValue(undefined),
}));

import ConversationSidebar from "../src/components/ConversationSidebar.svelte";
import type { Conversation } from "../src/lib/types";

const convo = (id: string, title: string): Conversation => ({
  id,
  title,
  messages: [{ id: `${id}-m1`, role: "user", content: title, timestamp: 1 }],
  createdAt: Date.now(),
  updatedAt: Date.now(),
  source: "chat",
});

afterEach(() => cleanup());

async function setup() {
  store.listConversationsBySource.mockResolvedValue([convo("c1", "First chat"), convo("c2", "Second chat")]);
  const onSelectConversation = vi.fn();
  const r = render(ConversationSidebar, {
    props: { open: true, inline: true, onClose: vi.fn(), onSelectConversation, onNewChat: vi.fn(), activeConversationId: "c1" },
  });
  await screen.findByRole("button", { name: /^First chat/ });
  return { ...r, onSelectConversation };
}

const INTERACTIVE = 'button, a[href], input, select, textarea, [role="button"], [role="menuitem"], [role="link"], [tabindex]:not([tabindex="-1"])';

describe("ConversationSidebar (#161)", () => {
  it("has no interactive control nested inside another", async () => {
    const { container } = await setup();
    await fireEvent.click(screen.getByRole("button", { name: "More options for First chat" }));
    await screen.findByRole("menu");
    const nested = Array.from(container.querySelectorAll<HTMLElement>(INTERACTIVE)).filter((el) =>
      el.parentElement?.closest(INTERACTIVE),
    );
    expect(nested.map((el) => el.outerHTML.slice(0, 80))).toEqual([]);
    expect(container.querySelector('[role="button"]')).toBeNull();
  });

  it("opens a conversation from its row button", async () => {
    const { onSelectConversation } = await setup();
    const row = screen.getByRole("button", { name: /^Second chat/ });
    expect(row.tagName).toBe("BUTTON");
    await fireEvent.click(row);
    expect(onSelectConversation).toHaveBeenCalledWith("c2");
    expect(screen.getByRole("button", { name: /^First chat/ }).getAttribute("aria-current")).toBe("true");
  });

  it("moves focus into the menu, supports arrow keys, and Escape returns focus to the trigger", async () => {
    await setup();
    const trigger = screen.getByRole("button", { name: "More options for First chat" });
    trigger.focus();
    await fireEvent.click(trigger);
    const menuEl = await screen.findByRole("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.getAttribute("aria-controls")).toBe(menuEl.id);
    const items = screen.getAllByRole("menuitem");
    expect(items.map((i) => i.textContent?.trim())).toEqual(["Rename", "Archive", "Delete"]);
    await waitFor(() => expect(document.activeElement).toBe(items[0]));

    await fireEvent.keyDown(items[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    await fireEvent.keyDown(items[1], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[2]);
    await fireEvent.keyDown(items[2], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[0]);
    await fireEvent.keyDown(items[0], { key: "ArrowUp" });
    expect(document.activeElement).toBe(items[2]);
    await fireEvent.keyDown(items[2], { key: "Home" });
    expect(document.activeElement).toBe(items[0]);
    await fireEvent.keyDown(items[0], { key: "End" });
    expect(document.activeElement).toBe(items[2]);

    await fireEvent.keyDown(items[2], { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("closes on Tab and on a pointerdown outside", async () => {
    await setup();
    const trigger = screen.getByRole("button", { name: "More options for First chat" });
    await fireEvent.click(trigger);
    const first = (await screen.findAllByRole("menuitem"))[0];
    await fireEvent.keyDown(first, { key: "Tab" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    await fireEvent.click(trigger);
    await screen.findByRole("menu");
    await fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("Rename swaps the row for a labelled input; Escape cancels back to the row button", async () => {
    await setup();
    await fireEvent.click(screen.getByRole("button", { name: "More options for First chat" }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: /Rename/ }));
    const input = await screen.findByRole("textbox", { name: "Rename conversation" });
    await fireEvent.keyDown(input, { key: "Escape" });
    const row = await screen.findByRole("button", { name: /^First chat/ });
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(store.renameConversation).not.toHaveBeenCalled();
  });
});

describe("ConversationSidebar: bot status lines", () => {
  it("a failed bot shows a short neutral status, never the error sentence", async () => {
    const { bots } = await import("../src/lib/bots-store");
    const err = "Not enough cSats: your balance is 0.01 cSats (Harry's budget has 6 left today). This step needs about 0.4 cSats on a Datacenter GPU.";
    const base = { role: "Engineer", instructions: "", projectRoot: "/p", enabled: true, schedule: "", budgetCSatsPerDay: 100, allowedTools: [], autoApproveEdits: true, color: "#0090ff", createdAtMs: 0, updatedAtMs: 0, spentTodayCSats: 0, pending: [], queuedMessages: 0 };
    const lastRun = (error: string) => ({ id: "r", trigger: "heartbeat" as const, startedAtMs: 0, status: "failed" as const, summary: `Failed: ${error}`, cSats: 0, error });
    bots.set([
      { ...base, id: "b1", name: "Harry", status: "out_of_csats", lastRun: lastRun(err) },
      { ...base, id: "b2", name: "Sally", status: "error", lastRun: lastRun("No model on the network fits this request: no agent with a model is online.") },
    ]);
    store.listConversationsBySource.mockResolvedValue([]);
    render(ConversationSidebar, { props: { open: true, inline: true, onClose: vi.fn(), onSelectConversation: vi.fn(), onNewChat: vi.fn(), activeConversationId: null, onSelectBot: vi.fn() } });
    const statuses = [...document.querySelectorAll(".bot-status")].map((e) => e.textContent);
    expect(statuses).toEqual(["Out of cSats", "No machines of its class online"]);
    expect(document.body.textContent).not.toMatch(/Not enough cSats|No model on the network/);
    expect(document.querySelector(".bot-status.err")).toBeNull();
    bots.set([]);
  });
});

// The same account shows the same things on the Mac and on the web (src/portal/pages/layout.ts).
describe("ConversationSidebar: parity with the web's sidebar", () => {
  // Owner (2026-12-01): no settings pages in the sidebar, on the Mac, the web or the iPhone.
  it("has no settings items: only New chat and Search above Bits and the chats", async () => {
    store.listConversationsBySource.mockResolvedValue([]);
    const onOpenSettings = vi.fn();
    render(ConversationSidebar, { props: { open: true, inline: true, onClose: vi.fn(), onSelectConversation: vi.fn(), onNewChat: vi.fn(), activeConversationId: null, onOpenSettings, onSelectBot: vi.fn(), onNewBot: vi.fn() } });
    const nav = screen.getByRole("navigation", { name: "Chat" });
    expect([...nav.querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual(["New chat", "Search"]);
    for (const label of ["Compute", "Connect your tools", "Overview", "Reviews", "Dashboard"]) expect(screen.queryByRole("button", { name: label })).toBeNull();
    expect(screen.getByRole("button", { name: "New bit" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Archived chats" })).toBeTruthy();
  });

  it("pulls the account's chats when it opens, and keeps archived chats under Archived chats", async () => {
    cloudApp.refreshChatList.mockClear();
    store.listConversationsBySource.mockResolvedValue([convo("c1", "Mac chat"), { ...convo("w1", "On this BTIG proposal"), origin: "web" as const }, { ...convo("a1", "Old plan"), archived: true }]);
    render(ConversationSidebar, { props: { open: true, inline: true, onClose: vi.fn(), onSelectConversation: vi.fn(), onNewChat: vi.fn(), activeConversationId: null } });
    await screen.findByRole("button", { name: /^Mac chat/ });
    await waitFor(() => expect(cloudApp.refreshChatList).toHaveBeenCalled());
    // Chats are account items: no row says where it ran or came from.
    expect(screen.getByRole("button", { name: /^On this BTIG proposal/ }).textContent?.trim()).toBe("On this BTIG proposal");
    expect(screen.queryByRole("button", { name: /^Old plan/ })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Archived chats" }));
    expect(await screen.findByRole("button", { name: /^Old plan/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Mac chat/ })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: /Back to chats/ }));
    expect(await screen.findByRole("button", { name: /^Mac chat/ })).toBeTruthy();
  });

  it("Archive moves the chat to Archived chats, on the account too", async () => {
    cloudApp.archiveChat.mockClear();
    store.listConversationsBySource.mockResolvedValue([convo("c1", "First chat"), convo("c2", "Second chat")]);
    render(ConversationSidebar, { props: { open: true, inline: true, onClose: vi.fn(), onSelectConversation: vi.fn(), onNewChat: vi.fn(), activeConversationId: null } });
    await fireEvent.click(await screen.findByRole("button", { name: "More options for Second chat" }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: /Archive/ }));
    await waitFor(() => expect(cloudApp.archiveChat).toHaveBeenCalledWith("c2", true));
    expect(screen.queryByRole("button", { name: /^Second chat/ })).toBeNull();
  });

  it("shows every bit in one row style, newest first, with no machine names or Cloud pill; another desktop's bit opens in the app", async () => {
    const { bots, cloudBots, remoteBits } = await import("../src/lib/bots-store");
    const now = Date.now();
    bots.set([{ id: "b1", name: "Cyber SIMP", role: "Coder", status: "paused", enabled: true, color: "#0090ff", pending: [], queuedMessages: 0, lastRun: { id: "r", trigger: "heartbeat", startedAtMs: now - 5000, endedAtMs: now - 4000, status: "cancelled", summary: "Stopped after 40 steps", cSats: 0 } } as never]);
    cloudBots.set([{ id: "c1", runtime: "cloud", name: "Rick James", role: "", color: "#e5484d", status: "idle", enabled: true, lastRun: { status: "done", summary: "", startedAtMs: now - 86_400_000 * 3 } }]);
    remoteBits.set([{ id: "h1", name: "Harry", role: "Lead Developer", status: "paused", enabled: false, statusLine: "Paused · Stopped after 40 steps", atMs: now - 2000, agentId: "mac-2", connected: true }]);
    store.listConversationsBySource.mockResolvedValue([]);
    const onSelectRemoteBit = vi.fn();
    render(ConversationSidebar, { props: { open: true, inline: true, onClose: vi.fn(), onSelectConversation: vi.fn(), onNewChat: vi.fn(), activeConversationId: null, onSelectBot: vi.fn(), onSelectCloudBot: vi.fn(), onSelectRemoteBit, onNewBot: vi.fn() } });
    const names = [...document.querySelectorAll(".bot-name")].map((e) => e.firstChild?.textContent);
    expect(names).toEqual(["Harry", "Cyber SIMP", "Rick James"]);
    const lines = [...document.querySelectorAll(".bot-status")].map((e) => e.textContent?.trim());
    expect(lines).toEqual(["Paused · Stopped after 40 steps", "Paused · Stopped after 40 steps", "Idle"]);
    expect(document.querySelectorAll(".cloud-chip")).toHaveLength(0);
    expect(document.querySelector(".bots-section")?.textContent).not.toMatch(/\bOn \w|Cloud|Mac Studio/);
    expect(document.querySelectorAll(".inbox-row .time")).toHaveLength(3);
    expect(screen.getByRole("button", { name: "New bit" })).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: /^Harry/ }));
    expect(onSelectRemoteBit).toHaveBeenCalledWith("h1");
    bots.set([]);
    cloudBots.set([]);
    remoteBits.set([]);
  });
});

// Chats are account items (owner, 2026-12-01): the list is the signed-in account's, marked by nothing.
describe("ConversationSidebar: the account's chats", () => {
  it("marks no chat by where it ran (no computer, server or cloud icon)", async () => {
    store.listConversationsBySource.mockResolvedValue([{ ...convo("c1", "Local run"), selectedModel: "local/qwen" }, { ...convo("c2", "Network run"), selectedModel: "network/qwen" }]);
    const { container } = render(ConversationSidebar, { props: { open: true, inline: true, onClose: vi.fn(), onSelectConversation: vi.fn(), onNewChat: vi.fn(), activeConversationId: null } });
    await screen.findByRole("button", { name: /^Local run/ });
    expect(container.querySelector(".ran-on")).toBeNull();
    expect(container.querySelectorAll(".convo-select svg")).toHaveLength(0);
    expect(container.textContent).not.toMatch(/Ran on|this computer|From your account/);
  });

  it("leaves out a chat with no messages, except the open one", async () => {
    const empty = (id: string, title: string): Conversation => ({ ...convo(id, title), messages: [] });
    store.listConversationsBySource.mockResolvedValue([convo("c1", "Real chat"), empty("e1", "New chat"), empty("e2", "Open new chat")]);
    render(ConversationSidebar, { props: { open: true, inline: true, onClose: vi.fn(), onSelectConversation: vi.fn(), onNewChat: vi.fn(), activeConversationId: "e2" } });
    await screen.findByRole("button", { name: /^Real chat/ });
    expect([...document.querySelectorAll(".convo-title")].map((e) => e.textContent)).toEqual(["Real chat", "Open new chat"]);
  });

  it("leaves out a chat another account claimed", async () => {
    cloudApp.chatCloud.otherAccountIds.mockImplementation(async (ids: string[]) => new Set(ids.filter((id) => id === "b1")));
    store.listConversationsBySource.mockResolvedValue([convo("c1", "Mine"), convo("b1", "Other account's")]);
    render(ConversationSidebar, { props: { open: true, inline: true, onClose: vi.fn(), onSelectConversation: vi.fn(), onNewChat: vi.fn(), activeConversationId: null } });
    await screen.findByRole("button", { name: /^Mine/ });
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Other account's/ })).toBeNull());
    expect(cloudApp.chatCloud.otherAccountIds).toHaveBeenCalledWith(expect.arrayContaining(["c1", "b1"]));
    cloudApp.chatCloud.otherAccountIds.mockImplementation(async () => new Set<string>());
  });
});
