import { describe, expect, it } from "vitest";
import {
  activityList, categoryLabel, chatSpendFields, foldRuns, groupByOrigin, runAmount, runDetails, runSecondary, runTitle, groupLine, hoursText, itemAmount, itemDetails, itemSecondary, itemTitle,
  originName, parsePlanState, planCard, planCoverage, usagePeriodStart, type ActivityItem,
} from "../src/lib/wallet-activity";

const call = (over: Partial<ActivityItem> = {}): ActivityItem => ({
  id: "task:t1", kind: "model_call", type: "spend", cSats: 9.421, reason: "inference_reserve", atMs: 1_000, rows: 2, taskId: "t1",
  setAsideCSats: 36.449, returnedCSats: 27.028,
  origin: { kind: "chat", id: "c1", title: "BTIG proposal" }, model: "qwen3.5:27b", computeClass: "gpu",
  where: { label: "lin-•••3f2a", own: false, region: "ord", city: "Chicago" }, promptTokens: 1200, outputTokens: 340, cachedPromptTokens: 800,
  durationMs: 4200, basis: "tokens", ...over,
});

describe("Activity rows", () => {
  it("one row per model call with its net cost and a short line", () => {
    const it0 = call();
    expect(itemTitle(it0)).toBe("Model call");
    expect(itemAmount(it0)).toBe("−9.421");
    expect(itemSecondary(it0)).toBe("BTIG proposal · qwen3.5:27b · GPU");
  });

  it("a running call shows what it set aside", () => {
    expect(itemAmount(call({ status: "in_progress", cSats: 36.449, returnedCSats: undefined }))).toBe("in progress (set aside 36.449)");
  });

  it("names web tools and their refunds", () => {
    expect(itemTitle(call({ kind: "web_search" }))).toBe("Web search");
    expect(itemTitle(call({ kind: "page_read" }))).toBe("Page read");
    expect(itemTitle(call({ kind: "entry", reason: "tool:web_search_refund", type: "earn" }))).toBe("Web search refunded");
  });

  it("details: set aside / returned, where, tokens with cached, basis", () => {
    const d = Object.fromEntries(itemDetails(call()));
    expect(d["Used by"]).toBe("BTIG proposal");
    expect(d["Kind"]).toBe("Chat");
    expect(d["Ran on"]).toBe("lin-•••3f2a · Chicago");
    expect(d["Compute"]).toBe("GPU");
    expect(d["Tokens"]).toBe("1,200 in · 340 out · 800 cached");
    expect(d["Priced"]).toBe("by tokens");
    expect(d["Set aside"]).toBe("36.449 cSats");
    expect(d["Returned"]).toBe("27.028 cSats");
  });

  it("your own machine is named as yours", () => {
    expect(itemSecondary(call({ where: { label: "your machine (Mac)", own: true } }))).toContain("your machine");
  });

  it("an encrypted chat never shows a title", () => {
    expect(originName({ kind: "chat", id: "c1", encrypted: true, title: "leak" })).toBe("Encrypted chat");
    expect(originName({ kind: "helper", encrypted: true, title: "fix tests", parentTitle: "leak" })).toBe("Helper of Encrypted chat");
  });

  it("helpers name their session; Code never names a machine", () => {
    expect(originName({ kind: "helper", title: "Fix the tests", parentTitle: "Refactor" })).toBe("Fix the tests · Helper of Refactor");
    expect(originName({ kind: "code", machine: "Cody's Mac" })).toBe("Code");
    expect(originName({ kind: "code", title: "Refactor", machine: "Cody's Mac" })).toBe("Refactor");
    expect(originName({ kind: "api", title: "ci" })).toBe("API key ci");
  });

  it("falls back to the older ledger rows", () => {
    const list = activityList(null, [{ type: "spend", cSats: -0.5, reason: "tool:web_search", atMs: 5 }]);
    expect(list).toHaveLength(1);
    expect(list[0]!.cSats).toBe(0.5);
    expect(activityList([call()], [])).toHaveLength(1);
  });
});

