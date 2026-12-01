import { describe, expect, it } from "vitest";
import { appLists, compareLists, portalLists, syncCheckLines } from "../src/lib/sync-check";

/* Settings › Account › Sync check: the account's lists (the web's) against this app's own list logic. */
const DEV = "d_thismac0001";
const account = {
  bots: [{ id: "cloud1", name: "Rick", runtime: "cloud" }],
  desktopBits: [
    { id: "harry", name: "Harry", status: "idle", deviceId: "d_other00001" },
    { id: "cyber", name: "Cyber SIMP", status: "idle", deviceId: DEV },
  ],
};
const index = { conversations: [{ conversationId: "c1", title: "Plan", source: "chat" }, { conversationId: "e1", title: "Code chat", source: "editor" }] };
const code = {
  machines: [
    { agentId: `app-${DEV}`, online: true, projects: [], sessions: [{ sessionId: "s-mine", title: "Mine" }] },
    { agentId: "app-d_other00001", online: true, projects: [], sessions: [{ sessionId: "s-other", title: "Docs pass" }] },
  ],
};

function here(over: Partial<Parameters<typeof appLists>[0]> = {}) {
  return appLists({
    localBits: [{ id: "cyber", name: "Cyber SIMP" }],
    account,
    deviceId: DEV,
    chats: [
      { id: "c1", title: "Plan", messages: [{}], source: "chat" },
      { id: "c-empty", title: "New chat", messages: [], source: "chat" },
      { id: "c-b", title: "B's chat", messages: [{}], source: "chat" },
    ],
    otherAccountChats: new Set(["c-b"]),
    localSessions: [{ id: "s-mine", title: "Mine" }],
    allLocalSessionIds: new Set(["s-mine"]),
    code,
    thisAgentId: null,
    ...over,
  });
}

describe("sync check", () => {
  it("is in sync when this app lists what the account lists (empty and other-account chats, Code view chats left out)", () => {
    const r = compareLists(portalLists(account, index, code), here());
    expect(r.inSync).toBe(true);
    expect(syncCheckLines(r)).toEqual(["In sync: 3 bits, 1 chat, 2 sessions"]);
  });

  it("names what is missing each way", () => {
    const r = compareLists(portalLists(account, index, code), here({ localSessions: [{ id: "s-mine", title: "Mine" }, { id: "s-local", title: "Unsynced" }], allLocalSessionIds: new Set(["s-mine", "s-local", "s-other"]) }));
    expect(r.inSync).toBe(false);
    expect(syncCheckLines(r)).toEqual(["1 session on your account isn't shown here: Docs pass", "1 session here isn't on your account: Unsynced"]);
  });

  it("ignores duplicates and shortens long lists", () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ conversationId: `x${i}`, title: `Chat ${i}`, source: null }));
    const p = portalLists({ bots: [{ id: "a", name: "A" }, { id: "a", name: "A" }] }, { conversations: many }, null);
    expect(p.bits).toHaveLength(1);
    const r = compareLists(p, { bits: [{ id: "a", name: "A" }], chats: [], sessions: [] });
    expect(syncCheckLines(r)).toEqual(["7 chats on your account aren't shown here: Chat 0, Chat 1, Chat 2, Chat 3, Chat 4, and 2 more"]);
  });
});
