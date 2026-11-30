import { describe, expect, it } from "vitest";
import {
  BATCH_MAX_MESSAGES, MESSAGE_MAX_CHARS, TOOL_EVENT_MAX_CHARS, batches, boundToolEvent, changesToPush, conversationFromServer, fingerprint,
  fromSyncMessage, mergeFromServer, retryDelayMs, syncable, toSyncMessage, type SyncRecord,
} from "../src/lib/chat-sync";
import type { ChatMessage, Conversation } from "../src/lib/types";

const msg = (id: string, content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({ id, role: "assistant", content, timestamp: 10, ...extra });
const chat = (messages: ChatMessage[], extra: Partial<Conversation> = {}): Conversation => ({ id: "c1", title: "Fix build", messages, createdAt: 1, updatedAt: 1, source: "editor", ...extra });
const rec = (pushed: Record<string, string> = {}, extra: Partial<SyncRecord> = {}): SyncRecord => ({ id: "c1", userId: "u1", pushed, ...extra });
const fpOf = (m: ChatMessage) => fingerprint(toSyncMessage(m, 0));

describe("bounded payloads", () => {
  it("a tool event with huge output is cut to 16 KB; type, id, tool and status stay", () => {
    const e = { type: "shell_output" as const, id: "x1", tool: "run_command", approval_status: "approved" as const, stdout: "o".repeat(200_000), stderr: "e".repeat(50_000) };
    const b = boundToolEvent(e);
    expect(JSON.stringify(b).length).toBeLessThanOrEqual(TOOL_EVENT_MAX_CHARS);
    expect(b).toMatchObject({ type: "shell_output", id: "x1", tool: "run_command", approval_status: "approved" });
    expect(b.stdout).toMatch(/truncated for sync/);
    // Already small: unchanged (and cutting twice changes nothing).
    expect(boundToolEvent(b)).toEqual(b);
  });

  it("large arguments and diff hunks are cut too", () => {
    const b = boundToolEvent({ type: "tool_call", tool: "write_file", args: { path: "a.ts", content: "c".repeat(100_000) } });
    expect(JSON.stringify(b).length).toBeLessThanOrEqual(TOOL_EVENT_MAX_CHARS);
    const d = boundToolEvent({ type: "diff", file: "a.ts", hunks: [{ content: "+".repeat(40_000) }, { content: "-".repeat(40_000) }] });
    expect(JSON.stringify(d).length).toBeLessThanOrEqual(TOOL_EVENT_MAX_CHARS);
    expect(d.file).toBe("a.ts");
  });

  it("a message's text is cut to the portal's limit; what the app shows goes in extra", () => {
    const s = toSyncMessage(msg("m1", "x".repeat(MESSAGE_MAX_CHARS + 10), { turnId: "t1", changedFiles: ["a.ts"], plan: true, inProgress: true, usage: { cSats: 2 } }), 50);
    expect(s.content.length).toBeLessThanOrEqual(MESSAGE_MAX_CHARS);
    expect(s).toMatchObject({ messageId: "m1", role: "assistant", createdAtMs: 10, updatedAtMs: 50, inProgress: true, extra: { turnId: "t1", changedFiles: ["a.ts"], plan: true, usage: { cSats: 2 } } });
    // Round trip.
    expect(fromSyncMessage(s)).toMatchObject({ id: "m1", turnId: "t1", changedFiles: ["a.ts"], plan: true, inProgress: true });
    expect(fpOf(fromSyncMessage(s))).toBe(fingerprint(s));
  });

  it("batches by count and by size", () => {
    const many = Array.from({ length: 120 }, (_, i) => toSyncMessage(msg(`m${i}`, "hi"), 1));
    expect(batches(many).map((b) => b.length)).toEqual([BATCH_MAX_MESSAGES, BATCH_MAX_MESSAGES, 20]);
    const big = Array.from({ length: 4 }, (_, i) => toSyncMessage(msg(`b${i}`, "x".repeat(100)), 1));
    expect(batches(big, 50, 250).map((b) => b.length)).toEqual([1, 1, 1, 1]);
  });
});

describe("what to push", () => {
  it("only messages that differ from what the portal has, and the title/meta once changed", () => {
    const a = msg("a", "one");
    const b = msg("b", "two");
    const c = chat([a, b], { projectRoot: "/p/site" });
    const first = changesToPush(c, undefined, 5);
    expect(first.messages.map((m) => m.messageId)).toEqual(["a", "b"]);
    expect(first).toMatchObject({ title: "Fix build", meta: { projectRoot: "/p/site" } });
    const after = rec({ a: fpOf(a), b: fpOf(b) }, { title: "Fix build", meta: JSON.stringify({ projectRoot: "/p/site" }) });
    expect(changesToPush(c, after, 6)).toEqual({ messages: [] });
    // The streaming reply grew: just that one.
    b.content = "two, and more";
    expect(changesToPush(c, after, 7).messages.map((m) => m.messageId)).toEqual(["b"]);
  });

  it("chats the portal already runs, and empty chats, don't sync", () => {
    expect(syncable(chat([msg("a", "x")]))).toBe(true);
    expect(syncable(chat([]))).toBe(false);
    expect(syncable(chat([msg("a", "x")], { portalConversationId: "p1" }))).toBe(false);
  });
});

describe("merging the portal's copy (last writer wins per message)", () => {
  it("adds messages only the portal has, in time order", () => {
    const local = chat([msg("u1", "hi", { role: "user", timestamp: 1 }), msg("a1", "hello", { timestamp: 3 })]);
    const r = rec({ u1: fpOf(local.messages[0]), a1: fpOf(local.messages[1]) });
    const out = mergeFromServer(local, { title: "Fix build", updatedAtMs: 99, messages: [toSyncMessage(msg("w1", "from the web", { role: "user", timestamp: 2 }), 2)] }, r);
    expect(out.conversation!.messages.map((m) => m.id)).toEqual(["u1", "w1", "a1"]);
    expect(out.pushed.w1).toBeDefined();
    expect(local.messages).toHaveLength(2);
  });

  it("takes the portal's version of a message unchanged here, keeps one changed here", () => {
    const a = msg("a", "partial", { inProgress: true });
    const b = msg("b", "mine, edited here");
    const r = rec({ a: fpOf(a), b: fpOf(msg("b", "mine")) });
    const local = chat([a, b]);
    const server = [toSyncMessage(msg("a", "finished elsewhere"), 9), toSyncMessage(msg("b", "server's"), 9)];
    const out = mergeFromServer(local, { title: "Fix build", updatedAtMs: 99, messages: server }, r);
    expect(out.conversation!.messages[0]).toMatchObject({ content: "finished elsewhere" });
    expect(out.conversation!.messages[0].inProgress).toBeUndefined();
    expect(out.conversation!.messages[1].content).toBe("mine, edited here");
    // b's base stays the old one, so it is pushed next.
    expect(changesToPush(out.conversation!, { ...r, pushed: out.pushed }, 1).messages.map((m) => m.messageId)).toEqual(["b"]);
  });

  it("nothing new: no change here, fingerprints recorded", () => {
    const a = msg("a", "same");
    const out = mergeFromServer(chat([a]), { title: "Fix build", updatedAtMs: 5, messages: [toSyncMessage(a, 1)] }, rec());
    expect(out.conversation).toBeNull();
    expect(out.pushed.a).toBe(fpOf(a));
  });

  it("a title renamed elsewhere is taken unless renamed here too", () => {
    const local = chat([msg("a", "x")]);
    expect(mergeFromServer(local, { title: "Renamed on the web", updatedAtMs: 5, messages: [] }, rec({}, { title: "Fix build" })).conversation!.title).toBe("Renamed on the web");
    const renamedHere = chat([msg("a", "x")], { title: "Mine" });
    expect(mergeFromServer(renamedHere, { title: "Renamed on the web", updatedAtMs: 5, messages: [] }, rec({}, { title: "Fix build" })).conversation).toBeNull();
  });

  it("a chat only on the portal (a new Mac) comes back with its project and mode", () => {
    const c = conversationFromServer(
      { conversationId: "c9", title: "Refactor", source: "editor", createdAtMs: 1, updatedAtMs: 2, meta: { projectRoot: "/p/api", permissionMode: "plan" } },
      [toSyncMessage(msg("m1", "done", { toolEvents: [{ type: "tool_call", tool: "read_file" }] }), 2)],
    );
    expect(c).toMatchObject({ id: "c9", source: "editor", projectRoot: "/p/api", permissionMode: "plan" });
    expect(c.messages[0].toolEvents?.[0]).toMatchObject({ tool: "read_file" });
  });
});

it("retries back off to every 5 minutes", () => {
  expect([0, 1, 2, 3, 9].map(retryDelayMs)).toEqual([5_000, 15_000, 60_000, 300_000, 300_000]);
});
