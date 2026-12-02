// Bits spent past their budgets (Dec 2026: "Harry" and "Trader Boy", ~12 model calls and ~60 cSats
// an hourly run on a 100 cSats a day bit). A run has its own budget, a call whose reply carries no
// cost counts its ceiling (never 0), a stopped cloud run's spend counts toward the day, and a
// desktop bit's cloud shadow gets only what the desktop left of the day.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BotManager, DEFAULT_BUDGET_CSATS_PER_DAY, MIN_RUN_BUDGET_CSATS, botComputeChat, runBudgetCSats, type BotRunner } from "../../src/apps/ide/bots.js";
import type { NetworkDeps } from "../../src/apps/ide/network-inference.js";
import { networkBackend } from "../../src/inference-api/backends.js";
import type { ChatPiece } from "../../src/inference-api/types.js";
import { shadowDayBudget } from "../../src/portal/cloud-failover/service.js";
import { MemoryCloudBotStore } from "../helpers/cloud-bot-memory-store.js";

const dir = () => mkdtempSync(join(tmpdir(), "bits-budget-"));
let managers: BotManager[] = [];
afterEach(async () => {
  for (const m of managers) await m.shutdown();
  managers = [];
});
function manager(runner: BotRunner) {
  const m = new BotManager({ runner, file: join(dir(), "bots.json") });
  managers.push(m);
  return m;
}
const collect = async <T>(it: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
};

