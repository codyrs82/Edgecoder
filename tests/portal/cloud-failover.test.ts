import { describe, expect, it } from "vitest";
import type { RemoteBotSummary } from "../../src/common/bot-relay.js";
import { BotSecrets } from "../../src/portal/cloud-bots/secrets.js";
import {
  BLOCK_TEXT,
  acquireLease,
  emptyAccountState,
  failoverBlock,
  failoverDue,
  githubRepoOf,
  leaseKey,
  nextDueAfter,
  parseAccountState,
  releaseLease,
  runnerStatus,
  sessionRunnerStatus,
  type BlockInput,
} from "../../src/portal/cloud-failover/logic.js";
import { CloudFailover, FAILOVER_KEY_PREFIX, everyMsOf, failoverConfigFromEnv, shadowBotId, type KeyedRows, type MachineBots } from "../../src/portal/cloud-failover/service.js";
import { MemoryCloudBotStore } from "../helpers/cloud-bot-memory-store.js";

/*
 * Cloud failover (docs/cloud-workspaces.md): the status words (never "offline"), when a bit can and
 * can't fail over, the trigger, the lease (one runner at a time, across portal machines), and the
 * hand-back to a Mac that came back.
 */

const MIN = 60_000;
const T0 = 1_800_000_000_000;

describe("status words", () => {
  const base = { machineName: "MAW-MB-02", online: false, lastHeardMs: T0, nowMs: T0 + 4 * MIN, graceMs: 10 * MIN, block: null, cloudLease: false };

  it("never says offline, in any state", () => {
    const all = [
      runnerStatus({ ...base, online: true }),
      runnerStatus(base),
      runnerStatus({ ...base, nowMs: T0 + 11 * MIN }),
      runnerStatus({ ...base, cloudLease: true }),
      ...Object.keys(BLOCK_TEXT).map((b) => runnerStatus({ ...base, block: b as keyof typeof BLOCK_TEXT })),
      sessionRunnerStatus({ machineName: "MAW-MB-02", online: false, lastHeardMs: T0, nowMs: T0 + 14 * 60 * MIN }),
    ];
    for (const s of all) expect(s.text).not.toMatch(/offline/i);
  });

  it("on the Mac, in the grace period, in the cloud, and waiting with a reason", () => {
    expect(runnerStatus({ ...base, online: true })).toMatchObject({ state: "machine", canMessage: false });
    expect(runnerStatus(base)).toEqual({ state: "grace", text: "Waiting for MAW-MB-02 — continues in the cloud in 6 min", lastHeardMs: T0, failoverAtMs: T0 + 10 * MIN, canMessage: true });
    // Seconds round up: never "in 0 min".
    expect(runnerStatus({ ...base, nowMs: T0 + 10 * MIN - 1_000 }).text).toContain("in 1 min");
    expect(runnerStatus({ ...base, nowMs: T0 + 11 * MIN })).toMatchObject({ state: "cloud", text: "Running in the cloud", canMessage: true });
    expect(runnerStatus({ ...base, cloudLease: true, online: true })).toMatchObject({ state: "cloud", text: "Running in the cloud" });
    expect(runnerStatus({ ...base, block: "no_github" })).toMatchObject({ state: "waiting", text: "Waiting for MAW-MB-02: this folder isn't on GitHub", reason: "no_github", canMessage: false });
    expect(runnerStatus({ ...base, block: "server_off" }).text).toBe("Waiting for MAW-MB-02: open EdgeCoder on it to continue");
  });

  it("Code sessions wait for their Mac until Phase 2", () => {
    expect(sessionRunnerStatus({ machineName: "MAW-MB-02", online: false, lastHeardMs: T0, nowMs: T0 })).toMatchObject({ state: "waiting", text: "Waiting for MAW-MB-02: open EdgeCoder on it to continue", reason: "code_later" });
    expect(sessionRunnerStatus({ machineName: "MAW-MB-02", online: true, lastHeardMs: T0, nowMs: T0 }).state).toBe("machine");
  });
});

