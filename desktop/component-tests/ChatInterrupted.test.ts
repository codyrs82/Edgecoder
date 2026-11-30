// The Chat view saves while a reply streams (turn-autosave.ts), and a chat cut off mid-reply (the
// app restarted for an update, or crashed) reopens with "Interrupted" and Continue.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/svelte";
import { writable } from "svelte/store";
import type { Conversation } from "../src/lib/types";

const db = vi.hoisted(() => ({ convs: new Map<string, Conversation>(), saved: [] as Conversation[] }));
vi.mock("../src/lib/chat-store", async (original) => ({
  ...(await original<typeof import("../src/lib/chat-store")>()),
  listConversationsBySource: vi.fn(async () => [...db.convs.values()]),
  loadConversation: vi.fn(async (id: string) => structuredClone(db.convs.get(id))),
  saveConversation: vi.fn(async (c: Conversation) => { db.saved.push(JSON.parse(JSON.stringify(c))); }),
}));
const api = vi.hoisted(() => ({ streamChat: vi.fn() }));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<typeof import("../src/lib/api")>()),
  backendReady: Promise.resolve(),
  isRemoteMode: () => false,
  agentGitHubToken: vi.fn(async () => null),
  getModelPullProgress: vi.fn(async () => null),
  streamChat: api.streamChat,
}));
vi.mock("../src/lib/service-status", async (original) => ({
  ...(await original<typeof import("../src/lib/service-status")>()),
  serviceStatus: writable({ phase: "ready" }),
  onServiceReady: () => () => {},
  whenServiceReady: async () => {},
}));

import ChatView from "../src/pages/ChatView.svelte";

Element.prototype.scrollTo ??= function () {};

beforeEach(() => {
  localStorage.clear();
  db.convs.clear();
  db.saved = [];
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ChatView and an interrupted reply", () => {
  it("saves the reply so far mid-turn, marked in progress", async () => {
    let finish!: () => void;
    api.streamChat.mockImplementation(async (_m: unknown, onChunk: (c: string) => void) => {
      onChunk("Half of the answer");
      await new Promise<void>((r) => (finish = r));
      onChunk(" and the rest.");
    });
    const view = render(ChatView, {});
    await screen.findByText("What would you like to build?");
    void (view.component as unknown as { sendMessage: (t: string) => Promise<void> }).sendMessage("Explain closures");
    await vi.waitFor(() => expect(db.saved.some((c) => c.messages[0]?.content === "Explain closures")).toBe(true));
    // Within the 2 s interval the reply so far is on disk too.
    await vi.waitFor(() => expect(db.saved.at(-1)?.messages.at(-1)).toMatchObject({ role: "assistant", content: "Half of the answer", inProgress: true }), { timeout: 4000 });
    finish();
    await vi.waitFor(() => expect(db.saved.at(-1)?.messages.at(-1)).toMatchObject({ content: "Half of the answer and the rest." }));
    expect(db.saved.at(-1)!.messages.at(-1)!.inProgress).toBeUndefined();
    expect(db.saved.at(-1)!.messages).toHaveLength(2);
  });

  it("reopens a chat cut off mid-reply with Interrupted; Continue asks the model to carry on", async () => {
    db.convs.set("c1", {
      id: "c1", title: "Closures", createdAt: 0, updatedAt: 0, source: "chat",
      messages: [
        { id: "u1", role: "user", content: "Explain closures", timestamp: 0 },
        { id: "a1", role: "assistant", content: "A closure is a function that", timestamp: 1, inProgress: true },
      ],
    });
    localStorage.setItem("edgecoder-last-chat-id", "c1");
    api.streamChat.mockImplementation(async (_m: unknown, onChunk: (c: string) => void) => onChunk("keeps its scope."));
    render(ChatView, {});
    expect(await screen.findByText("A closure is a function that")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await vi.waitFor(() => expect(api.streamChat).toHaveBeenCalledTimes(1));
    const sent = api.streamChat.mock.calls[0][0] as Array<{ role: string; content: string }>;
    expect(sent.at(-2)).toMatchObject({ role: "assistant", content: "A closure is a function that" });
    expect(sent.at(-1)!.content).toMatch(/^Continue where you left off/);
    await vi.waitFor(() => expect(db.saved.at(-1)?.messages.at(-1)).toMatchObject({ content: "keeps its scope." }));
    expect(screen.queryByText("Interrupted")).toBeNull();
  });
});
