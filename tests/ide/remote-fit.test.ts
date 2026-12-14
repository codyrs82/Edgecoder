import { describe, expect, it } from "vitest";
import { fitList } from "../../src/apps/ide/remote-fit.js";

/** The original drop-one-and-re-measure loop, kept here as the reference. */
function reference<T>(items: T[], extra: Record<string, unknown>, max: number): Record<string, unknown> {
  let list = items;
  while (list.length > 1 && Buffer.byteLength(JSON.stringify({ items: list, ...extra })) > max) list = list.slice(1);
  return { items: list, ...extra, ...(list.length < items.length ? { truncated: true } : {}) };
}

describe("fitList", () => {
  it("drops the same oldest items as re-measuring after every drop", () => {
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let run = 0; run < 200; run++) {
      const n = Math.floor(rand() * 40);
      const items = Array.from({ length: n }, (_, i) => ({ i, text: "é✓x".repeat(Math.floor(rand() * 60)), u: rand() < 0.2 ? undefined : 1 }));
      const extra = rand() < 0.5 ? { total: n, more: rand() < 0.5 } : {};
      const max = Math.floor(rand() * 4000);
      expect(fitList(items, extra, max)).toEqual(reference(items, extra, max));
    }
  });

  it("keeps the newest item even when it alone is too big, and marks the cut", () => {
    const out = fitList(["a".repeat(50), "b".repeat(50)], {}, 10);
    expect(out).toEqual({ items: ["b".repeat(50)], truncated: true });
    expect(fitList([1, 2], { total: 2 }, 1_000)).toEqual({ items: [1, 2], total: 2 });
  });
});
