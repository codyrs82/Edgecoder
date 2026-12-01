import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { FALLBACK_NOTE } from "../../src/inference-api/auto-route.js";
import { BOT_AGENT_MIN_PARAMS_B, BotManager, DEFAULT_BOT_COMPUTE, botSystemPrompt, orientation, toolsLine, type BotConfig, MAX_REPLY_TEXT, REPLY_TRIMMED, agentBotRunner, botComputeChat, nextRunAt, parseSchedule, registerBotRoutes, summarize, type BotRunContext, type BotRunner } from "../../src/apps/ide/bots.js";
import type { ChatFn } from "../../src/apps/ide/agent-loop.js";
import { BIT_AVATAR_IDS } from "../../src/common/bit-avatars.js";

const dir = () => mkdtempSync(join(tmpdir(), "bots-"));
const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
let managers: BotManager[] = [];
afterEach(async () => {
  for (const m of managers) await m.shutdown();
  managers = [];
});
function manager(runner: BotRunner, opts: { file?: string; now?: () => number } = {}) {
  const m = new BotManager({ runner, file: opts.file ?? join(dir(), "bots.json"), now: opts.now });
  managers.push(m);
  return m;
}
/** A runner the test drives: each run waits until released. */
function gatedRunner() {
  const calls: BotRunContext[] = [];
  const gates: Array<() => void> = [];
  const runner: BotRunner = (ctx) =>
    new Promise<void>((resolve) => {
      calls.push(ctx);
      ctx.sendEvent({ type: "text", content: `Run ${calls.length} done.` });
      gates.push(resolve);
    });
  return { calls, runner, release: () => gates.shift()?.() };
}

