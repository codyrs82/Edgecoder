// ChatCloud against an in-memory portal and IndexedDB: write-through, retries while offline,
// pulls on launch, account boundaries and deletes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatCloud, PUSH_DEBOUNCE_MS, type ChatCloudDeps, type PulledPage } from "../src/lib/chat-cloud";
import type { SyncMessage, SyncRecord } from "../src/lib/chat-sync";
import type { ChatMessage, Conversation } from "../src/lib/types";

type ServerChat = { userId: string; title: string; source: "chat" | "editor" | null; createdAtMs: number; updatedAtMs: number; meta: Record<string, unknown> | null; messages: Map<string, SyncMessage>; archivedAtMs?: number };

function fakePortal() {
  const chats = new Map<string, ServerChat>();
  let clock = 1_000;
  const state = { offline: false, user: "u1" };
  const fail = (status: number) => Object.assign(new Error(String(status)), { status });
  const api: ChatCloudDeps["api"] = {
    push: vi.fn(async (id, body) => {
      if (state.offline) throw fail(0);
      let c = chats.get(id);
      if (c && c.userId !== state.user) throw fail(404);
      if (!c) {
        c = { userId: state.user, title: body.title ?? "New chat", source: body.source, createdAtMs: body.createdAtMs ?? 0, updatedAtMs: 0, meta: body.meta ?? null, messages: new Map() };
        chats.set(id, c);
      }
      const applied: string[] = [];
      const skipped: string[] = [];
      for (const m of body.messages) {
        const old = c.messages.get(m.messageId);
        if (old && old.updatedAtMs >= m.updatedAtMs) skipped.push(m.messageId);
        else { c.messages.set(m.messageId, structuredClone(m)); applied.push(m.messageId); }
      }
      if (body.title !== undefined) c.title = body.title;
      if (body.meta !== undefined) c.meta = body.meta;
      c.updatedAtMs = ++clock;
      return { applied, skipped, updatedAtMs: c.updatedAtMs };
    }),
    index: vi.fn(async () => {
      if (state.offline) throw fail(0);
      return { complete: true, conversations: [...chats].filter(([, c]) => c.userId === state.user).map(([id, c]) => ({ conversationId: id, title: c.title, source: c.source, createdAtMs: c.createdAtMs, updatedAtMs: c.updatedAtMs, ...(c.archivedAtMs ? { archivedAtMs: c.archivedAtMs } : {}) })) };
    }),
    pull: vi.fn(async (id): Promise<PulledPage> => {
      if (state.offline) throw fail(0);
      const c = chats.get(id);
      if (!c || c.userId !== state.user) throw fail(404);
      const messages = [...c.messages.values()].sort((a, b) => a.createdAtMs - b.createdAtMs).map((m) => structuredClone(m));
      return { conversation: { conversationId: id, title: c.title, source: c.source, createdAtMs: c.createdAtMs, updatedAtMs: c.updatedAtMs, meta: c.meta }, messages, next: null };
    }),
    remove: vi.fn(async (id) => {
      if (state.offline) throw fail(0);
      const c = chats.get(id);
      if (!c || c.userId !== state.user) throw fail(404);
      chats.delete(id);
    }),
  };
  /** Another device (the web app, another Mac) writes to the portal. */
  const elsewhere = (id: string, m: SyncMessage) => {
    const c = chats.get(id)!;
    c.messages.set(m.messageId, m);
    c.updatedAtMs = ++clock;
  };
  return { api, chats, state, elsewhere };
}

function fakeLocal() {
  const convs = new Map<string, Conversation>();
  const records = new Map<string, SyncRecord>();
  const local: ChatCloudDeps["local"] = {
    load: async (id) => structuredClone(convs.get(id)),
    list: async () => [...convs.values()].map((c) => structuredClone(c)),
    write: async (c) => void convs.set(c.id, structuredClone(c)),
    remove: async (id) => void convs.delete(id),
    getRecord: async (id) => structuredClone(records.get(id)),
    putRecord: async (r) => void records.set(r.id, structuredClone(r)),
    removeRecord: async (id) => void records.delete(id),
  };
  return { local, convs, records };
}

