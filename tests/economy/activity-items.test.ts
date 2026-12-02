import { describe, expect, it } from "vitest";
import { activityItems, routingWhy, spendByCategory, IN_PROGRESS_MAX_MS, type LedgerRow } from "../../src/economy/activity-items.js";
import type { UsageRecord } from "../../src/economy/usage.js";
import { paidWebUsageRecord } from "../../src/web-tool/basis.js";

/*
 * The Wallet's Activity, one row per thing (docs/wallet-activity.md): a model call's set-aside and its
 * return fold into one net cost with what spent it; host-side rows never get a buyer's details.
 */

const NOW = Date.UTC(2026, 10, 30, 21, 40);
const row = (r: Partial<LedgerRow> & Pick<LedgerRow, "type" | "credits" | "reason">, atMs = NOW - 60_000): LedgerRow => ({ timestampMs: atMs, ...r });
const usage = (u: Partial<UsageRecord> & { id: string }): UsageRecord => ({ accountId: "acct-a", atMs: NOW - 60_000, kind: "inference", placement: "network", ok: true, durationMs: 4_200, costMsat: 9_421, ...u });

describe("activityItems", () => {
  it("folds a model call's set-aside and its return into one net row with its details", () => {
    const history = [
      row({ txId: "t1", type: "spend", credits: 36.449, reason: "inference_reserve", relatedTaskId: "inf-1" }, NOW - 60_000),
      row({ txId: "t2", type: "earn", credits: 27.028, reason: "task_submit_refund:inf-1" }, NOW - 50_000),
    ];
    const u = usage({
      id: "inf-1", model: "qwen3.5:27b", computeClass: "gpu", promptTokens: 1200, outputTokens: 300, cachedPromptTokens: 900, basis: "tokens",
      where: { label: "lin-•••3f2a", own: false, hardware: "GPU (gpu.24)", region: "ord", city: "Chicago" },
      origin: { kind: "chat", id: "c-1", title: "BTIG proposal" },
    });
    const [item, ...rest] = activityItems({ history, usage: [u], nowMs: NOW });
    expect(rest).toHaveLength(0);
    expect(item).toMatchObject({
      kind: "model_call", type: "spend", cSats: 9.421, setAsideCSats: 36.449, returnedCSats: 27.028, rows: 2, taskId: "inf-1",
      model: "qwen3.5:27b", computeClass: "gpu", promptTokens: 1200, outputTokens: 300, cachedPromptTokens: 900, basis: "tokens", durationMs: 4200,
      origin: { kind: "chat", title: "BTIG proposal" }, where: { label: "lin-•••3f2a", city: "Chicago" },
    });
    expect(item.status).toBeUndefined();
  });

  it("adds overflow taken at settle, and shows a young call with no return as in progress", () => {
    const history = [
      row({ type: "spend", credits: 10, reason: "inference_reserve", relatedTaskId: "inf-2" }, NOW - 120_000),
      row({ type: "spend", credits: 2.5, reason: "inference_reserve", relatedTaskId: "inf-2" }, NOW - 100_000),
      row({ type: "spend", credits: 5, reason: "inference_reserve", relatedTaskId: "inf-3" }, NOW - 5_000),
      row({ type: "spend", credits: 7, reason: "inference_reserve", relatedTaskId: "inf-old" }, NOW - IN_PROGRESS_MAX_MS - 1),
    ];
    const items = activityItems({ history, usage: [usage({ id: "inf-2" })], nowMs: NOW });
    expect(items.find((i) => i.taskId === "inf-2")).toMatchObject({ cSats: 12.5, setAsideCSats: 10, extraCSats: 2.5 });
    expect(items.find((i) => i.taskId === "inf-3")).toMatchObject({ status: "in_progress", setAsideCSats: 5 });
    // Its whole set-aside was used (no return row), long ago: done, not "in progress" forever.
    expect(items.find((i) => i.taskId === "inf-old")?.status).toBeUndefined();
  });

  it("a code job is a code_job; a failed call says so", () => {
    const history = [row({ type: "spend", credits: 4, reason: "task_reserve", relatedTaskId: "job-1" }), row({ type: "earn", credits: 4, reason: "task_submit_refund:job-1" })];
    const items = activityItems({ history, usage: [usage({ id: "job-1", kind: "job", ok: false })], nowMs: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "code_job", cSats: 0, failed: true });
  });

  it("names web searches and page reads, with what spent them (by the debit's tx id)", () => {
    const rec = paidWebUsageRecord("acct-a", { tool: "web_search", cSats: 0.5, ledgerTxId: "debit-abc", origin: { kind: "chat", id: "c-1", title: "BTIG proposal" } }, NOW);
    const history = [
      row({ txId: "debit-abc", type: "spend", credits: 0.5, reason: "tool:web_search" }),
      row({ txId: "debit-def", type: "spend", credits: 0.2, reason: "tool:read_page" }),
    ];
    const items = activityItems({ history, usage: [rec], nowMs: NOW });
    expect(items.find((i) => i.kind === "web_search")).toMatchObject({ cSats: 0.5, origin: { title: "BTIG proposal" } });
    expect(items.find((i) => i.kind === "page_read")?.origin).toBeUndefined();
  });

  it("one cloud workspace item per workspace and day", () => {
    const day1 = Date.UTC(2026, 10, 29, 10);
    const history = [
      row({ type: "spend", credits: 4, reason: "cloud_workspace", relatedTaskId: "ws-1" }, day1),
      row({ type: "spend", credits: 4, reason: "cloud_workspace", relatedTaskId: "ws-1" }, day1 + 300_000),
      row({ type: "spend", credits: 2, reason: "cloud_workspace", relatedTaskId: "ws-1" }, NOW - 1000),
    ];
    const items = activityItems({ history, usage: [], nowMs: NOW });
    expect(items.map((i) => [i.kind, i.cSats, i.rows])).toEqual([["cloud_workspace", 2, 1], ["cloud_workspace", 8, 2]]);
  });

  it("privacy: an earnings row of a task is never given a usage record's details", () => {
    // The account ran someone's call (earn row on task inf-9) and, by chance, holds a record keyed the same.
    const history = [row({ type: "earn", credits: 3, reason: "compute_contribution", relatedTaskId: "inf-9" }), row({ type: "earn", credits: 0.1, reason: "routing_fee:inf-9", relatedTaskId: "inf-9" })];
    const items = activityItems({ history, usage: [usage({ id: "inf-9", origin: { kind: "chat", title: "Someone's chat" }, model: "m" })], nowMs: NOW, coordinatorFor: () => "seed.example" });
    expect(items).toHaveLength(2);
    for (const i of items) {
      expect(i.kind).toBe("entry");
      expect(i.origin).toBeUndefined();
      expect(i.model).toBeUndefined();
    }
    expect(items.find((i) => i.reason.startsWith("routing_fee"))?.coordinator).toBe("seed.example");
  });

  it("leaves plan draws and returns out, keeps plan grants with their bucket", () => {
    const history = [
      row({ type: "spend", credits: 5, reason: "plan_draw:inf-1" }),
      row({ type: "earn", credits: 5, reason: "plan_return:inf-1" }),
      row({ type: "earn", credits: 100, reason: "plan_grant:k1", bucket: "plan", expiresAtMs: NOW + 1 }),
    ];
    const items = activityItems({ history, usage: [], nowMs: NOW });
    expect(items).toEqual([expect.objectContaining({ reason: "plan_grant:k1", bucket: "plan", expiresAtMs: NOW + 1 })]);
  });

  it("is newest first and limited", () => {
    const history = Array.from({ length: 60 }, (_, i) => row({ txId: `p${i}`, type: "earn", credits: 1, reason: "credit_purchase" }, NOW - i * 1000));
    const items = activityItems({ history, usage: [], nowMs: NOW, limit: 40 });
    expect(items).toHaveLength(40);
    expect(items[0].atMs).toBe(NOW);
  });
});