describe("bot schedules", () => {
  it("parses intervals, daily times and cron", () => {
    expect(parseSchedule("")).toBeNull();
    expect(parseSchedule("manual")).toBeNull();
    expect(parseSchedule("every 30 minutes")).toEqual({ kind: "every", ms: 30 * 60_000 });
    expect(parseSchedule("Every 2 Hours")).toEqual({ kind: "every", ms: 2 * 3_600_000 });
    expect(parseSchedule("every hour")).toEqual({ kind: "every", ms: 3_600_000 });
    expect(parseSchedule("hourly")).toEqual({ kind: "every", ms: 3_600_000 });
    expect(parseSchedule("daily at 09:30")).toEqual({ kind: "daily", hour: 9, minute: 30 });
    expect(parseSchedule("daily at 5pm")).toEqual({ kind: "daily", hour: 17, minute: 0 });
    expect(parseSchedule("0 9 * * 1-5")?.kind).toBe("cron");
    expect(() => parseSchedule("every 1 minute")).toThrow(/at most every 5 minutes/);
    expect(() => parseSchedule("daily at 25:00")).toThrow();
    expect(() => parseSchedule("61 * * * *")).toThrow(/out of range/);
    expect(() => parseSchedule("sometimes")).toThrow(/isn't a schedule/);
  });

  it("finds the next run", () => {
    const from = at(2026, 11, 2, 10, 15); // a Monday
    expect(nextRunAt(parseSchedule("every 30 minutes")!, from)).toBe(from + 30 * 60_000);
    expect(nextRunAt(parseSchedule("daily at 09:00")!, from)).toBe(at(2026, 11, 3, 9, 0));
    expect(nextRunAt(parseSchedule("daily at 11:00")!, from)).toBe(at(2026, 11, 2, 11, 0));
    expect(nextRunAt(parseSchedule("*/15 * * * *")!, from)).toBe(at(2026, 11, 2, 10, 30));
    expect(nextRunAt(parseSchedule("0 9 * * 1-5")!, from)).toBe(at(2026, 11, 3, 9, 0));
    // Friday evening -> Monday 09:00
    expect(nextRunAt(parseSchedule("0 9 * * 1-5")!, at(2026, 11, 6, 18, 0))).toBe(at(2026, 11, 9, 9, 0));
    expect(nextRunAt(parseSchedule("0 0 1 1 *")!, from)).toBe(at(2027, 1, 1, 0, 0));
    expect(nextRunAt(parseSchedule("0 0 30 2 *")!, from)).toBeNull();
  });

  it("summarizes a run by its last paragraph", () => {
    expect(summarize("Looked around.\n\nFixed the  failing test in\nsrc/a.ts.")).toBe("Fixed the failing test in src/a.ts.");
    expect(summarize("x".repeat(300))).toHaveLength(238);
    // A failed call's "(Files used so far …)" note is not the summary: the error before it is.
    expect(summarize("Error contacting model: timed out\n\n(Files used so far (exact paths, use these): src/a.ts.)")).toBe("Error contacting model: timed out");
    // A model that wrote its tool call as text: never show the JSON.
    expect(summarize('{"name": "git_status", "arguments": {}}')).toBe("Ran git status");
    expect(summarize('```json\n{"name": "read_file", "arguments": {"path": "a.ts"}}\n```\n\n{"name": "git_diff", "argu')).toBe("Ran read file, git diff");
    expect(summarize('Checked the tree.\n\n{"name": "git_status", "arguments": {}}')).toBe("Checked the tree.");
    expect(summarize("{not a tool call}")).toBe("{not a tool call}");
  });
});

describe("BotManager", () => {
  it("saves bots privately and loads them back, marking unfinished runs", async () => {
    const file = join(dir(), "bots.json");
    const g = gatedRunner();
    const m = manager(g.runner, { file });
    const bot = m.create({ name: "Harry", role: "Engineer", projectRoot: dir(), schedule: "every 30 minutes" });
    expect(bot.budgetCSatsPerDay).toBe(100);
    expect(bot.allowedTools).toContain("read_file");
    expect(bot.nextRunAtMs).toBeGreaterThan(Date.now());
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    m.remember(bot.id, "The tests live in tests/.");
    expect(m.memory(bot.id)).toMatch(/- \d{4}-\d\d-\d\d: The tests live in tests\/\./);
    if (process.platform !== "win32") expect(statSync(join(file, "..", "bots", bot.id, "memory.md")).mode & 0o777).toBe(0o600);
    expect(m.runNow(bot.id).started).toBe(true);
    // A second manager on the same file (the server restarted mid-run).
    const m2 = manager(gatedRunner().runner, { file });
    m2.load();
    expect(m2.list().map((b) => b.name)).toEqual(["Harry"]);
    expect(m2.history(bot.id)[0].status).toBe("interrupted");
    expect(JSON.parse(readFileSync(file, "utf8")).bots).toHaveLength(1);
    g.release();
  });

  it("never runs two runs of one bot at once, and queues messages", async () => {
    const g = gatedRunner();
    const m = manager(g.runner);
    const bot = m.create({ name: "B", projectRoot: dir() });
    expect(m.runNow(bot.id)).toMatchObject({ started: true });
    expect(m.runNow(bot.id)).toEqual({ started: false, reason: "busy" });
    expect(m.tick(Date.now() + 10 ** 9)).toEqual([]);
    expect(m.message(bot.id, "also check the README")).toEqual({ started: false, queued: true });
    expect(m.get(bot.id).status).toBe("running");
    expect(g.calls).toHaveLength(1);
    g.release();
    await new Promise((r) => setTimeout(r, 10));
    // The queued message started the next run, with the message in its context.
    expect(g.calls).toHaveLength(2);
    expect(g.calls[1].messages.at(-1)).toEqual({ role: "user", content: "also check the README" });
    g.release();
    await m.idle(bot.id);
    const runs = m.history(bot.id);
    expect(runs.map((r) => [r.trigger, r.status])).toEqual([["message", "done"], ["manual", "done"]]);
    expect(runs[1].summary).toBe("Run 1 done.");
    expect(m.messages(bot.id).map((x) => x.role)).toEqual(["event", "assistant", "user", "assistant"]);
  });

  it("runs on schedule, skips while paused", async () => {
    let now = at(2026, 11, 2, 8, 0);
    const g = gatedRunner();
    const m = manager(g.runner, { now: () => now });
    const bot = m.create({ name: "Daily", projectRoot: dir(), schedule: "daily at 09:00" });
    expect(bot.nextRunAtMs).toBe(at(2026, 11, 2, 9, 0));
    expect(m.tick(now)).toEqual([]);
    now = at(2026, 11, 2, 9, 0, );
    expect(m.tick(now)).toEqual([bot.id]);
    expect(m.get(bot.id).nextRunAtMs).toBe(at(2026, 11, 3, 9, 0));
    expect(g.calls[0].messages.at(-1)?.content).toMatch(/^\[Scheduled run/);
    expect(g.calls[0].systemAddition).toContain('You are "Daily"');
    g.release();
    await m.idle(bot.id);
    m.update(bot.id, { enabled: false });
    now = at(2026, 11, 3, 9, 1);
    expect(m.tick(now)).toEqual([]);
    expect(m.get(bot.id).status).toBe("paused");
  });

  it("stops a run when the day's budget is spent, and won't start another", async () => {
    const runner: BotRunner = async (ctx) => {
      for (let i = 0; i < 10 && !ctx.isCancelled(); i++) {
        ctx.sendEvent({ type: "usage", cSats: 4, where: "network (gpu)" });
        await new Promise((r) => setTimeout(r, 1));
      }
    };
    const m = manager(runner);
    const bot = m.create({ name: "Spender", projectRoot: dir(), budgetCSatsPerDay: 10 });
    m.runNow(bot.id);
    await m.idle(bot.id);
    const [run] = m.history(bot.id);
    expect(run.status).toBe("budget");
    expect(run.cSats).toBe(12);
    expect(run.where).toBe("network (gpu)");
    expect(m.get(bot.id).status).toBe("over_budget");
    expect(m.runNow(bot.id)).toEqual({ started: false, reason: "budget" });
    // Raising the budget lets it run again.
    m.update(bot.id, { budgetCSatsPerDay: 1000 });
    expect(m.runNow(bot.id).started).toBe(true);
    await m.idle(bot.id);
  });

  it("pauses for approval and resumes when answered", async () => {
    const approvals = new Map();
    const results: boolean[] = [];
    const runner: BotRunner = async (ctx) => {
      results.push(await ctx.waitForApproval("tc_1", "run_shell", { command: "npm test" }));
    };
    const m = new BotManager({ runner, file: join(dir(), "bots.json"), approvals });
    managers.push(m);
    const bot = m.create({ name: "A", projectRoot: dir() });
    m.runNow(bot.id);
    await new Promise((r) => setTimeout(r, 5));
    const v = m.get(bot.id);
    expect(v.status).toBe("needs_approval");
    expect(v.pending).toEqual([{ callId: "tc_1", tool: "run_shell", args: { command: "npm test" } }]);
    expect(approvals.get("tc_1")?.owner).toBe(`bot:${bot.id}`);
    expect(m.approve(bot.id, "nope", true)).toBe(false);
    expect(m.approve(bot.id, "tc_1", true)).toBe(true);
    await m.idle(bot.id);
    expect(results).toEqual([true]);
    expect(approvals.size).toBe(0);
    expect(m.history(bot.id)[0].status).toBe("done");
  });

  it("Allow for this run: the same kind runs without asking for the rest of the run, never in the next run", async () => {
    const results: Array<string | boolean> = [];
    let m!: BotManager;
    const runner: BotRunner = async (ctx) => {
      const v = ctx.decide!("run_shell", { command: "npm run build" });
      results.push(v.action === "ask" ? (v.session ?? "no offer") : v.action);
      if (v.action === "ask") results.push(await ctx.waitForApproval("tc_b", "run_shell", { command: "npm run build" }, { webGuard: false, allowSession: v.session }));
      results.push(ctx.decide!("run_shell", { command: "npm run build -- --prod" }).action);
      results.push(ctx.decide!("run_shell", { command: "npm run deploy" }).action);
    };
    m = new BotManager({ runner, file: join(dir(), "bots.json") });
    managers.push(m);
    const project = dir();
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "p", scripts: { build: "true", deploy: "true" } }));
    const bot = m.create({ name: "B", projectRoot: project, mode: "ask" } as Parameters<BotManager["create"]>[0]);
    m.runNow(bot.id);
    await new Promise((r) => setTimeout(r, 5));
    expect(m.get(bot.id).pending).toEqual([{ callId: "tc_b", tool: "run_shell", args: { command: "npm run build" }, allowRun: "npm run build commands" }]);
    expect(m.approve(bot.id, "tc_b", true, false, false, true)).toBe(true);
    await m.idle(bot.id);
    expect(results).toEqual(["npm run build commands", true, "run", "ask"]);
    // A new run starts with nothing allowed.
    results.length = 0;
    m.runNow(bot.id);
    await new Promise((r) => setTimeout(r, 5));
    expect(results[0]).toBe("npm run build commands");
    m.approve(bot.id, "tc_b", false);
    await m.idle(bot.id);
  });

  it("cancel rejects pending approvals and records the run as stopped", async () => {
    const results: boolean[] = [];
    const m = manager(async (ctx) => {
      results.push(await ctx.waitForApproval("tc_2", "git_push", {}));
    });
    const bot = m.create({ name: "C", projectRoot: dir() });
    m.runNow(bot.id);
    await new Promise((r) => setTimeout(r, 5));
    expect(m.cancel(bot.id)).toBe(true);
    await m.idle(bot.id);
    expect(results).toEqual([false]);
    expect(m.history(bot.id)[0].status).toBe("cancelled");
  });

  it("rejects bad input", () => {
    const m = manager(gatedRunner().runner);
    expect(() => m.create({ name: "X", projectRoot: "relative/path" })).toThrow(/absolute/);
    expect(() => m.create({ name: "X", projectRoot: join(dir(), "missing") })).toThrow(/No folder/);
    expect(() => m.create({ name: "X", projectRoot: dir(), schedule: "whenever" })).toThrow(/isn't a schedule/);
    expect(() => m.create({ name: "X", projectRoot: dir(), budgetCSatsPerDay: 0 })).toThrow(/budget/);
  });
});