const msg = (id: string, content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({ id, role: "user", content, timestamp: 100, ...extra });
const chat = (id: string, messages: ChatMessage[], extra: Partial<Conversation> = {}): Conversation => ({ id, title: "A chat", messages, createdAt: 50, updatedAt: 60, source: "chat", ...extra });

let portal: ReturnType<typeof fakePortal>;
let db: ReturnType<typeof fakeLocal>;
let queue: { push: string[]; remove: string[] };
let cloud: ChatCloud;
let pulled: Conversation[];

/** Save here, as chat-store.saveConversation does (it tells the sync). */
async function save(c: Conversation) {
  db.convs.set(c.id, structuredClone(c));
  await cloud.noteSaved(structuredClone(c));
}

beforeEach(() => {
  vi.useFakeTimers();
  portal = fakePortal();
  db = fakeLocal();
  queue = { push: [], remove: [] };
  pulled = [];
  cloud = new ChatCloud({ api: portal.api, local: db.local, queue: { load: () => structuredClone(queue), save: (q) => (queue = structuredClone(q)) }, onPulled: (c) => pulled.push(c) });
});
afterEach(() => vi.useRealTimers());

describe("write-through", () => {
  it("nothing syncs while signed out", async () => {
    await save(chat("c1", [msg("m1", "hello")]));
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS * 3);
    expect(portal.api.push).not.toHaveBeenCalled();
    expect(db.records.size).toBe(0);
  });

  it("creates on the first message, then sends only what changed, debounced ~2 s", async () => {
    await cloud.start("u1");
    const c = chat("c1", [msg("m1", "hello")]);
    await save(c);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS - 1);
    expect(portal.api.push).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(portal.chats.get("c1")).toMatchObject({ userId: "u1", title: "A chat", source: "chat" });
    // The reply streams: saved every 2 s here, pushed once per pause, only the new message.
    c.messages.push(msg("a1", "Wor", { role: "assistant", inProgress: true }));
    await save(c);
    c.messages[1].content = "Working on it";
    await save(c);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(portal.api.push).toHaveBeenCalledTimes(2);
    const second = vi.mocked(portal.api.push).mock.calls[1][1];
    expect(second.messages.map((m) => [m.messageId, m.content, m.inProgress])).toEqual([["a1", "Working on it", true]]);
    expect(second.title).toBeUndefined();
    expect(queue.push).toEqual([]);
  });

  it("offline: queued (kept across a restart) and retried until it lands", async () => {
    await cloud.start("u1");
    portal.state.offline = true;
    await save(chat("c1", [msg("m1", "typed on a plane")]));
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(queue.push).toEqual(["c1"]);
    // The app restarts: a new engine finds the queue and pushes on start.
    portal.state.offline = false;
    const next = new ChatCloud({ api: portal.api, local: db.local, queue: { load: () => structuredClone(queue), save: (q) => (queue = structuredClone(q)) } });
    await next.start("u1");
    expect(portal.chats.get("c1")?.messages.get("m1")?.content).toBe("typed on a plane");
    expect(queue.push).toEqual([]);
  });

  it("retries by itself with backoff", async () => {
    await cloud.start("u1");
    portal.state.offline = true;
    await save(chat("c1", [msg("m1", "hi")]));
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    portal.state.offline = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(portal.chats.has("c1")).toBe(true);
  });

  it("a chat claimed by one account never goes to another", async () => {
    await cloud.start("alice");
    portal.state.user = "alice";
    await save(chat("c1", [msg("m1", "alice's")]));
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(portal.chats.get("c1")?.userId).toBe("alice");
    cloud.stop();
    portal.state.user = "bob";
    await cloud.start("bob");
    const c = db.convs.get("c1")!;
    c.messages.push(msg("m2", "typed while bob is signed in"));
    await save(c);
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS * 2);
    expect(portal.chats.get("c1")?.messages.has("m2")).toBe(false);
    expect(vi.mocked(portal.api.push).mock.calls.every(([, b]) => b.messages.every((m) => m.messageId !== "m2"))).toBe(true);
  });

  it("chats the portal runs itself (remote mode) aren't pushed again", async () => {
    await cloud.start("u1");
    await save(chat("c1", [msg("m1", "hi")], { portalConversationId: "p1" }));
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(portal.api.push).not.toHaveBeenCalled();
  });
});