describe("Detail rows", () => {
  it("the same rows and order as the web and iPhone", () => {
    expect(itemDetails(call()).map(([k]) => k)).toEqual(["Used by", "Kind", "Model", "Compute", "Ran on", "Tokens", "Time", "Priced", "Set aside", "Returned"]);
  });

  it("a cloud call says its hardware once; Auto in a few words", () => {
    const d = Object.fromEntries(itemDetails(call({ computeClass: "cloud", where: { label: "cld-•••1a", own: false, hardware: "Cloud (hosted API) (cloud)" }, routing: "routed to x on cloud because agentic · …", routingWhy: "Picked for agent work; no machine free" })));
    expect(d["Compute"]).toBe("Cloud (hosted API)");
    expect(d["Auto"]).toBe("Picked for agent work; no machine free");
    expect(Object.fromEntries(itemDetails(call({ where: { label: "x", own: false, hardware: "Datacenter GPU (gpu.dc40)" } })))["Compute"]).toBe("Datacenter GPU (gpu.dc40)");
    expect(Object.fromEntries(itemDetails(call({ routing: "routed to x" })))["Auto"]).toBe("Picked automatically");
  });
});

describe("Runs", () => {
  const bit = (i: number, over: Partial<ActivityItem> = {}) => call({ id: `b${i}`, cSats: 1.5, atMs: 100_000 - i * 5_000, model: "deepseek-v4", origin: { kind: "bit", id: "bit-h", title: "Harry" }, ...over });

  it("folds a Bit run's calls into one row: sum, first call's time, the calls inside", () => {
    const rows = foldRuns([bit(0), call({ atMs: 50 }), bit(1), bit(2), bit(3, { atMs: -200_000 })]);
    expect(rows).toHaveLength(3);
    const r = (rows[0] as { run: Parameters<typeof runTitle>[0] }).run;
    expect(runTitle(r)).toBe("Harry");
    expect(runSecondary(r)).toBe("3 model calls · deepseek-v4 · Bit");
    expect(runAmount(r)).toBe("−4.5");
    expect(rows[0]!.atMs).toBe(90_000);
    expect(r.items.map((i) => i.id)).toEqual(["b0", "b1", "b2"]);
    expect(runDetails(r).map(([k]) => k)).toEqual(["Calls", "Tokens", "Set aside", "Returned", "Net"]);
    expect("item" in rows[2]! && rows[2].item.id).toBe("b3");
  });

  it("a lone call, a running call and an earning stay their own rows", () => {
    const rows = foldRuns([bit(0, { status: "in_progress" }), bit(1), bit(2, { type: "earn" })]);
    expect(rows.every((r) => "item" in r)).toBe(true);
  });
});

describe("Group by chat", () => {
  it("adds up a chat's calls in the period", () => {
    const items = [call({ id: "a", atMs: 3_000 }), call({ id: "b", atMs: 2_000, cSats: 1 }), call({ id: "c", atMs: 1_500, origin: { kind: "bit", id: "b1", title: "Nightly" } }), call({ id: "old", atMs: 10 })];
    const g = groupByOrigin(items, 1_000);
    expect(g).toHaveLength(2);
    expect(groupLine(g[0]!)).toBe("BTIG proposal · 2 calls · 10.421 cSats");
    expect(g[1]!.label).toBe("Nightly");
  });
});

describe("Usage and plan budget", () => {
  it("category labels", () => {
    expect(categoryLabel("gpu.dc")).toBe("Datacenter GPU");
    expect(categoryLabel("workspace")).toBe("Cloud workspace time");
    expect(categoryLabel("web")).toBe("Web tools");
    expect(categoryLabel("apple")).toBe("Apple silicon");
  });

  it("plan cSats left as hours per class and workspace hours", () => {
    const cov = planCoverage(36_000, { cpu: { cSatsPerSecondBaseTier: 0.01 }, gpu: { cSatsPerSecondBaseTier: 0.1 }, apple: { cSatsPerSecondBaseTier: 0.05 } }, 48);
    expect(cov.map((c) => c.key)).toEqual(["cpu", "gpu", "apple", "workspace"]);
    expect(cov[0]!.hours).toBeCloseTo(1000);
    expect(cov[1]!.hours).toBeCloseTo(100);
    expect(cov[3]!.hours).toBeCloseTo(750);
    expect(hoursText(1.25)).toBe("≈ 1.3 h");
    expect(planCoverage(0, {}, 48)).toEqual([]);
  });

  it("the period is the plan's when there is one, else this month", () => {
    const now = new Date(2026, 10, 30, 12).getTime();
    expect(usagePeriodStart(null, now)).toEqual({ sinceMs: new Date(2026, 10, 1).getTime(), label: "This month" });
    const end = new Date(2026, 11, 10).getTime();
    expect(usagePeriodStart({ tier: "pro", termEndMs: end }, now)).toEqual({ sinceMs: new Date(2026, 10, 10).getTime(), label: "This plan period" });
    expect(usagePeriodStart({ tier: "free", termEndMs: end }, now).label).toBe("This month");
  });
});