describe("can it fail over", () => {
  const ok: BlockInput = { serverEnabled: true, accountEnabled: true, bot: { enabled: true, status: "idle", repository: "acme/app" }, machineControls: "on", hasGithubConnection: true, secretsEnabled: true };

  it("reasons, in order", () => {
    expect(failoverBlock(ok)).toBeNull();
    expect(failoverBlock({ ...ok, serverEnabled: false, accountEnabled: false })).toBe("server_off");
    expect(failoverBlock({ ...ok, accountEnabled: false })).toBe("account_off");
    expect(failoverBlock({ ...ok, bot: { ...ok.bot, enabled: false } })).toBe("paused");
    expect(failoverBlock({ ...ok, bot: { ...ok.bot, status: "needs_folder" } })).toBe("needs_folder");
    expect(failoverBlock({ ...ok, machineControls: "view" })).toBe("view_only");
    expect(failoverBlock({ ...ok, bot: { enabled: true } })).toBe("no_github");
    expect(failoverBlock({ ...ok, bot: { enabled: true, remote: "acme/app" } })).toBeNull();
    expect(failoverBlock({ ...ok, hasGithubConnection: false })).toBe("no_token");
    expect(failoverBlock({ ...ok, secretsEnabled: false })).toBe("github_off");
    expect(failoverBlock({ ...ok, budgetSpent: true })).toBe("budget");
  });

  it("only GitHub repositories count, from any common remote form", () => {
    expect(githubRepoOf("acme/app")).toBe("acme/app");
    expect(githubRepoOf("https://github.com/acme/app.git")).toBe("acme/app");
    expect(githubRepoOf("https://x-token:abc@github.com/acme/app")).toBe("acme/app");
    expect(githubRepoOf("git@github.com:acme/app.git")).toBe("acme/app");
    expect(githubRepoOf("https://gitlab.com/acme/app")).toBeNull();
    expect(githubRepoOf("/Users/me/app")).toBeNull();
    expect(githubRepoOf(undefined)).toBeNull();
  });
});

describe("the trigger", () => {
  const i = { nowMs: T0 + 11 * MIN, lastHeardMs: T0, graceMs: 10 * MIN, nextDueMs: null, pendingMessage: false };
  it("away past the grace period with work due", () => {
    expect(failoverDue(i)).toBe(false); // nothing to do: an asleep Mac costs nothing
    expect(failoverDue({ ...i, pendingMessage: true })).toBe(true);
    expect(failoverDue({ ...i, nextDueMs: T0 + 5 * MIN })).toBe(true);
    expect(failoverDue({ ...i, nextDueMs: T0 + 20 * MIN })).toBe(false);
    expect(failoverDue({ ...i, nowMs: T0 + 9 * MIN, pendingMessage: true })).toBe(false); // still in the grace period
  });
  it("the next due time after the cloud ran one", () => {
    expect(nextDueAfter({ kind: "schedule", dueMs: T0, nowMs: T0 + MIN, everyMs: 30 * MIN })).toBe(T0 + 30 * MIN);
    // Long overdue: the next slot after now, not a backlog.
    expect(nextDueAfter({ kind: "schedule", dueMs: T0, nowMs: T0 + 95 * MIN, everyMs: 30 * MIN })).toBe(T0 + 120 * MIN);
    expect(nextDueAfter({ kind: "schedule", dueMs: T0, nowMs: T0 + MIN })).toBe(T0 + 24 * 60 * MIN);
    expect(nextDueAfter({ kind: "heartbeat", dueMs: T0, nowMs: T0 + MIN, heartbeatMinutes: 45 })).toBe(T0 + 45 * MIN);
    expect(nextDueAfter({ kind: "start", dueMs: T0, nowMs: T0 + MIN })).toBeNull();
    expect(everyMsOf("every 30 minutes")).toBe(30 * MIN);
    expect(everyMsOf("every 2 hours")).toBe(120 * MIN);
    expect(everyMsOf("daily at 09:00")).toBeNull();
  });
});

describe("the lease", () => {
  it("one epoch per take-over; renewing keeps it; an old epoch can't release a newer lease", () => {
    let s = emptyAccountState();
    const k = leaseKey("mac-1", "bot_a");
    const a = acquireLease(s, k, { nowMs: T0, shadowBotId: "cfo_x", machineName: "Mac", nextDueMs: null });
    expect(a.fresh).toBe(true);
    expect(a.lease).toMatchObject({ epoch: 1, sinceMs: T0, untilMs: T0 + 3 * MIN });
    s = a.state;
    const b = acquireLease(s, k, { nowMs: T0 + MIN, shadowBotId: "cfo_x", machineName: "Mac", nextDueMs: null });
    expect(b.fresh).toBe(false);
    expect(b.lease).toMatchObject({ epoch: 1, sinceMs: T0, untilMs: T0 + 4 * MIN });
    // Expired: the next take-over is a new epoch.
    const c = acquireLease(b.state, k, { nowMs: T0 + 10 * MIN, shadowBotId: "cfo_x", machineName: "Mac", nextDueMs: null });
    expect(c).toMatchObject({ fresh: true, lease: { epoch: 2 } });
    expect(releaseLease(c.state, k, 1).leases[k]).toBeDefined();
    expect(releaseLease(c.state, k, 2).leases[k]).toBeUndefined();
    // A stored row round-trips; junk starts empty and on.
    expect(parseAccountState(JSON.parse(JSON.stringify(c.state)))).toEqual(c.state);
    expect(parseAccountState("nope")).toEqual(emptyAccountState());
  });

  it("CLOUD_FAILOVER_ENABLED is off unless set", () => {
    expect(failoverConfigFromEnv({}).enabled).toBe(false);
    expect(failoverConfigFromEnv({ CLOUD_FAILOVER_ENABLED: "on", CLOUD_FAILOVER_GRACE_MINUTES: "5" })).toEqual({ enabled: true, graceMs: 5 * MIN });
  });
});

