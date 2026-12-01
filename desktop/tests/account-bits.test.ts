// The account's bits beside this Mac's (account-bits.ts): the same list as the web's sidebar.
import { describe, expect, it } from "vitest";
import { REPORT_EVERY_MS, accountBits, desktopBitsReport, shouldReport } from "../src/lib/account-bits";
import type { Bot } from "../src/lib/bots";
import { shapeFor } from "../src/lib/bot-avatar";

const now = Date.UTC(2026, 11, 1, 12, 0, 0);
const bot = (over: Partial<Bot>): Bot =>
  ({ id: "b1", name: "Cyber SIMP", role: "Coder", status: "paused", enabled: true, color: "#0090ff", pending: [], queuedMessages: 0, instructions: "secret plan", projectRoot: "/Users/me/p", ...over }) as unknown as Bot;

describe("accountBits", () => {
  const res = {
    bots: [
      { id: "c1", runtime: "cloud", name: "Rick James", role: "", status: "idle", enabled: true },
      { id: "b1", runtime: "desktop", name: "Cyber SIMP", status: "idle", machine: { agentId: "mac-1", machineName: "This Mac" } },
      { id: "r1", runtime: "desktop", name: "Harry", role: "Developer", status: "paused", lastRun: { summary: "Stopped after 40 steps", status: "cancelled", startedAtMs: 5 }, machine: { agentId: "mac-2", machineName: "Mac Studio", online: true } },
      { id: "r2", runtime: "desktop", name: "Trader Boy", status: "idle", lastRun: { summary: "(Files used so far (exact paths, use these): a.ts.)", status: "failed", startedAtMs: 4 }, machine: { agentId: "mac-2", machineName: "Mac Studio", online: false } },
    ],
    desktopBits: [
      { id: "d1", name: "Mine", status: "idle", deviceId: "dev-me", machineName: "This Mac" },
      { id: "d2", name: "Sally", role: "Docs", status: "idle", statusLine: "Waiting for a message", atMs: 9, deviceId: "dev-other", machineName: "MacBook" },
      { id: "r1", name: "Harry again", status: "idle", deviceId: "dev-other", machineName: "MacBook" },
    ],
  };

  it("splits cloud bits from other desktops' bits; this Mac's own (by id or device) and duplicates are left out", () => {
    const { cloud, remote } = accountBits(res, new Set(["b1"]), "dev-me");
    expect(cloud.map((b) => b.id)).toEqual(["c1"]);
    expect(remote.map((b) => [b.id, b.statusLine, b.agentId ?? null, b.connected])).toEqual([
      ["r1", "Paused · Stopped after 40 steps", "mac-2", true],
      // A failed call's "(Files used so far …)" note is never the line.
      ["r2", "Idle", "mac-2", false],
      ["d2", "Waiting for a message", null, false],
    ]);
    expect(remote[0].atMs).toBe(5);
    // No machine names and no web links: a bit is an account item, opened in the app.
    expect(JSON.stringify(remote)).not.toMatch(/Mac Studio|MacBook|This Mac|https?:/);
  });
});

describe("desktopBitsReport", () => {
  it("sends only what the sidebar row shows: no instructions or folders", () => {
    const r = desktopBitsReport([bot({ lastRun: { id: "r", trigger: "heartbeat", startedAtMs: 10, endedAtMs: 20, status: "cancelled", summary: "Stopped after 40 steps", cSats: 0 } as never })], "Mac Studio", "dev-me", now);
    expect(r).toEqual({ deviceId: "dev-me", machineName: "Mac Studio", bits: [{ id: "b1", name: "Cyber SIMP", role: "Coder", color: "#0090ff", avatarShape: shapeFor({ name: "Cyber SIMP" }), status: "paused", enabled: true, statusLine: "Paused · Stopped after 40 steps", atMs: 20 }] });
    expect(JSON.stringify(r)).not.toMatch(/secret plan|\/Users\/me/);
    // With this Mac's hosting agent (it no longer decides whose bits these are).
    expect(desktopBitsReport([bot({})], "Mac Studio", "dev-me", now, "agent-1").agentId).toBe("agent-1");
    expect(desktopBitsReport([bot({})], "Mac Studio", "dev-me", now, "bad id")).not.toHaveProperty("agentId");
  });

  it("is sent when it changes, else every few minutes", () => {
    const r = desktopBitsReport([bot({})], "Mac", "dev-me", now);
    expect(shouldReport(r, null, now)).toBe(true);
    const last = { json: JSON.stringify(r), atMs: now };
    expect(shouldReport(r, last, now + 1000)).toBe(false);
    expect(shouldReport(r, last, now + REPORT_EVERY_MS)).toBe(true);
    expect(shouldReport(desktopBitsReport([bot({ name: "Renamed" })], "Mac", "dev-me", now), last, now + 1000)).toBe(true);
  });
});