describe("agentBotRunner", () => {
  it("runs the agent loop with the bot's tool policy and memory tool", async () => {
    const project = dir();
    writeFileSync(join(project, "notes.txt"), "hello\n");
    const replies: Array<Awaited<ReturnType<ChatFn>>> = [
      { content: "", toolCalls: [{ name: "read_file", arguments: { path: "notes.txt" } }] },
      { content: "", toolCalls: [{ name: "remember", arguments: { note: "notes.txt says hello" } }] },
      { content: "", toolCalls: [{ name: "run_shell", arguments: { command: "node scripts/tidy.js" } }] },
      { content: "", toolCalls: [{ name: "git_push", arguments: {} }] },
      { content: "Read the notes.\n\nAll good: notes.txt says hello.", toolCalls: [] },
    ];
    const seen: string[] = [];
    let system = "";
    const runner = agentBotRunner({
      chat: () => async (req, onDelta) => {
        system = req.messages[0].content;
        seen.push(...(req.tools ?? []).map((t) => t.function.name));
        const r = replies.shift()!;
        if (r.content) onDelta?.(r.content);
        return r;
      },
      execute: () => async (tool, args, opts) => {
        if (tool === "read_file") return { result: readFileSync(join(project, String(args.path)), "utf8") };
        return { result: `ran ${tool} approved=${opts.approved}` };
      },
      systemPrompt: async () => () => "BASE PROMPT",
    });
    const m = manager(runner);
    const bot = m.create({ name: "Harry", projectRoot: project, instructions: "Keep the notes tidy.", allowedTools: ["read_file", "run_shell"] });
    m.runNow(bot.id);
    await new Promise((r) => setTimeout(r, 20));
    // run_shell needs approval (not read-only, and the bot isn't in Auto): the run is paused.
    const v = m.get(bot.id);
    expect(v.status).toBe("needs_approval");
    expect(v.pending[0].tool).toBe("run_shell");
    m.approve(bot.id, v.pending[0].callId, true);
    await m.idle(bot.id);
    expect(system).toContain("BASE PROMPT");
    expect(system).toContain("Keep the notes tidy.");
    expect(new Set(seen)).toEqual(new Set(["read_file", "run_shell", "remember", "follow_up"]));
    expect(m.memory(bot.id)).toContain("notes.txt says hello");
    const [run] = m.history(bot.id);
    expect(run.status).toBe("done");
    expect(run.summary).toBe("All good: notes.txt says hello.");
    const reply = m.messages(bot.id).at(-1)!;
    const results = reply.events!.filter((e) => e.type === "tool_result" || e.type === "shell_output");
    expect(JSON.stringify(results)).toContain("hello");
    expect(JSON.stringify(results)).toContain("ran run_shell approved=true");
    // git_push isn't allowed for this bot: refused without running.
    expect(JSON.stringify(reply.events)).not.toContain("ran git_push");
  });
});