// ---- The service, end to end with in-memory stores ----

class MemoryRows implements KeyedRows {
  rows = new Map<string, { state: unknown; version: number }>();
  async getKeyedRow(key: string) {
    const r = this.rows.get(key);
    return r ? structuredClone(r) : null;
  }
  async compareAndSetKeyedRow(key: string, expected: number | null, state: unknown, nowMs: number) {
    const cur = this.rows.get(key);
    if (expected === null ? !!cur : cur?.version !== expected) return null;
    const version = expected === null ? nowMs : Math.max(nowMs, expected + 1);
    this.rows.set(key, { state: structuredClone(state), version });
    return version;
  }
  async listKeyedRows(prefix: string) {
    return [...this.rows.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, r]) => ({ key, ...structuredClone(r) }));
  }
}

function bot(over: Partial<RemoteBotSummary> = {}): RemoteBotSummary {
  return {
    id: "bot_harry",
    name: "Harry",
    role: "Engineer",
    color: "#336699",
    status: "idle",
    enabled: true,
    instructions: "Keep CI green.",
    folderName: "app",
    remote: "acme/app",
    schedule: "every 30 minutes",
    heartbeatMinutes: null,
    maxRunsPerDay: 20,
    runsToday: 0,
    runCount: 3,
    budgetCSatsPerDay: 50,
    spentTodayCSats: 0,
    compute: { policy: "auto" },
    triggers: [],
    maxTriggerRunsPerHour: 4,
    pending: [],
    queuedMessages: 0,
    tail: [
      { id: "m1", role: "user", content: "Fix the flaky test", atMs: T0 - 2 * MIN },
      { id: "m2", role: "assistant", content: "On it.", atMs: T0 - MIN },
    ],
    messageCount: 2,
    updatedAtMs: T0,
    ...over,
  };
}

function setup(opts: { enabled?: boolean; token?: string | null; features?: string[]; bot?: Partial<RemoteBotSummary> } = {}) {
  let now = T0 + MIN;
  const rows = new MemoryRows();
  const store = new MemoryCloudBotStore();
  const secrets = new BotSecrets(Buffer.alloc(32, 7));
  const kicks: number[] = [];
  const sent: Array<{ agentId: string; body: any }> = [];
  const machine = { agentId: "mac-1", machineName: "MAW-MB-02", online: false, controls: "on" as const, reportedAtMs: T0 };
  const world: { machines: MachineBots[] } = { machines: [{ machine, bots: [bot(opts.bot)], features: opts.features ?? ["create", "cloud_handback"] }] };
  const make = () => {
    const f = new CloudFailover({
      config: { enabled: opts.enabled ?? true, graceMs: 10 * MIN },
      rows,
      githubToken: async () => (opts.token === undefined ? "gho_secret" : opts.token),
      cloudStore: store,
      secrets,
      runner: { kick: () => kicks.push(now) },
      now: () => now,
    });
    f.attach({
      machinesFor: async () => structuredClone(world.machines),
      sendCommand: async (agentId, body) => {
        sent.push({ agentId, body: structuredClone(body) });
        return { status: 200, body: { commandId: `cmd-${sent.length}` } };
      },
    });
    return f;
  };
  const f = make();
  return { f, make, rows, store, secrets, sent, kicks, world, machine, setNow: (t: number) => (now = t), userId: "u1", shadowId: shadowBotId("u1", "mac-1", "bot_harry") };
}

