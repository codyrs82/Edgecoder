// The account's Code sessions on its other Macs (account-code.ts): one list in the Code sidebar with
// no machine names, never "Offline", and never this Mac's own sessions as another desktop's.
import { describe, expect, it } from "vitest";
import { accountSessions, machineLine, otherMachines, sessionLine } from "../src/lib/account-code";

const now = Date.UTC(2026, 11, 1, 12, 0, 0);
const answer = {
  machines: [
    { agentId: "cloud-workspaces", name: "Cloud", online: true, controls: "on", hosting: "cloud", projects: [], sessions: [{ sessionId: "c1", title: "Cloud one", status: "idle", updatedAtMs: now }] },
    { agentId: "desktop-studio", name: "Mac Studio", online: true, controls: "on", hosting: "machine", updatedAtMs: now - 1000, projects: [{ projectId: "p1", name: "Edgecoder" }], sessions: [
      { sessionId: "s1", projectId: "p1", title: "Fix sync", status: "running", updatedAtMs: now - 5_000, pendingApprovals: 0 },
      { sessionId: "s0", projectId: "p1", title: "Older", status: "idle", updatedAtMs: now - 7_200_000, pendingApprovals: 0 },
    ] },
    { agentId: "desktop-macbook", name: "MacBook", online: false, controls: "on", hosting: "machine", updatedAtMs: now - 3 * 3_600_000, projects: [], sessions: [
      { sessionId: "s2", title: "Docs pass", status: "idle", updatedAtMs: now - 3 * 3_600_000, runner: { state: "grace", text: "Continues in the cloud in 2 min" } },
      { sessionId: "s3", title: "Older docs", status: "idle", updatedAtMs: now - 4 * 3_600_000 },
    ] },
    { agentId: "desktop-empty", name: "iMac", online: true, controls: "on", hosting: "machine", projects: [], sessions: [] },
  ],
};

describe("otherMachines", () => {
  it("lists the account's other Macs with sessions, newest first; this Mac and the cloud are left out", () => {
    const list = otherMachines(answer, "desktop-macbook");
    expect(list.map((m) => m.name)).toEqual(["Mac Studio"]);
    expect(list[0].sessions.map((s) => [s.title, s.projectName])).toEqual([["Fix sync", "Edgecoder"], ["Older", "Edgecoder"]]);
    expect(otherMachines(answer, "desktop-studio").map((m) => m.name)).toEqual(["MacBook"]);
    expect(otherMachines(answer, null).map((m) => m.name)).toEqual(["Mac Studio", "MacBook"]);
    expect(otherMachines(null, null)).toEqual([]);
  });

  it("never names a machine and never says Offline", () => {
    const [studio, macbook] = otherMachines(answer, null);
    expect(machineLine(studio)).toBe("Desktop connected");
    expect(machineLine(macbook)).toBe("Messages run when its desktop app is back");
    expect(sessionLine(studio.sessions[0], now)).toBe("Working…");
    expect(sessionLine(studio.sessions[1], now)).toBe("Idle · 2h ago");
    expect(sessionLine(macbook.sessions[0], now)).toBe("Continues in the cloud in 2 min");
    expect(sessionLine(macbook.sessions[1], now)).toBe("Idle · 4h ago");
    const lines = [machineLine(studio), machineLine(macbook), ...[studio, macbook].flatMap((m) => m.sessions.map((s) => sessionLine(s, now)))];
    expect(JSON.stringify(lines)).not.toMatch(/offline|Mac Studio|MacBook|last seen/i);
  });

  it("lists every machine's sessions as one list, newest first", () => {
    expect(accountSessions(otherMachines(answer, null)).map((r) => r.session.sessionId)).toEqual(["s1", "s0", "s2", "s3"]);
  });
});

describe("this Mac's own sessions (the signed-in account is the identity)", () => {
  const withApps = {
    machines: [
      ...answer.machines,
      // This app's own relay, and an older copy of one of its sessions under a hosting agent.
      { agentId: "app-d_thismac0001", name: "This Mac", online: true, controls: "on", hosting: "machine", updatedAtMs: now, projects: [{ projectId: "p9", name: "Edgecoder" }], sessions: [{ sessionId: "mine-1", projectId: "p9", title: "EdgeCoder Main", status: "idle", updatedAtMs: now }] },
      { agentId: "desktop-old-enrollment", name: "Old", online: false, controls: "on", hosting: "machine", updatedAtMs: now - 3_600_000, projects: [], sessions: [{ sessionId: "mine-2", title: "Set up X conversion tracking", status: "idle", updatedAtMs: now - 3_600_000, runner: { state: "waiting", text: "Waiting for its desktop app" } }] },
      { agentId: "app-d_othermac002", name: "Other Mac", online: true, controls: "on", hosting: "machine", updatedAtMs: now, projects: [], sessions: [{ sessionId: "theirs-1", title: "Docs", status: "idle", updatedAtMs: now }] },
    ],
  };

  it("never lists this app's own relay, nor a session this app has, as another desktop's", () => {
    const list = otherMachines(withApps, null, { deviceId: "d_thismac0001", localSessionIds: new Set(["mine-1", "mine-2"]) });
    const ids = accountSessions(list).map((r) => r.session.sessionId);
    expect(ids).toContain("theirs-1");
    expect(ids).not.toContain("mine-1");
    expect(ids).not.toContain("mine-2");
    expect(list.some((m) => m.agentId === "app-d_thismac0001")).toBe(false);
  });
});