describe("bounded replies (the bot page froze rendering a huge one)", () => {
  it("keeps a streamed reply to its start and its latest part", async () => {
    const m = manager(async (ctx) => {
      ctx.sendEvent({ type: "text", content: "I'll start by checking the project." });
      // A small model writing whole files as text tool calls, token by token.
      for (let i = 0; i < 20_000; i++) ctx.sendEvent({ type: "text", content: " self._cache" });
      ctx.sendEvent({ type: "text", content: "\n\nAll done." });
    });
    const bot = m.create({ name: "B", projectRoot: dir() });
    m.runNow(bot.id);
    await m.idle(bot.id);
    const reply = m.messages(bot.id).at(-1)!;
    const text = reply.events!.filter((e) => e.type === "text").map((e) => String(e.content)).join("");
    expect(text.length).toBeLessThan(MAX_REPLY_TEXT * 2);
    expect(reply.content.length).toBeLessThan(MAX_REPLY_TEXT * 2);
    expect(text.startsWith("I'll start by checking the project.")).toBe(true);
    expect(text).toContain(REPLY_TRIMMED);
    expect(text.endsWith("All done.")).toBe(true);
    expect(m.history(bot.id)[0].summary).toBe("All done.");
  });

  it("trims a conversation saved before the limit when it's read", () => {
    const file = join(dir(), "bots.json");
    const m = manager(gatedRunner().runner, { file });
    const bot = m.create({ name: "Harry", projectRoot: dir() });
    const big = "x ".repeat(200_000);
    const botDir = join(file, "..", "bots", bot.id);
    mkdirSync(botDir, { recursive: true });
    writeFileSync(join(botDir, "conversation.json"), JSON.stringify({ messages: [{ id: "m1", role: "assistant", content: big, atMs: 0, runId: "r1", events: [{ type: "text", content: big }] }] }));
    const m2 = manager(gatedRunner().runner, { file });
    m2.load();
    const [reply] = m2.messages(bot.id);
    expect(reply.content.length).toBeLessThanOrEqual(MAX_REPLY_TEXT);
    expect(String(reply.events![0].content).length).toBeLessThanOrEqual(MAX_REPLY_TEXT);
    expect(JSON.stringify(m2.messages(bot.id)).length).toBeLessThan(3 * MAX_REPLY_TEXT);
  });
});