describe("failover, end to end", () => {
  it("a message in the grace period waits, then runs in the cloud with the Mac's context; the token is sealed to the shadow", async () => {
    const t = setup();
    const statuses = await t.f.statuses(t.userId, t.world.machines);
    expect(statuses.get("mac-1/bot_harry")).toMatchObject({ state: "grace", text: "Waiting for MAW-MB-02 — continues in the cloud in 9 min" });
    // Listing registered the account for the sweep.
    expect(t.rows.rows.has(FAILOVER_KEY_PREFIX + t.userId)).toBe(true);

    const a = await t.f.message(t.userId, t.machine, bot(), "Is CI green?");
    expect(a).toMatchObject({ status: 200, body: { ok: true, result: { status: "done", data: { cloud: true } } } });
    expect(t.store.runs).toHaveLength(0); // no lease yet: nothing runs

    t.setNow(T0 + 11 * MIN);
    await t.f.sweep();
    expect(t.store.runs).toEqual([expect.objectContaining({ botId: t.shadowId, trigger: "message", status: "queued" })]);
    const shadow = t.store.bots.get(t.shadowId)!;
    expect(shadow.config.failover).toMatchObject({ agentId: "mac-1", botId: "bot_harry", machineName: "MAW-MB-02" });
    expect(shadow.config.github).toEqual({ repo: "acme/app", triggers: [] });
    expect(shadow.config.limits.budgetCSatsPerDay).toBe(50);
    expect(shadow.instructions).toBe("Keep CI green.");
    expect(t.secrets.decrypt(shadow.tokenSealed, t.shadowId)).toBe("gho_secret");
    expect(t.secrets.decrypt(shadow.tokenSealed, "cfo_other")).toBeNull();
    const msgs = t.store.messages.filter((m) => m.botId === t.shadowId);
    expect(msgs.filter((m) => m.meta?.seeded).map((m) => m.content)).toEqual(["Fix the flaky test", "On it."]);
    expect(msgs.some((m) => m.role === "event" && m.content.startsWith("Continuing in the cloud while MAW-MB-02 is away"))).toBe(true);
    const state = parseAccountState(t.rows.rows.get(FAILOVER_KEY_PREFIX + t.userId)!.state);
    expect(state.leases["mac-1/bot_harry"]).toMatchObject({ epoch: 1, shadowBotId: t.shadowId });

    // The status is the cloud's now; the detail shows the Mac's messages then the cloud's (no copies).
    expect((await t.f.statuses(t.userId, t.world.machines)).get("mac-1/bot_harry")).toMatchObject({ state: "cloud", text: "Running in the cloud" });
    const d = await t.f.detail(t.userId, t.machine, bot());
    expect(d.bot.tail.map((m) => m.content)).toEqual(["Fix the flaky test", "On it.", "Is CI green?", expect.stringContaining("Continuing in the cloud")]);
  });

  it("a due scheduled run fails over past the grace period, and the next one is moved on", async () => {
    const t = setup({ bot: { nextRun: { kind: "schedule", atMs: T0 + 5 * MIN } } });
    await t.f.statuses(t.userId, t.world.machines);
    t.setNow(T0 + 12 * MIN);
    await t.f.sweep();
    expect(t.store.runs).toEqual([expect.objectContaining({ botId: t.shadowId, trigger: "schedule" })]);
    const lease = parseAccountState(t.rows.rows.get(FAILOVER_KEY_PREFIX + t.userId)!.state).leases["mac-1/bot_harry"];
    expect(lease.nextDueMs).toBe(T0 + 35 * MIN);
    // The run ends; the next sweeps renew the lease and queue nothing until the next slot.
    t.store.runs[0].status = "done";
    t.setNow(T0 + 13 * MIN);
    await t.f.sweep();
    expect(t.store.runs).toHaveLength(1);
    t.setNow(T0 + 36 * MIN);
    await t.f.sweep();
    expect(t.store.runs.filter((r) => r.status === "queued")).toHaveLength(1);
  });

  it("an asleep Mac with nothing due costs nothing", async () => {
    const t = setup({ bot: { nextRun: { kind: "schedule", atMs: T0 + 60 * MIN } } });
    await t.f.statuses(t.userId, t.world.machines);
    t.setNow(T0 + 20 * MIN);
    await t.f.sweep();
    expect(t.store.runs).toHaveLength(0);
    expect(t.store.bots.size).toBe(0);
  });

  it("two portal machines sweeping at once take one lease and queue one run", async () => {
    const t = setup({ bot: { nextRun: { kind: "schedule", atMs: T0 + 5 * MIN } } });
    await t.f.statuses(t.userId, t.world.machines);
    t.setNow(T0 + 12 * MIN);
    await Promise.all([t.f.sweep(), t.make().sweep()]);
    expect(t.store.runs).toHaveLength(1);
    const state = parseAccountState(t.rows.rows.get(FAILOVER_KEY_PREFIX + t.userId)!.state);
    expect(state.epoch).toBe(1);
  });

  it("the Mac comes back: the cloud run stops, the Mac holds, then takes the cloud's messages back and the lease ends", async () => {
    const t = setup();
    await t.f.statuses(t.userId, t.world.machines);
    t.setNow(T0 + 11 * MIN);
    await t.f.message(t.userId, t.machine, bot(), "Is CI green?");
    t.store.runs[0].status = "running";
    await t.store.addMessage({ botId: t.shadowId, userId: t.userId, role: "assistant", content: "CI is green.", runId: t.store.runs[0].id, meta: null, createdAtMs: T0 + 12 * MIN });

    t.world.machines[0].machine.online = true;
    t.world.machines[0].machine.reportedAtMs = T0 + 13 * MIN;
    t.setNow(T0 + 13 * MIN);
    await t.f.sweep();
    expect(t.store.runs[0].cancel).toBe(true);
    expect(t.sent).toEqual([{ agentId: "mac-1", body: expect.objectContaining({ accountId: "acct-u1", botId: "bot_harry", action: "cloud_handback", args: expect.objectContaining({ state: "hold", epoch: 1 }) }) }]);
    // Still the cloud's until the run has stopped.
    expect((await t.f.statuses(t.userId, t.world.machines)).get("mac-1/bot_harry")?.state).toBe("cloud");

    t.store.runs[0].status = "cancelled";
    t.setNow(T0 + 14 * MIN);
    await t.f.sweep();
    const release = t.sent[1].body;
    expect(release).toMatchObject({ action: "cloud_handback", args: { state: "release", epoch: 1 } });
    // The cloud's own messages only: never the Mac's messages copied in as context.
    expect(release.args.messages.map((m: any) => m.content)).toEqual(["Is CI green?", expect.stringContaining("Continuing in the cloud"), "CI is green."]);
    expect(parseAccountState(t.rows.rows.get(FAILOVER_KEY_PREFIX + t.userId)!.state).leases).toEqual({});
    expect((await t.f.statuses(t.userId, t.world.machines)).get("mac-1/bot_harry")?.state).toBe("machine");
  });

  it("an older Mac app (no cloud_handback): the cloud run is cancelled and the lease ends without a command", async () => {
    const t = setup({ features: ["create"] });
    await t.f.statuses(t.userId, t.world.machines);
    t.setNow(T0 + 11 * MIN);
    await t.f.message(t.userId, t.machine, bot(), "hello");
    t.store.runs[0].status = "running";
    t.world.machines[0].machine.online = true;
    await t.f.sweep();
    expect(t.store.runs[0].cancel).toBe(true);
    expect(t.sent).toEqual([]);
    expect(parseAccountState(t.rows.rows.get(FAILOVER_KEY_PREFIX + t.userId)!.state).leases).toEqual({});
  });

  it("can't fail over: says why, and messages aren't taken", async () => {
    const noRepo = setup({ bot: { remote: undefined } });
    expect((await noRepo.f.statuses(noRepo.userId, noRepo.world.machines)).get("mac-1/bot_harry")?.text).toBe("Waiting for MAW-MB-02: this folder isn't on GitHub");
    expect(await noRepo.f.message(noRepo.userId, noRepo.machine, bot({ remote: undefined }), "hi")).toBeNull();

    const noToken = setup({ token: null });
    expect((await noToken.f.statuses(noToken.userId, noToken.world.machines)).get("mac-1/bot_harry")?.text).toBe("Waiting for MAW-MB-02: connect GitHub to continue in the cloud");

    const off = setup({ enabled: false });
    expect((await off.f.statuses(off.userId, off.world.machines)).get("mac-1/bot_harry")?.text).toBe("Waiting for MAW-MB-02: open EdgeCoder on it to continue");
    expect(await off.f.message(off.userId, off.machine, bot(), "hi")).toBeNull();
    // Flag off: nothing is registered or swept.
    expect(off.rows.rows.size).toBe(0);
  });

  it("the account can turn it off", async () => {
    const t = setup();
    expect((await t.f.saveSettings(t.userId, false)).body).toMatchObject({ serverEnabled: true, enabled: false, github: true });
    expect((await t.f.statuses(t.userId, t.world.machines)).get("mac-1/bot_harry")?.text).toBe("Waiting for MAW-MB-02: cloud failover is off");
  });
});
