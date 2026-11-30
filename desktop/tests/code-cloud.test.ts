import { describe, expect, it } from "vitest";
import { fingerprint, fromSyncMessage, toSyncMessage } from "../src/lib/chat-sync";
import { AwayTracker, handbackLine, latestHandback, leaseBeforeTurn, ranInCloud } from "../src/lib/code-cloud";
import type { ChatMessage } from "../src/lib/types";

const handbackMsg: ChatMessage = {
  id: "cloud-1",
  role: "system",
  content: "Continued in the cloud: 3 turns, 2 commits on edgecoder/cloud/abc123",
  timestamp: 5,
  syncExtra: { ranIn: "cloud", cloudNotice: "handback", cloudHandback: { epoch: 4, turns: 3, commits: 2, branch: "edgecoder/cloud/abc123", repo: "acme/site" } },
};

describe("Code chats that continued in the cloud", () => {
  it("finds the newest hand-back unless it was dismissed", () => {
    const msgs: ChatMessage[] = [{ id: "a", role: "user", content: "hi", timestamp: 1 }, handbackMsg];
    expect(latestHandback(msgs)).toMatchObject({ turns: 3, commits: 2, branch: "edgecoder/cloud/abc123", repo: "acme/site", epoch: 4 });
    expect(latestHandback(msgs, 4)).toBeNull();
    expect(handbackLine({ turns: 1, commits: 1, branch: "edgecoder/cloud/x" })).toBe("Continued in the cloud: 1 turn, 1 commit on edgecoder/cloud/x");
    // Only edgecoder/cloud/* branches are offered.
    expect(latestHandback([{ ...handbackMsg, syncExtra: { cloudHandback: { branch: "main", turns: 1, commits: 1 } } }])).toBeNull();
    expect(ranInCloud(handbackMsg)).toBe(true);
  });

  it("a cloud turn pulled from the portal is pushed back unchanged (its extra keys and their order kept)", () => {
    const server = { messageId: "cloud-2", role: "assistant" as const, content: "Made it blue.", createdAtMs: 10, updatedAtMs: 11, extra: { ranIn: "cloud", turnId: "t1", steps: [{ tool: "write_file", detail: "a.css", status: "ok" }], usage: { cSats: 2 } } };
    const m = fromSyncMessage(server);
    expect(m.turnId).toBe("t1");
    expect(ranInCloud(m)).toBe(true);
    expect(fingerprint(toSyncMessage(m, 0))).toBe(fingerprint(server));
    // A message of this app's own is sent as before.
    const own: ChatMessage = { id: "x", role: "assistant", content: "ok", timestamp: 1, turnId: "t9", usage: { cSats: 1 } };
    expect(toSyncMessage(own, 0).extra).toEqual({ turnId: "t9", usage: { cSats: 1 } });
    expect(Object.keys(toSyncMessage(own, 0).extra!)).toEqual(["turnId", "usage"]);
  });
});

describe("asking for the lease after being away", () => {
  it("asks once after start and after a sleep, not on every turn", async () => {
    let t = 1_000_000;
    const tracker = new AwayTracker(() => t);
    const asked: string[] = [];
    const ask = async (id: string) => (asked.push(id), { ok: true, handback: null });
    await leaseBeforeTurn("c1", tracker, ask);
    t += 30_000;
    tracker.tick();
    await leaseBeforeTurn("c1", tracker, ask);
    expect(asked).toEqual(["c1"]);
    // The Mac slept: the next tick comes late.
    t += 10 * 60_000;
    tracker.tick();
    t += 1;
    await leaseBeforeTurn("c1", tracker, ask);
    expect(asked).toEqual(["c1", "c1"]);
  });

  it("waits while a cloud turn finishes, and returns the hand-back", async () => {
    const tracker = new AwayTracker(() => 5);
    let n = 0;
    const ask = async () => {
      if (n++ < 2) throw Object.assign(new Error("409"), { status: 409, code: "cloud_running" });
      return { ok: true, handback: { turns: 2, commits: 1, branch: "edgecoder/cloud/abc" } };
    };
    const r = await leaseBeforeTurn("c1", tracker, ask, { sleep: async () => undefined });
    expect(r).toEqual({ ok: true, handback: { turns: 2, commits: 1, branch: "edgecoder/cloud/abc" } });
    const stuck = await leaseBeforeTurn("c2", new AwayTracker(() => 5), async () => Promise.reject(Object.assign(new Error("409"), { status: 409, code: "cloud_running" })), { sleep: async () => undefined, tries: 2 });
    expect(stuck.ok).toBe(false);
  });

  it("never blocks this Mac when the portal can't be reached or it's signed out", async () => {
    for (const status of [0, 401, 404, 500]) {
      const r = await leaseBeforeTurn("c1", new AwayTracker(() => 5), async () => Promise.reject(Object.assign(new Error("x"), { status })));
      expect(r).toEqual({ ok: true, handback: null });
    }
  });
});