describe("/v1/ide/bots routes", () => {
  it("create, list, run, message, history, approve, update, delete", async () => {
    const app = Fastify();
    let release: () => void = () => undefined;
    const m = manager(
      (ctx) =>
        new Promise<void>((resolve) => {
          ctx.sendEvent({ type: "text", content: "Did the job." });
          release = resolve;
        }),
    );
    registerBotRoutes(app, m);
    const project = dir();
    const created = await app.inject({ method: "POST", url: "/v1/ide/bots", payload: { name: "Harry", role: "Engineer", projectRoot: project, schedule: "every 2 hours", budgetCSatsPerDay: 50 } });
    expect(created.statusCode).toBe(200);
    const id = created.json().bot.id as string;
    expect((await app.inject({ method: "POST", url: "/v1/ide/bots", payload: { name: "Bad", projectRoot: project, schedule: "nope" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/v1/ide/bots", payload: { projectRoot: project } })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/v1/ide/bots" })).json().bots).toHaveLength(1);
    expect((await app.inject({ method: "GET", url: "/v1/ide/bots/nope/history" })).statusCode).toBe(404);

    const run = await app.inject({ method: "POST", url: `/v1/ide/bots/${id}/run` });
    expect(run.json()).toMatchObject({ started: true, bot: { status: "running" } });
    expect((await app.inject({ method: "POST", url: `/v1/ide/bots/${id}/run` })).statusCode).toBe(409);
    const msg = await app.inject({ method: "POST", url: `/v1/ide/bots/${id}/messages`, payload: { content: "hi" } });
    expect(msg.json()).toMatchObject({ queued: true });
    expect((await app.inject({ method: "POST", url: `/v1/ide/bots/${id}/approve`, payload: { callId: "x", approved: true } })).statusCode).toBe(404);
    release();
    await new Promise((r) => setTimeout(r, 10));
    release();
    await m.idle(id);
    const history = (await app.inject({ method: "GET", url: `/v1/ide/bots/${id}/history` })).json().runs;
    expect(history).toHaveLength(2);
    const messages = (await app.inject({ method: "GET", url: `/v1/ide/bots/${id}/messages` })).json().messages;
    expect(messages.filter((x: { role: string }) => x.role === "assistant")).toHaveLength(2);

    const patched = await app.inject({ method: "PATCH", url: `/v1/ide/bots/${id}`, payload: { enabled: false, memory: "- remember this\n" } });
    expect(patched.json().bot).toMatchObject({ enabled: false, status: "paused" });
    expect((await app.inject({ method: "GET", url: `/v1/ide/bots/${id}` })).json().memory).toBe("- remember this\n");
    expect((await app.inject({ method: "DELETE", url: `/v1/ide/bots/${id}` })).json()).toEqual({ ok: true });
    expect((await app.inject({ method: "GET", url: "/v1/ide/bots" })).json().bots).toHaveLength(0);
    await app.close();
  });
});

describe("bot compute policy", () => {
  it("new bots default to Auto; the policy saves and loads; old bots become Auto", () => {
    const file = join(dir(), "bots.json");
    const m = manager(gatedRunner().runner, { file });
    const a = m.create({ name: "Harry", projectRoot: dir() });
    expect(a.compute).toEqual({ policy: "auto" });
    const b = m.create({ name: "Pinned", projectRoot: dir(), compute: { policy: "model", model: " network/qwen3.5:9b@gpu " } });
    expect(b.compute).toEqual({ policy: "model", model: "network/qwen3.5:9b@gpu" });
    // Switching away from a specific model drops the model.
    expect(m.update(b.id, { compute: { policy: "local_only", model: "x" } }).compute).toEqual({ policy: "local_only" });
    const m2 = manager(gatedRunner().runner, { file });
    m2.load();
    expect(m2.get(a.id).compute).toEqual({ policy: "auto" });
    expect(m2.get(b.id).compute).toEqual({ policy: "local_only" });

    // A bots.json from before compute policies: those bots keep Auto (and the file is migrated).
    const old = JSON.parse(readFileSync(file, "utf8"));
    for (const bot of old.bots) delete bot.compute;
    writeFileSync(file, JSON.stringify(old));
    const m3 = manager(gatedRunner().runner, { file });
    m3.load();
    expect(m3.list().map((x) => x.compute)).toEqual([{ policy: "auto" }, { policy: "auto" }]);
    expect(JSON.parse(readFileSync(file, "utf8")).bots[0].compute).toEqual({ policy: "auto" });
  });

  it("keeps the avatar shape the user picked", async () => {
    const m = manager(gatedRunner().runner);
    const b = m.create({ name: "Harry", projectRoot: dir(), avatarShape: "hex", color: "#46a758" });
    expect(b).toMatchObject({ avatarShape: "hex", color: "#46a758" });
    expect(m.update(b.id, { avatarShape: "orb" }).avatarShape).toBe("orb");
    // A new bit with none picked gets a random Bits avatar.
    expect(BIT_AVATAR_IDS).toContain(m.create({ name: "Plain", projectRoot: dir() }).avatarShape);
    expect(m.update(b.id, { avatarShape: "coin" }).avatarShape).toBe("coin");
    const app = Fastify();
    registerBotRoutes(app, m);
    const bad = await app.inject({ method: "PATCH", url: `/v1/ide/bots/${b.id}`, payload: { avatarShape: "blob" } });
    expect(bad.statusCode).toBe(400);
    await app.close();
  });

  it("rejects a specific-model policy without a model, and unknown policies", () => {
    const m = manager(gatedRunner().runner);
    expect(() => m.create({ name: "X", projectRoot: dir(), compute: { policy: "model" } })).toThrow(/Pick the model/);
    expect(() => m.create({ name: "X", projectRoot: dir(), compute: { policy: "cloud" as never } })).toThrow(/Unknown compute policy/);
  });

  it("gives each model call the budget left today, and notes a small-model fallback", async () => {
    const seen: Array<{ policy: string; allowance?: number }> = [];
    const runner: BotRunner = async (ctx) => {
      const chat = botComputeChat(ctx, (policy, plan, onRoute) => async function* () {
        seen.push({ policy, allowance: plan().allowanceCSats });
        expect(plan().agentMinParamsB).toBe(BOT_AGENT_MIN_PARAMS_B);
        const fallback = seen.length === 2;
        onRoute({ placement: "local", model: "qwen2.5-coder:1.5b", cSatsPerSecond: 0, fallback, reason: fallback ? `this computer · qwen2.5-coder:1.5b · ${FALLBACK_NOTE}` : "network gpu" });
        yield { delta: "ok" };
        yield { done: true, cSatsSpent: fallback ? 0 : 3 };
      });
      await chat({ messages: [{ role: "user", content: "go" }] });
      await chat({ messages: [{ role: "user", content: "go" }] });
    };
    const m = manager(runner);
    const bot = m.create({ name: "Harry", projectRoot: dir(), budgetCSatsPerDay: 10 });
    m.runNow(bot.id);
    await m.idle(bot.id);
    expect(seen).toEqual([{ policy: "auto", allowance: 10 }, { policy: "auto", allowance: 7 }]);
    const [run] = m.history(bot.id);
    expect(run).toMatchObject({ status: "done", cSats: 3, where: "This computer · qwen2.5-coder:1.5b", note: FALLBACK_NOTE });
  });
});

describe("botSystemPrompt: knows its folder and tools, orients itself", () => {
  const bot = (over: Partial<BotConfig> = {}): BotConfig => ({
    id: "bot_h", name: "Harry", role: "Lead Developer", instructions: "", projectRoot: "/Users/cody.smith/Library/CloudStorage/Dropbox/Agents/Harry the Engineer",
    triggers: [], maxTriggerRunsPerHour: 6, enabled: true, schedule: "", heartbeatMinutes: 30, maxRunsPerDay: 48, budgetCSatsPerDay: 100,
    allowedTools: ["read_file", "list_directory", "search_codebase", "write_file"], autoApproveEdits: true, compute: { policy: "auto" }, color: "#0090ff", createdAtMs: 0, updatedAtMs: 0, ...over,
  });

  it("states its folder path and its file tools, and that it never claims it can't access files", () => {
    const p = botSystemPrompt(bot(), "");
    expect(p).toContain("Your folder: /Users/cody.smith/Library/CloudStorage/Dropbox/Agents/Harry the Engineer");
    expect(p).toMatch(/You have tools and you can use them now: read_file, list_directory, search_codebase, write_file, remember, follow_up/);
    expect(p).toMatch(/Never say you can't access, browse or read files/);
  });

  it("on the first run (empty memory) it must explore, read task files and remember; asked about tasks it looks", () => {
    const first = botSystemPrompt(bot(), "");
    expect(first).toMatch(/This is your first run[\s\S]*don't ask the user what to do/);
    expect(first).toMatch(/list_directory[\s\S]*README, TODO[\s\S]*`remember`/);
    expect(first).toMatch(/What open tasks do you have\?[\s\S]*look before you answer/);
    const later = botSystemPrompt(bot(), "- Tasks are in TODO.md");
    expect(later).not.toMatch(/This is your first run/);
    expect(later).toMatch(/look before you answer/);
  });

  it("with a repository, it checks the repo's open issues too", () => {
    const p = orientation(bot({ repository: "codyrs82/Edgecoder", repoPath: "/tmp/r", allowedTools: ["github_list_issues"] }), "");
    expect(p).toMatch(/open issues on codyrs82\/Edgecoder \(github_list_issues\)/);
    expect(toolsLine(bot({ repository: "codyrs82/Edgecoder", repoPath: "/tmp/r" }))).toMatch(/^Your folder: \/tmp\/r \(your home folder for notes:/);
  });

  it("new bots run on Auto (the network's best fit within the budget)", () => {
    expect(DEFAULT_BOT_COMPUTE).toEqual({ policy: "auto" });
  });
});

describe("a new bot's home folder", () => {
  const idle: BotRunner = async () => {};
  it("is made when it's missing inside your home folder", () => {
    const home = dir();
    const m = new BotManager({ runner: idle, file: join(dir(), "bots.json"), homeDir: () => home });
    managers.push(m);
    const root = join(home, "EdgeCoder", "Trader Boy");
    const bot = m.create({ name: "Trader Boy", projectRoot: root });
    expect(statSync(root).isDirectory()).toBe(true);
    expect(bot.projectRoot).toBe(root);
  });
  it("is not made outside your home folder, nor over a file", () => {
    const home = dir();
    const m = new BotManager({ runner: idle, file: join(dir(), "bots.json"), homeDir: () => home });
    managers.push(m);
    expect(() => m.create({ name: "X", projectRoot: join(dir(), "elsewhere", "x") })).toThrow(/No folder at/);
    const file = join(home, "a-file");
    writeFileSync(file, "x");
    expect(() => m.create({ name: "Y", projectRoot: file })).toThrow(/No folder at/);
    expect(() => m.create({ name: "Z", projectRoot: home })).not.toThrow();
  });
});
