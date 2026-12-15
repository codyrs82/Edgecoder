import { describe, expect, it } from "vitest";
import {
  cloudErrorText, cloudSessionsFrom, cloudStartBody, cloudStatusText, cloudWorkBranch, e2eAwayLine, localCheckoutFor, mergeTails, normalizeRepo, parseCloudSnapshot, repoOfRemote,
} from "../src/lib/cloud-sessions";

/* Code sessions that run in the cloud, started from the Mac app (docs/cloud-workspaces.md). */
describe("cloud sessions", () => {
  it("reads the Cloud machine's sessions from /portal/api/code/machines, newest first", () => {
    const list = cloudSessionsFrom({
      machines: [
        { agentId: "mac-1", sessions: [{ sessionId: "on-the-mac", title: "x" }] },
        {
          agentId: "cloud-workspaces",
          projects: [{ projectId: "p1", remote: "acme/app", branch: "dev" }, { projectId: "p2", remote: "acme/site" }],
          sessions: [
            { sessionId: "s-old", projectId: "p2", title: "", status: "idle", updatedAtMs: 1, pendingApprovals: 0 },
            { sessionId: "s-new", projectId: "p1", title: "Fix CI", status: "running", updatedAtMs: 5, pendingApprovals: 0, mode: "ask", runner: { state: "cloud", text: "Running in the cloud" } },
            { title: "no id" },
          ],
        },
      ],
    });
    expect(list.map((s) => s.sessionId)).toEqual(["s-new", "s-old"]);
    expect(list[0]).toMatchObject({ repo: "acme/app", branch: "dev", status: "running", runner: { text: "Running in the cloud" } });
    expect(list[1]).toMatchObject({ title: "New session", repo: "acme/site", branch: null, status: "idle" });
    expect(cloudSessionsFrom({ machines: [] })).toEqual([]);
    expect(cloudSessionsFrom(null)).toEqual([]);
  });

  it("names the work branch the way the portal does", () => {
    expect(cloudWorkBranch("3F2A9C10-1111-4111-8111-111111111111")).toBe("edgecoder/cloud/3f2a9c10-111");
  });

  it("status text comes from the runner and never says Offline", () => {
    expect(cloudStatusText({ status: "idle", pendingApprovals: 0, runner: { state: "cloud", text: "In the cloud" } })).toBe("Idle");
    expect(cloudStatusText({ status: "running", pendingApprovals: 0 })).toBe("Working…");
    expect(cloudStatusText({ status: "idle", pendingApprovals: 1 })).toBe("Waiting for your approval");
    expect(cloudStatusText({ status: "idle", pendingApprovals: 0 })).toBe("Idle");
    for (const s of ["idle", "running", "waiting"] as const) expect(cloudStatusText({ status: s, pendingApprovals: 0 }).toLowerCase()).not.toContain("offline");
  });

  it("takes owner/repo or a GitHub URL", () => {
    expect(normalizeRepo("acme/app")).toBe("acme/app");
    expect(normalizeRepo(" https://github.com/acme/app.git ")).toBe("acme/app");
    expect(normalizeRepo("git@github.com:acme/app.git")).toBe("acme/app");
    expect(normalizeRepo("acme")).toBeNull();
    expect(normalizeRepo("https://gitlab.com/acme/app")).toBeNull();
  });

  it("builds the start request: the branch only when it isn't the default, the first message trimmed", () => {
    expect(cloudStartBody({ repo: "https://github.com/acme/app", branch: "main", defaultBranch: "main", text: "  fix it  ", mode: "ask" })).toEqual({ repo: "acme/app", mode: "ask", text: "fix it" });
    expect(cloudStartBody({ repo: "acme/app", branch: "dev", defaultBranch: "main", text: "" })).toEqual({ repo: "acme/app", branch: "dev" });
    expect(cloudStartBody({ repo: "acme/app", branch: " ", defaultBranch: null })).toEqual({ repo: "acme/app" });
    // No repository: an empty project; a branch means nothing without one.
    expect(cloudStartBody({ repo: "", branch: "dev", defaultBranch: null, text: "Make a page" })).toEqual({ text: "Make a page" });
  });

  it("turns the portal's refusals into friendly lines", () => {
    expect(cloudErrorText({ status: 409, code: "unfunded" })).toBe("Add cSats to your wallet to run sessions in the cloud.");
    expect(cloudErrorText({ status: 409, code: "no_token", message: "Connect GitHub to start a session in the cloud." })).toContain("Settings › Integrations");
    expect(cloudErrorText({ status: 409, code: "no_token", message: "Your GitHub connection has expired. Connect GitHub again." })).toContain("expired");
    expect(cloudErrorText({ status: 409, code: "budget" })).toContain("budget is spent");
    expect(cloudErrorText({ status: 409, code: "e2e" })).toContain("end-to-end encrypted");
    expect(cloudErrorText({ status: 409, code: "unverified" })).toContain("Verify your email");
    expect(cloudErrorText({ status: 409, code: "too_many", message: "You have 20 cloud sessions; delete one first." })).toBe("You have 20 cloud sessions; delete one first.");
    expect(cloudErrorText({ status: 0 })).toContain("Can't reach EdgeCoder");
    expect(cloudErrorText({ status: 401 })).toContain("Sign in");
    expect(cloudErrorText({ status: 400, code: "bad_branch", message: "That isn't a branch name." })).toBe("That isn't a branch name.");
  });

  it("reads a snapshot defensively", () => {
    expect(parseCloudSnapshot(null)).toBeNull();
    const s = parseCloudSnapshot({
      session: { id: "s1", title: "T", mode: "ask", running: true, pending: 1, queued: 0 },
      running: { turnId: "t", text: "Running tests…" },
      pending: [{ callId: "c1", tool: "run_command", detail: "npm test" }, { tool: "no id" }],
      tail: [{ id: "m1", role: "user", content: "hi", at: 1 }, { id: "m2", role: "system", content: "x" }, { id: "m3", role: "assistant", content: "done", at: 2, steps: [{ tool: "write_file", detail: "a.ts" }] }],
    });
    expect(s?.running?.text).toBe("Running tests…");
    expect(s?.pending).toEqual([{ callId: "c1", tool: "run_command", detail: "npm test", approvable: true }]);
    expect(s?.tail.map((t) => t.id)).toEqual(["m1", "m3"]);
  });

  it("finds a local checkout of the repository to pull into, the open project first", () => {
    const remotes: Record<string, string> = { "/a": "https://github.com/acme/app.git", "/b": "git@github.com:acme/app.git", "/c": "https://github.com/acme/other" };
    const remoteOf = (r: string) => remotes[r] ?? null;
    expect(repoOfRemote("git@github.com:acme/app.git")).toBe("acme/app");
    expect(localCheckoutFor("acme/app", ["/a", "/b", "/c"], remoteOf)).toBe("/a");
    expect(localCheckoutFor("ACME/app", ["/a", "/b"], remoteOf, "/b")).toBe("/b");
    expect(localCheckoutFor("acme/none", ["/a"], remoteOf)).toBeNull();
    expect(localCheckoutFor(null, ["/a"], remoteOf)).toBeNull();
  });
});

