import { describe, expect, it, vi } from "vitest";
import { CommunityOptInCache } from "../../src/swarm/community-optin.js";

describe("community opt-in cache (coordinator side of 'Allow community models')", () => {
  it("keeps a yes for a minute and a no for a few seconds", async () => {
    let answer = false;
    const fetcher = vi.fn(async () => answer);
    const cache = new CommunityOptInCache(fetcher, { allowedTtlMs: 60_000, deniedTtlMs: 3_000 });
    expect(await cache.allows("acct-a", 0)).toBe(false);
    answer = true;
    expect(await cache.allows("acct-a", 1_000)).toBe(false); // the no is still fresh
    expect(await cache.allows("acct-a", 4_000)).toBe(true); // asked again
    answer = false;
    expect(await cache.allows("acct-a", 50_000)).toBe(true); // the yes is kept
    expect(await cache.allows("acct-a", 70_000)).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("fails closed when the portal can't answer, and shares one lookup between concurrent calls", async () => {
    const failing = new CommunityOptInCache(async () => { throw new Error("portal down"); });
    expect(await failing.allows("acct-b")).toBe(false);
    let release!: (v: boolean) => void;
    const fetcher = vi.fn(() => new Promise<boolean>((r) => (release = r)));
    const cache = new CommunityOptInCache(fetcher);
    const both = Promise.all([cache.allows("acct-c", 0), cache.allows("acct-c", 0)]);
    release(true);
    expect(await both).toEqual([true, true]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
