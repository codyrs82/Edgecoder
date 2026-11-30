import { describe, expect, it } from "vitest";
import { changesToPush, chatMeta, conversationFromServer, handoffFromMeta } from "../src/lib/chat-sync";
import type { ChatMessage, Conversation } from "../src/lib/types";
import { handoffNote, handoffOf, otherChatsFor, recordHandoff } from "../src/lib/workstream";

const msg = (id: string, role: ChatMessage["role"], content: string): ChatMessage => ({ id, role, content, timestamp: 10 });
const chat = (id: string, extra: Partial<Conversation> = {}): Conversation => ({
  id,
  title: `Chat ${id}`,
  messages: [msg(`${id}-u`, "user", "hi"), msg(`${id}-a`, "assistant", `Did things in ${id}.\n\nNext: open the PR for ${id}.`)],
  createdAt: 1,
  updatedAt: 1,
  source: "editor",
  projectRoot: "/p",
  ...extra,
});

describe("handoff note", () => {
  it("is the reply's last paragraph, one line, at most 200 characters", () => {
    expect(handoffNote("Changed it.\n\n**Next:** run `npm test` in desktop.")).toBe("Next: run npm test in desktop.");
    // A very short closing line takes the paragraph before it along.
    expect(handoffNote("Changed it.\n\nDone.")).toBe("Changed it. Done.");
    expect(handoffNote("a ".repeat(300)).length).toBeLessThanOrEqual(200);
    expect(handoffNote("Was waiting on CI\n\n_(stopped)_")).toBe("(stopped) Was waiting on CI");
  });

  it("is kept on the chat at the end of a turn; an empty reply keeps the last one", () => {
    const c = chat("a");
    recordHandoff(c, "All green.\n\nNext: tag the desktop release.", 500);
    expect(c.handoff).toEqual({ note: "Next: tag the desktop release.", at: 500 });
    recordHandoff(c, "   ", 600);
    expect(c.handoff).toEqual({ note: "Next: tag the desktop release.", at: 500 });
    // Older chats without one: made from the last reply.
    expect(handoffOf(chat("b"))).toBe("Next: open the PR for b.");
  });

  it("syncs in the chat's meta and comes back from the account", () => {
    const c = chat("a", { handoff: { note: "Next: tag it", at: 7 } });
    expect(chatMeta(c)).toEqual({ projectRoot: "/p", handoff: { note: "Next: tag it", at: 7 } });
    expect(changesToPush(c, { id: "a", userId: "u", pushed: {}, meta: JSON.stringify({ projectRoot: "/p" }) }, 0).meta).toEqual({ projectRoot: "/p", handoff: { note: "Next: tag it", at: 7 } });
    const back = conversationFromServer({ conversationId: "a", title: "T", source: "editor", createdAtMs: 1, updatedAtMs: 2, meta: { projectRoot: "/p", handoff: { note: "Next: tag it", at: 7 } } }, []);
    expect(back.handoff).toEqual({ note: "Next: tag it", at: 7 });
    expect(handoffFromMeta({ handoff: { note: 5, at: 1 } })).toBeUndefined();
    expect(handoffFromMeta(null)).toBeUndefined();
  });
});

describe("other chats for the briefing", () => {
  it("lists the project's other Code chats, newest first, with where each left off", () => {
    const all = [
      chat("a", { updatedAt: 10 }),
      chat("b", { updatedAt: 30, handoff: { note: "Kept note", at: 30 } }),
      chat("self", { updatedAt: 50 }),
      chat("other-project", { updatedAt: 40, projectRoot: "/q" }),
      chat("plain-chat", { updatedAt: 40, source: "chat" }),
      chat("empty", { updatedAt: 40, messages: [] }),
    ];
    expect(otherChatsFor(all, "/p", "self")).toEqual([
      { id: "b", title: "Chat b", at: 30, note: "Kept note" },
      { id: "a", title: "Chat a", at: 10, note: "Next: open the PR for a." },
    ]);
    expect(otherChatsFor(all, "/p", "self", 1)).toHaveLength(1);
  });
});