describe("pull (launch and open)", () => {
  it("a new Mac restores the account's chats, Code chats with their project", async () => {
    portal.chats.set("c7", { userId: "u1", title: "Refactor", source: "editor", createdAtMs: 1, updatedAtMs: 5, meta: { projectRoot: "/p/api" }, messages: new Map([["m1", { messageId: "m1", role: "user", content: "split it", createdAtMs: 1, updatedAtMs: 1 }]]) });
    portal.chats.set("w1", { userId: "u1", title: "Web only", source: null, createdAtMs: 1, updatedAtMs: 5, meta: null, messages: new Map([["x1", { messageId: "x1", role: "user", content: "On this BTIG proposal", createdAtMs: 1, updatedAtMs: 1 }]]) });
    await cloud.start("u1");
    expect(db.convs.get("c7")).toMatchObject({ title: "Refactor", source: "editor", projectRoot: "/p/api", messages: [{ id: "m1", content: "split it" }] });
    // A chat made on the web (no source) is listed in Chat here, marked as from the account.
    expect(db.convs.get("w1")).toMatchObject({ title: "Web only", source: "chat", origin: "web", messages: [{ id: "x1" }] });
    expect(pulled.map((c) => c.id)).toEqual(["c7", "w1"]);
    // Pulled copies aren't pushed back.
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS * 2);
    expect(portal.api.push).not.toHaveBeenCalled();
  });

  it("a web chat continued here goes back to the same chat on the account (no copy)", async () => {
    portal.chats.set("w1", { userId: "u1", title: "Web chat", source: null, createdAtMs: 1, updatedAtMs: 5, meta: null, messages: new Map([["x1", { messageId: "x1", role: "user", content: "hi", createdAtMs: 1, updatedAtMs: 1 }]]) });
    await cloud.start("u1");
    const c = db.convs.get("w1")!;
    await save({ ...c, messages: [...c.messages, msg("m2", "answered on the Mac", { role: "assistant", timestamp: 2 })] });
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    expect(portal.chats.size).toBe(1);
    expect([...portal.chats.get("w1")!.messages.keys()]).toEqual(["x1", "m2"]);
  });

  it("a chat this app runs through the portal isn't pulled a second time", async () => {
    portal.chats.set("p1", { userId: "u1", title: "Remote", source: null, createdAtMs: 1, updatedAtMs: 5, meta: null, messages: new Map([["x1", { messageId: "x1", role: "user", content: "hi", createdAtMs: 1, updatedAtMs: 1 }]]) });
    db.convs.set("local-1", chat("local-1", [msg("m1", "hi")], { portalConversationId: "p1" }));
    await cloud.start("u1");
    expect(db.convs.has("p1")).toBe(false);
    expect([...db.convs.keys()]).toEqual(["local-1"]);
  });

  it("archived on the web shows archived here, and restored comes back", async () => {
    portal.chats.set("w1", { userId: "u1", title: "Old plan", source: null, createdAtMs: 1, updatedAtMs: 5, meta: null, messages: new Map([["x1", { messageId: "x1", role: "user", content: "hi", createdAtMs: 1, updatedAtMs: 1 }]]), archivedAtMs: 9 });
    await cloud.start("u1");
    expect(db.convs.get("w1")?.archived).toBe(true);
    delete portal.chats.get("w1")!.archivedAtMs;
    await cloud.pullAll();
    expect(db.convs.get("w1")?.archived).toBeUndefined();
    // Archiving isn't a message change: nothing is pushed.
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS * 2);
    expect(portal.api.push).not.toHaveBeenCalled();
  });

  it("on open, a message added elsewhere comes in; an unchanged chat isn't fetched again", async () => {
    await cloud.start("u1");
    await save(chat("c1", [msg("m1", "hi", { timestamp: 1 })]));
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    portal.elsewhere("c1", { messageId: "w2", role: "assistant", content: "answered on the web", createdAtMs: 2, updatedAtMs: 2 });
    const merged = await cloud.pullOne("c1");
    expect(merged?.messages.map((m) => m.id)).toEqual(["m1", "w2"]);
    expect(db.convs.get("c1")!.messages.map((m) => m.id)).toEqual(["m1", "w2"]);
    vi.mocked(portal.api.pull).mockClear();
    await cloud.pullAll();
    expect(portal.api.pull).not.toHaveBeenCalled();
  });

  it("an interrupted reply finished on another device replaces the in-progress copy here", async () => {
    await cloud.start("u1");
    await save(chat("c1", [msg("a1", "half", { role: "assistant", inProgress: true })]));
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    portal.elsewhere("c1", { messageId: "a1", role: "assistant", content: "whole", createdAtMs: 100, updatedAtMs: 999_999 });
    await cloud.pullAll();
    expect(db.convs.get("c1")!.messages[0]).toMatchObject({ content: "whole" });
    expect(db.convs.get("c1")!.messages[0].inProgress).toBeUndefined();
  });
});

