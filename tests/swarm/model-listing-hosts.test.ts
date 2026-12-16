import { describe, expect, it } from "vitest";
import { AGENT_CONNECTED_WINDOW_MS, listsAsHost } from "../../src/swarm/coordinator/agent-state.js";

// /inference/models and /models/available: a host counts only while it is fresh and can claim a call.
describe("listsAsHost", () => {
  const now = 1_000_000_000;
  const live = { lastSeenMs: now - 5_000, blacklisted: false, socketLost: false, circuitOpen: false, powerRefuses: false };
  it("a fresh host that can claim counts (and one that never reported a time)", () => {
    expect(listsAsHost(live, now)).toBe(true);
    expect(listsAsHost({ ...live, lastSeenMs: undefined }, now)).toBe(true);
  });
  it("not once it is past the connected window", () => {
    expect(listsAsHost({ ...live, lastSeenMs: now - AGENT_CONNECTED_WINDOW_MS + 1 }, now)).toBe(true);
    expect(listsAsHost({ ...live, lastSeenMs: now - AGENT_CONNECTED_WINDOW_MS }, now)).toBe(false);
  });
  it("not while blacklisted, its socket is lost, its circuit is open or its power state refuses model calls", () => {
    for (const k of ["blacklisted", "socketLost", "circuitOpen", "powerRefuses"] as const) expect(listsAsHost({ ...live, [k]: true }, now)).toBe(false);
  });
});