describe("chat turn fields", () => {
  it("sends the title, or only that the chat is encrypted", () => {
    expect(chatSpendFields("BTIG proposal", false)).toEqual({ chatTitle: "BTIG proposal" });
    expect(chatSpendFields("BTIG proposal", true)).toEqual({ chatEncrypted: true });
    expect(chatSpendFields("New chat", false)).toEqual({});
    expect(chatSpendFields("x".repeat(200), false).chatTitle).toHaveLength(80);
  });
});

describe("Plan card (docs/plans-design.md step 5)", () => {
  const END = Date.UTC(2026, 11, 31);
  const api = {
    enabled: true,
    current: { tier: "pro", label: "Pro", cycle: "monthly", termEndMs: END, inGrace: false, graceEndsMs: null, autoRenew: true, pendingChange: null, next: null },
    allowance: { planCSats: 30_000, boughtCSats: 5, nextPlanExpiry: null, monthCSats: 35_372, monthEndMs: END },
    notice: null,
  };
  it("reads the Plans API answer, tolerating older portals", () => {
    const p = parsePlanState(api)!;
    expect(p).toMatchObject({ enabled: true, tier: "pro", label: "Pro", cycle: "monthly", termEndMs: END, autoRenew: true, allowance: { planCSats: 30_000, monthCSats: 35_372, monthEndMs: END } });
    expect(parsePlanState({ current: { tier: "free", termEndMs: null } })).toMatchObject({ tier: "free", cycle: null, allowance: null, autoRenew: false });
    expect(parsePlanState({})).toBeNull();
    expect(parsePlanState(null)).toBeNull();
  });
  it("tier, cycle, renewal date, auto-renew, allowance used and left", () => {
    const c = planCard(parsePlanState(api)!);
    expect(c.title).toBe("Pro · monthly");
    expect(c.dateLine).toBe("Renews on 2026-12-31");
    expect(c.autoRenew).toBe(true);
    expect(c.allowance).toMatchObject({ usedCSats: 5_372, leftCSats: 30_000, monthCSats: 35_372, resetsOn: "2026-12-31" });
  });
  it("rollover is spent first, so this month's allowance is untouched while it lasts", () => {
    const c = planCard(parsePlanState({ ...api, allowance: { ...api.allowance, planCSats: 50_000 } })!);
    expect(c.allowance).toMatchObject({ usedCSats: 0, leftCSats: 35_372 });
  });
  it("ends without auto-renew, grace, a change at the renewal, Free", () => {
    const off = parsePlanState({ ...api, current: { ...api.current, autoRenew: false, cycle: "annual" } })!;
    expect(planCard(off)).toMatchObject({ title: "Pro · annual", dateLine: "Ends on 2026-12-31", autoRenew: false });
    const grace = parsePlanState({ ...api, current: { ...api.current, inGrace: true, graceEndsMs: Date.UTC(2027, 0, 3) } })!;
    expect(planCard(grace).dateLine).toBe("Ended; renew by 2027-01-03");
    const change = parsePlanState({ ...api, current: { ...api.current, pendingChange: { tier: "free", cycle: "monthly" } } })!;
    expect(planCard(change)).toMatchObject({ dateLine: "Ends on 2026-12-31", changeLine: "Changes to Free at the renewal" });
    const free = planCard(parsePlanState({ enabled: true, current: { tier: "free", label: "Free", termEndMs: null }, allowance: { planCSats: 0 } })!);
    expect(free).toEqual({ title: "Free", dateLine: null, autoRenew: null, allowance: null, changeLine: null });
  });
});