describe("spendByCategory", () => {
  it("splits a period's net spend by class, cloud workspace time and web tools", () => {
    const since = NOW - 86_400_000;
    const history = [
      row({ type: "spend", credits: 30, reason: "inference_reserve", relatedTaskId: "a" }),
      row({ type: "earn", credits: 20, reason: "task_submit_refund:a" }),
      row({ type: "spend", credits: 6, reason: "inference_reserve", relatedTaskId: "b" }),
      row({ type: "earn", credits: 1, reason: "task_submit_refund:b" }),
      row({ type: "spend", credits: 4, reason: "cloud_workspace", relatedTaskId: "ws" }),
      row({ txId: "w1", type: "spend", credits: 0.5, reason: "tool:web_search" }),
      row({ type: "spend", credits: 10, reason: "compute_reservation", relatedTaskId: "res-1" }),
      row({ type: "earn", credits: 6, reason: "reservation_refund:res-1" }),
      // Before the period: not counted.
      row({ type: "spend", credits: 99, reason: "inference_reserve", relatedTaskId: "old" }, since - 3_600_000),
      row({ type: "earn", credits: 1, reason: "credit_purchase" }),
    ];
    const u = [usage({ id: "a", computeClass: "gpu" }), usage({ id: "b", computeClass: "apple" }), usage({ id: "usage-res-1", kind: "reservation", computeClass: "cpu" }), usage({ id: "old", computeClass: "gpu" })];
    const b = spendByCategory({ history, usage: u, sinceMs: since, nowMs: NOW });
    expect(b.totalCSats).toBe(23.5);
    expect(b.categories.map((c) => [c.key, c.cSats])).toEqual([["gpu", 10], ["apple", 5], ["cpu", 4], ["workspace", 4], ["web", 0.5]]);
    expect(b.categories[0].pct).toBe(42.6);
  });

  it("is empty with nothing spent", () => {
    expect(spendByCategory({ history: [], usage: [], sinceMs: 0, nowMs: NOW })).toMatchObject({ totalCSats: 0, categories: [] });
  });
});

describe("routingWhy", () => {
  it("says an Auto routing line in a few words", () => {
    const long = "routed to deepseek-v4.1-flash on cloud because agentic · complexity high (0.55): plan, prove, ~17416 prompt tokens · client hint · complex: session affinity: prompt cached on last turn's machine (wait 1 s < re-read 9 s elsewhere) (cloud overflow: no machine ≥ 14B has a free slot that finishes within 120.0 s)";
    expect(routingWhy(long)).toBe("Picked for agent work; no machine free");
    expect(routingWhy("routed to qwen3.5:9b on gpu because chat · complexity low (0.1) · simple: fastest that fits (est. 2 s vs 5 s)")).toBe("Picked for chat; fastest");
    expect(routingWhy("re-placed: nobody picked it up within 30 s")).toBe("Moved; no machine picked it up");
    expect(routingWhy("something new")).toBe("Picked automatically");
  });

  it("is on the item next to the full line", () => {
    const history = [row({ txId: "t1", type: "spend", credits: 2, reason: "inference_reserve", relatedTaskId: "inf-r" })];
    const [item] = activityItems({ history, usage: [usage({ id: "inf-r", routing: "routed to x on gpu because chat · complexity low (0.1) · simple: cheapest that fits (est. 1 vs 2 cSats)" })], nowMs: NOW });
    expect(item).toMatchObject({ routingWhy: "Picked for chat; cheapest" });
    expect(item!.routing).toContain("cheapest that fits");
  });
});
