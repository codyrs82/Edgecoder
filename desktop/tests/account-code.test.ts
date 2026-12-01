// The account's Code sessions on its other Macs (account-code.ts): one list in the Code sidebar with
// no machine names, never "Offline", and a line when this Mac's agent is on another account.
import { describe, expect, it, vi } from "vitest";
import { accountSessions, linkState, machineLine, otherMachines, sessionLine } from "../src/lib/account-code";
import { linkThisMac, type EnrollmentDeps } from "../src/lib/network-enrollment";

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

describe("linkState", () => {
  it("is other_account when this Mac's agent isn't among the signed-in account's machines", () => {
    expect(linkState(answer, "desktop-studio")).toBe("linked");
    expect(linkState(answer, "desktop-elsewhere")).toBe("other_account");
    expect(linkState(answer, null)).toBe("unknown");
    expect(linkState(null, "desktop-studio")).toBe("unknown");
  });
});

describe("linkThisMac", () => {
  function deps(status: number, body: unknown) {
    const calls: string[] = [];
    const d: EnrollmentDeps = {
      invoke: (async (cmd: string) => {
        calls.push(cmd);
        if (cmd === "get_network_enrollment") return { nodeId: "desktop-studio", coordinatorUrl: "https://c" };
        if (cmd === "save_network_enrollment") return { nodeId: "desktop-studio", coordinatorUrl: "https://c" };
        throw new Error(cmd);
      }) as EnrollmentDeps["invoke"],
      fetch: vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch,
      portal: "https://edgecoder.invalid",
      coordinator: "https://c",
      sessionToken: "sess",
    };
    return { d, calls };
  }

  it("enrolls the same node to the signed-in account (the app restarts the agent on it)", async () => {
    const { d, calls } = deps(200, { registrationToken: "f".repeat(64), nodeId: "desktop-studio" });
    expect(await linkThisMac({ emailVerified: true }, d)).toEqual({ state: "enrolled", nodeId: "desktop-studio", coordinatorUrl: "https://c" });
    const [, init] = (d.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({ nodeId: "desktop-studio", nodeKind: "agent" });
    expect(calls).toContain("save_network_enrollment");
  });

  it("says when the other account still holds it (never moved without its owner)", async () => {
    const { d, calls } = deps(409, { error: "node_owned_by_another_user" });
    expect(await linkThisMac({ emailVerified: true }, d)).toEqual({ state: "error", message: "node_owned_by_another_user" });
    expect(calls).not.toContain("save_network_enrollment");
  });
});
