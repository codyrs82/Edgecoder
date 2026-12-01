import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { boundTurn, pickRunner, ranNote, routeTurn, type RunDevice } from "../../src/portal/run-routing.js";
import { DEFAULT_GRACE_MS, DEFAULT_MESSAGE_GRACE_MS, failoverDue } from "../../src/portal/cloud-failover/logic.js";

/*
 * Where a bit's or session's work runs (owner, 2026-12-01): nobody picks a computer. The cloud by
 * default; a step that needs a computer uses a connected desktop (the one in use, else the one with
 * the folder, else the most recently active); an item bound to a desktop that goes away continues
 * in the cloud under the existing failover rules.
 */
const NOW = 1_800_000_000_000;
const dev = (agentId: string, over: Partial<RunDevice> = {}): RunDevice => ({ agentId, connected: true, lastActiveMs: NOW - 60_000, ...over });

describe("pickRunner", () => {
  it("no device attached: the cloud", () => {
    expect(pickRunner({ devices: [], needsLocal: true, cloudAvailable: true })).toEqual({ where: "cloud" });
    expect(pickRunner({ devices: [dev("mac-a", { connected: false })], needsLocal: true, cloudAvailable: true })).toEqual({ where: "cloud" });
    // Nothing that needs a computer stays in the cloud even with desktops attached.
    expect(pickRunner({ devices: [dev("mac-a")], needsLocal: false, cloudAvailable: true, interactingAgentId: "mac-a" })).toEqual({ where: "cloud" });
  });

  it("one attached: it", () => {
    expect(pickRunner({ devices: [dev("mac-a"), dev("mac-b", { connected: false })], needsLocal: true, cloudAvailable: true })).toEqual({ where: "desktop", agentId: "mac-a", why: "recent" });
  });

  it("two attached: the one the user is working in, whichever is more recent", () => {
    const devices = [dev("mac-a", { lastActiveMs: NOW }), dev("mac-b", { lastActiveMs: NOW - 3_600_000 })];
    expect(pickRunner({ devices, needsLocal: true, cloudAvailable: true, interactingAgentId: "mac-b" })).toEqual({ where: "desktop", agentId: "mac-b", why: "interacting" });
    // Not working in either (the web, the phone): the one with the folder, else the most recent.
    expect(pickRunner({ devices: [devices[0], { ...devices[1], hasFolder: true }], needsLocal: true, cloudAvailable: true })).toEqual({ where: "desktop", agentId: "mac-b", why: "has_folder" });
    expect(pickRunner({ devices, needsLocal: true, cloudAvailable: true, interactingAgentId: null })).toEqual({ where: "desktop", agentId: "mac-a", why: "recent" });
  });

  it("a step that needs a particular folder only goes to a device that has it", () => {
    const devices = [dev("mac-a", { lastActiveMs: NOW }), dev("mac-b", { hasFolder: true })];
    expect(pickRunner({ devices, needsLocal: true, folderRequired: true, cloudAvailable: true, interactingAgentId: "mac-a" })).toEqual({ where: "desktop", agentId: "mac-b", why: "has_folder" });
    expect(pickRunner({ devices: [dev("mac-a")], needsLocal: true, folderRequired: true, cloudAvailable: true })).toEqual({ where: "none" });
  });

  it("no cloud on this server: a connected desktop rather than nothing", () => {
    expect(pickRunner({ devices: [dev("mac-a", { lastActiveMs: 1 }), dev("mac-b", { lastActiveMs: 2 })], needsLocal: false, cloudAvailable: false })).toEqual({ where: "desktop", agentId: "mac-b", why: "recent" });
    expect(pickRunner({ devices: [], needsLocal: false, cloudAvailable: false })).toEqual({ where: "none" });
  });
});

describe("routeTurn: an item bound to a desktop", () => {
  const base = { boundAgentId: "mac-a", cloudAvailable: true, nowMs: NOW, graceMs: DEFAULT_GRACE_MS, messageGraceMs: DEFAULT_MESSAGE_GRACE_MS };

  it("keeps running on its desktop while it's attached", () => {
    expect(routeTurn({ ...base, devices: [dev("mac-a"), dev("mac-b", { lastActiveMs: NOW })], pendingMessage: true })).toEqual({ where: "desktop", agentId: "mac-a" });
  });

  it("detached mid-run: the cloud continues it under the failover rules", () => {
    // Away 30 s with a message waiting: still inside the message grace, so it waits.
    expect(routeTurn({ ...base, devices: [dev("mac-a", { connected: false, lastActiveMs: NOW - 30_000 })], pendingMessage: true })).toEqual({ where: "wait" });
    // Past the message grace (2 min): the cloud answers it.
    expect(routeTurn({ ...base, devices: [dev("mac-a", { connected: false, lastActiveMs: NOW - DEFAULT_MESSAGE_GRACE_MS - 1 })], pendingMessage: true })).toEqual({ where: "cloud" });
    // A scheduled run waits for the full grace period, then the cloud takes it.
    const away = (ms: number) => [dev("mac-a", { connected: false, lastActiveMs: NOW - ms })];
    expect(routeTurn({ ...base, devices: away(5 * 60_000), pendingMessage: false, nextDueMs: NOW - 1 })).toEqual({ where: "wait" });
    expect(routeTurn({ ...base, devices: away(DEFAULT_GRACE_MS + 1), pendingMessage: false, nextDueMs: NOW - 1 })).toEqual({ where: "cloud" });
    // Without the cloud here it waits for its desktop.
    expect(routeTurn({ ...base, cloudAvailable: false, devices: away(DEFAULT_GRACE_MS + 1), pendingMessage: true })).toEqual({ where: "wait" });
  });
});