describe("a desktop bit's run budget", () => {
  it("is a quarter of the day, at least 25 cSats, never more than the day", () => {
    expect(runBudgetCSats(null)).toBeNull();
    expect(runBudgetCSats(DEFAULT_BUDGET_CSATS_PER_DAY)).toBe(25);
    expect(runBudgetCSats(10)).toBe(10);
    expect(runBudgetCSats(40)).toBe(MIN_RUN_BUDGET_CSATS);
    expect(runBudgetCSats(1000)).toBe(250);
  });

  it("stops an hourly run of a dozen calls at 25 cSats on the default 100 a day, and the next run may still go", async () => {
    const allowances: Array<number | undefined> = [];
    let calls = 0;
    // The owner's run: a dozen ~5 cSat model calls in a row.
    const runner: BotRunner = async (ctx) => {
      const chat = botComputeChat(ctx, (_policy, plan) => async function* () {
        calls++;
        allowances.push(plan().allowanceCSats);
        yield { delta: "step" };
        yield { done: true, cSatsSpent: 5.2 };
      });
      for (let i = 0; i < 12 && !ctx.isCancelled(); i++) await chat({ messages: [{ role: "user", content: "go" }] }).catch(() => undefined);
    };
    const m = manager(runner);
    const bot = m.create({ name: "Harry", projectRoot: dir() });
    expect(bot.budgetCSatsPerDay).toBe(100);
    m.runNow(bot.id);
    await m.idle(bot.id);
    const [run] = m.history(bot.id);
    expect(run.status).toBe("budget");
    expect(run.summary).toMatch(/this run's budget \(25 cSats\)/);
    // Five calls reach 26 cSats; nothing after the run's budget is spent.
    expect(calls).toBe(5);
    expect(run.cSats).toBeCloseTo(26, 6);
    // Each call's ceiling is what the run has left, not the whole day.
    expect(allowances[0]).toBe(25);
    expect(allowances[4]).toBeCloseTo(25 - 4 * 5.2, 6);
    // The day isn't spent: another run may start.
    expect(m.runNow(bot.id).started).toBe(true);
    await m.idle(bot.id);
  });
});

describe("a desktop bit's budget day", () => {
  it("is the UTC day, like cloud bits'", async () => {
    let clock = Date.UTC(2026, 11, 1, 23, 0);
    const runner: BotRunner = async (ctx) => {
      ctx.sendEvent({ type: "usage", cSats: 12, where: "network" });
    };
    const m = new BotManager({ runner, file: join(dir(), "bots.json"), now: () => clock });
    managers.push(m);
    const bot = m.create({ name: "Harry", projectRoot: dir(), budgetCSatsPerDay: 10 });
    m.runNow(bot.id);
    await m.idle(bot.id);
    // Still the same UTC day (whatever the local clock says): spent.
    clock = Date.UTC(2026, 11, 1, 23, 59);
    expect(m.runNow(bot.id)).toEqual({ started: false, reason: "budget" });
    // The next UTC day: a fresh budget.
    clock = Date.UTC(2026, 11, 2, 0, 1);
    expect(m.runNow(bot.id).started).toBe(true);
    await m.idle(bot.id);
  });
});

describe("a network call whose reply carries no cost", () => {
  const deps = (done: Record<string, unknown>): NetworkDeps => ({
    forwarder: "",
    token: () => "",
    agentId: "acct-1",
    transport: async (_m, path) => (path === "/inference/submit" ? { status: 200, json: { taskId: "t", subtaskId: "s" } } : { status: 200, json: { chunks: ["hi"], next: 1, done: true, ...done } }),
  });

  it("counts its price ceiling (the most its reserve can be), not 0", async () => {
    const named = await collect(networkBackend(deps({}), { model: "deepseek-v4.1-flash", computeClass: "any", routing: { maxCSats: 19.5 } })({ messages: [{ role: "user", content: "x" }] }));
    expect(named.at(-1)).toMatchObject({ done: true, cSatsSpent: 19.5 });
    const auto = await collect(networkBackend(deps({}), { model: "auto", routing: { job: "agentic", needsTools: true, maxCSats: 12 } })({ messages: [{ role: "user", content: "x" }] }));
    expect(auto.at(-1)).toMatchObject({ done: true, cSatsSpent: 12 });
  });

  it("keeps the coordinator's cost when it has one, and reports none without a ceiling", async () => {
    const priced = await collect(networkBackend(deps({ creditsSpent: 3.236 }), { model: "auto", routing: { maxCSats: 19.5 } })({ messages: [{ role: "user", content: "x" }] }));
    expect(priced.at(-1)).toMatchObject({ done: true, cSatsSpent: 3.236 });
    const free = await collect(networkBackend(deps({}), { model: "qwen2.5-coder:7b" })({ messages: [{ role: "user", content: "x" }] }));
    expect((free.at(-1) as Extract<ChatPiece, { done: true }>).cSatsSpent).toBeUndefined();
  });
});

describe("a cloud bit's day", () => {
  it("counts a stopped (cancelled) run's spend, but not the run", async () => {
    const store = new MemoryCloudBotStore();
    const base = { botId: "b1", userId: "u1", trigger: "schedule" } as const;
    store.runs.push({ ...base, id: "r1", status: "done", cSats: 20, createdAtMs: 1_000 } as never, { ...base, id: "r2", status: "cancelled", cSats: 60, createdAtMs: 2_000 } as never);
    expect(await store.usageSince("b1", 0)).toEqual({ cSats: 80, ownRuns: 1, runs: 1 });
  });
});

describe("a desktop bit's cloud shadow", () => {
  it("gets what the desktop left of its day, never more than the cloud default", () => {
    expect(shadowDayBudget({ budgetCSatsPerDay: 100, spentTodayCSats: 0 })).toBe(100);
    expect(shadowDayBudget({ budgetCSatsPerDay: 100, spentTodayCSats: 70 })).toBe(30);
    expect(shadowDayBudget({ budgetCSatsPerDay: 50, spentTodayCSats: 10 })).toBe(40);
    expect(shadowDayBudget({ budgetCSatsPerDay: null, spentTodayCSats: 0 })).toBe(100);
    // Spent: the smallest positive budget, which the runner treats as spent.
    expect(shadowDayBudget({ budgetCSatsPerDay: 100, spentTodayCSats: 130 })).toBe(0.001);
  });
});