describe("deletes", () => {
  it("deleting here deletes on the account (queued while offline)", async () => {
    await cloud.start("u1");
    await save(chat("c1", [msg("m1", "hi")]));
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    portal.state.offline = true;
    db.convs.delete("c1");
    await cloud.noteDeleted("c1");
    expect(queue.remove).toEqual(["c1"]);
    portal.state.offline = false;
    await cloud.flush();
    expect(portal.chats.has("c1")).toBe(false);
    expect(queue.remove).toEqual([]);
  });

  it("a chat deleted on another device goes here too (on the next pull)", async () => {
    await cloud.start("u1");
    await save(chat("c1", [msg("m1", "hi")]));
    await save(chat("c2", [msg("m2", "keep")]));
    await vi.advanceTimersByTimeAsync(PUSH_DEBOUNCE_MS);
    portal.chats.delete("c1");
    await cloud.pullAll();
    expect(db.convs.has("c1")).toBe(false);
    expect(db.convs.has("c2")).toBe(true);
  });

  it("a local chat never pushed (another account's, or signed out) is never deleted by a pull", async () => {
    db.convs.set("old", chat("old", [msg("m1", "from before sign-in")]));
    await cloud.start("u1");
    await cloud.pullAll();
    expect(db.convs.has("old")).toBe(true);
  });
});

describe("local chats are account items", () => {
  it("a local chat never claimed (made before sign-in, not saved since) is pushed on start", async () => {
    db.convs.set("old", chat("old", [msg("m1", "from before sign-in")]));
    db.convs.set("empty", chat("empty", []));
    await cloud.start("u1");
    expect(portal.chats.get("old")).toMatchObject({ userId: "u1", title: "A chat" });
    expect(portal.chats.get("old")?.messages.has("m1")).toBe(true);
    expect(db.records.get("old")).toMatchObject({ userId: "u1" });
    expect(Object.keys(db.records.get("old")!.pushed)).toEqual(["m1"]);
    // No messages: nothing to put on the account.
    expect(portal.chats.has("empty")).toBe(false);
    // Still here after the pull that follows.
    expect(db.convs.has("old")).toBe(true);
  });

  it("this account's claimed-but-never-pushed chat goes up on start; another account's never does", async () => {
    db.convs.set("mine", chat("mine", [msg("m1", "claimed, push failed")]));
    db.records.set("mine", { id: "mine", userId: "u1", pushed: {} });
    db.convs.set("theirs", chat("theirs", [msg("m2", "bob's")]));
    db.records.set("theirs", { id: "theirs", userId: "bob", pushed: {} });
    await cloud.start("u1");
    expect(portal.chats.get("mine")?.messages.has("m1")).toBe(true);
    expect(portal.chats.has("theirs")).toBe(false);
    expect(db.records.get("theirs")?.userId).toBe("bob");
  });

  it("otherAccountIds names the local chats another account claimed (none while signed out)", async () => {
    db.records.set("a", { id: "a", userId: "u1", pushed: {} });
    db.records.set("b", { id: "b", userId: "bob", pushed: { m: "x" } });
    expect([...(await cloud.otherAccountIds(["a", "b", "c"]))]).toEqual([]);
    await cloud.start("u1");
    expect([...(await cloud.otherAccountIds(["a", "b", "c"]))]).toEqual(["b"]);
  });
});
