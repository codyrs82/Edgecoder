// The desktop's priority pass keeper (lib/priority-pass.ts): asks the portal for the account's pass,
// hands it to the local agent, refreshes before it ends, and on any failure sends none.
import { describe, expect, it, vi } from "vitest";
import { NO_PASS_RECHECK_MS, PriorityPassKeeper, REFRESH_BEFORE_MS, REPUSH_EVERY_MS, RETRY_MS, RETRY_SOON_MS, type PriorityPassDeps } from "../src/lib/priority-pass";

const MIN = 60_000;

function harness(fetchPass: PriorityPassDeps["fetchPass"], pushOk = true) {
  let t = 1_000_000;
  const pushed: Array<string | null> = [];
  const timers: number[] = [];
  const keeper = new PriorityPassKeeper({
    fetchPass,
    pushPass: vi.fn(async (p) => {
      pushed.push(p);
      return pushOk;
    }),
    now: () => t,
    setTimer: (_fn, ms) => {
      timers.push(ms);
      return ms;
    },
    clearTimer: () => {},
  });
  return { keeper, pushed, timers, advance: (ms: number) => (t += ms), now: () => t };
}

describe("PriorityPassKeeper", () => {
  it("hands a Max/Ultra pass to the agent and refreshes it a few minutes before it ends", async () => {
    let n = 0;
    const h = harness(async () => ({ pass: `pass-${++n}`, expiresAtMs: h.now() + 15 * MIN }));
    h.keeper.start();
    await vi.waitFor(() => expect(h.pushed).toEqual(["pass-1"]));
    // 15 min pass: next round at most REPUSH_EVERY_MS (re-hand the same pass), refresh only when near its end.
    expect(h.timers.at(-1)).toBe(Math.min(REPUSH_EVERY_MS, 15 * MIN - REFRESH_BEFORE_MS));
    h.advance(5 * MIN);
    await h.keeper.tick();
    expect(h.pushed.at(-1)).toBe("pass-1");
    h.advance(8 * MIN); // 2 min left: refresh
    await h.keeper.tick();
    expect(h.pushed.at(-1)).toBe("pass-2");
    expect(h.keeper.current()).toBe("pass-2");
    h.keeper.stop();
    expect(h.pushed.at(-1)).toBeNull();
  });

  it("Free/Pro or plans off: no pass, asks again later", async () => {
    const h = harness(async () => ({ pass: null }));
    expect(await h.keeper.tick()).toBe(0); // not started: nothing scheduled
    h.keeper.start();
    await vi.waitFor(() => expect(h.timers.at(-1)).toBe(NO_PASS_RECHECK_MS));
    expect(h.pushed.every((p) => p === null)).toBe(true);
  });

  it("a failed ask sends no pass once the old one ended, and retries soon", async () => {
    let fail = false;
    const h = harness(async () => (fail ? null : { pass: "p1", expiresAtMs: h.now() + 15 * MIN }));
    h.keeper.start();
    await vi.waitFor(() => expect(h.pushed).toEqual(["p1"]));
    fail = true;
    h.advance(16 * MIN);
    expect(await h.keeper.tick()).toBe(RETRY_MS);
    expect(h.pushed.at(-1)).toBeNull();
    expect(h.keeper.current()).toBeNull();
  });

  it("the agent not answering: retries the hand-off soon", async () => {
    const h = harness(async () => ({ pass: "p1", expiresAtMs: h.now() + 15 * MIN }), false);
    h.keeper.start();
    await vi.waitFor(() => expect(h.timers.length).toBe(1));
    expect(h.timers[0]).toBe(RETRY_SOON_MS);
  });
});