describe("ranNote", () => {
  it("is a neutral note, never a machine name", () => {
    expect(ranNote({ where: "desktop" })).toBe("Ran on Desktop");
    expect(ranNote({ where: "cloud" })).toBe("Ran in the cloud");
    expect(ranNote({ where: "none" })).toBe("");
  });
});

describe("boundTurn: the one rule the live services and relays use", () => {
  const base = { agentId: "mac-a", nowMs: NOW, graceMs: DEFAULT_GRACE_MS, messageGraceMs: DEFAULT_MESSAGE_GRACE_MS };
  it("the desktop while it's connected, whatever is waiting", () => {
    expect(boundTurn({ ...base, online: true, lastHeardMs: NOW - 3_600_000, pendingMessage: true })).toEqual({ where: "desktop", agentId: "mac-a" });
  });
  it("away: a waiting message after the message grace, a due schedule after the full grace (failoverDue's timings)", () => {
    const away = (ms: number) => ({ ...base, online: false, lastHeardMs: NOW - ms });
    expect(boundTurn({ ...away(DEFAULT_MESSAGE_GRACE_MS - 1), pendingMessage: true }).where).toBe("wait");
    expect(boundTurn({ ...away(DEFAULT_MESSAGE_GRACE_MS), pendingMessage: true }).where).toBe("cloud");
    expect(boundTurn({ ...away(DEFAULT_GRACE_MS - 1), pendingMessage: false, nextDueMs: NOW - 1 }).where).toBe("wait");
    expect(boundTurn({ ...away(DEFAULT_GRACE_MS), pendingMessage: false, nextDueMs: NOW - 1 }).where).toBe("cloud");
    expect(boundTurn({ ...away(DEFAULT_GRACE_MS), pendingMessage: false, nextDueMs: NOW + 60_000 }).where).toBe("wait");
    // A server without the cloud waits for the desktop.
    expect(boundTurn({ ...away(DEFAULT_GRACE_MS), pendingMessage: true, cloudAvailable: false }).where).toBe("wait");
  });
  it("matches failoverDue for every case the services ask about", () => {
    for (const ago of [0, 60_000, DEFAULT_MESSAGE_GRACE_MS, 5 * 60_000, DEFAULT_GRACE_MS, 3_600_000]) {
      for (const pendingMessage of [true, false]) {
        for (const nextDueMs of [null, NOW - 1, NOW + 1]) {
          const i = { nowMs: NOW, lastHeardMs: NOW - ago, graceMs: DEFAULT_GRACE_MS, messageGraceMs: DEFAULT_MESSAGE_GRACE_MS, pendingMessage, nextDueMs };
          expect(boundTurn({ ...i, agentId: "mac-a", online: false }).where).toBe(failoverDue(i) ? "cloud" : "wait");
        }
      }
    }
  });
  it("is the only place the failover services, the relays and the cloud steps decide (no copies of the rule)", () => {
    const files = ["src/portal/cloud-failover/service.ts", "src/portal/cloud-workspaces/code-failover.ts", "src/portal/routes/bots.ts", "src/portal/routes/code.ts", "src/portal/cloud-bots/local-steps.ts"];
    const src = Object.fromEntries(files.map((f) => [f, readFileSync(f, "utf8")]));
    for (const f of files) expect(src[f], f).not.toMatch(/\bfailoverDue\(/);
    expect(src["src/portal/cloud-failover/service.ts"]).toMatch(/boundTurn\(/);
    expect(src["src/portal/cloud-workspaces/code-failover.ts"]).toMatch(/boundTurn\(/);
    expect(src["src/portal/routes/bots.ts"]).toMatch(/failover\.turnFor\(/);
    expect(src["src/portal/cloud-bots/local-steps.ts"]).toMatch(/pickRunner\(/);
    // No "is the Mac online" branch of their own in the failover services or the bot relay.
    expect(src["src/portal/cloud-failover/service.ts"]).not.toMatch(/if \(m\.online\)|\|\| m\.online\)/);
    expect(src["src/portal/cloud-workspaces/code-failover.ts"]).not.toMatch(/if \(m\.online\)|\|\| m\.online\b/);
    expect(src["src/portal/routes/bots.ts"]).not.toMatch(/!m\.machine\.online/);
  });
});