describe("a session's thread from the account's copy and the Mac's newest (owner, 2026-12-02)", () => {
  it("keeps one of each message, the Mac's newest copy, oldest first", () => {
    const m = (id: string, at: number, content = "x") => ({ id, role: "user" as const, content, at });
    const out = mergeTails([m("a", 1), m("b", 2), m("c", 3, "old")], [m("c", 3, "new"), m("d", 4)]);
    expect(out.map((x) => x.id)).toEqual(["a", "b", "c", "d"]);
    expect(out[2].content).toBe("new");
    // The account's copy alone (the Mac away or slow) is the thread.
    expect(mergeTails([m("a", 1), m("b", 2)], []).map((x) => x.id)).toEqual(["a", "b"]);
  });

  it("an encrypted session whose Mac is away says only a billing or abuse limit (never a wait for its computer)", () => {
    const snap = (session: Record<string, unknown>) => parseCloudSnapshot({ session: { id: "s", title: "t", e2e: true, ...session }, tail: [] });
    expect(e2eAwayLine(snap({ e2eCloud: true }))).toBeNull();
    expect(e2eAwayLine(snap({}))).toBeNull();
    expect(e2eAwayLine(snap({ e2eCloud: true, e2eCloudBlock: "unfunded", e2eAway: "Add cSats to continue in the cloud." }))).toBe("Add cSats to continue in the cloud.");
  });
});
