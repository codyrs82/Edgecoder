import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BotSecrets } from "../../src/portal/cloud-bots/secrets.js";
import type { KeyedRows } from "../../src/portal/cloud-failover/service.js";
import { WORKSPACE_BILLING_KEY_PREFIX, WorkspaceBilling, chargeKey, timeChargeCSats, type ChargeTransport } from "../../src/portal/cloud-workspaces/billing.js";
import type { FetchLike } from "../../src/portal/cloud-workspaces/fly.js";
import { CODE_BLOCK_TEXT, codeBlock, workspaceConfigFromEnv, type CodeBlockInput } from "../../src/portal/cloud-workspaces/logic.js";
import { WorkspaceManager } from "../../src/portal/cloud-workspaces/manager.js";
import { MemoryWorkspaceStore, type WorkspaceRow } from "../../src/portal/cloud-workspaces/store.js";
import { chargeCreditsUpTo, creditEngine } from "../../src/credits/store.js";
import { handlePortalCharge } from "../../src/swarm/coordinator/routes/portal-charge.js";
import { USER_DELETE_PLAN } from "../../src/portal/account-admin.js";

/*
 * Cloud workspace time charged to the wallet (docs/cloud-workspaces.md, "Costs"): batches from the
 * sweep and on suspend/destroy, one idempotency key per metered window, so a lost answer, a restart
 * or two portal machines never charge twice or lose time; an empty wallet suspends the workspace.
 * The ledger is the coordinator route's own logic over the in-memory ledger.
 */

const MIN = 60_000;
const RATE = 0.4;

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

/** The seeds' route over the in-memory ledger, as the portal's signed call reaches it. */
function ledger() {
  const calls: Array<{ key: string; amount: number }> = [];
  let mode: "ok" | "down" | "lose_answer" | "no_route" = "ok";
  const charge: ChargeTransport = async (accountId, _path, body) => {
    calls.push({ key: body.idempotencyKey, amount: body.amountCSats });
    if (mode === "down") return { status: 503, json: { error: "ledger_not_here" } };
    if (mode === "no_route") return { status: 404, json: { message: "Route POST:/ledger/v1/portal-charge not found", error: "Not Found", statusCode: 404 } };
    const a = await handlePortalCharge({ isPortalSigned: () => true, ledgerLocal: () => true, charge: chargeCreditsUpTo }, { "x-edgecoder-account": accountId }, body);
    if (mode === "lose_answer") throw new Error("socket hang up");
    return { status: a.code, json: a.body };
  };
  return { charge, calls, set: (m: typeof mode) => (mode = m) };
}

function user(balance: number) {
  const userId = `u-${randomUUID().slice(0, 8)}`;
  if (balance > 0) creditEngine.adjust(`acct-${userId}`, balance, "test_grant");
  return { userId, balance: () => creditEngine.balance(`acct-${userId}`), spends: () => creditEngine.history(`acct-${userId}`).filter((t) => t.reason === "cloud_workspace") };
}

function billing(rows: KeyedRows, charge: ChargeTransport, now: () => number) {
  return new WorkspaceBilling({ rows, charge, rate: RATE, now });
}

const ws = (userId: string, runningMs: number, id = "ws_one") => ({ id, userId, runningMs });

describe("workspace billing: windows and keys", () => {
  it("0.4 cSats per vCPU-minute: a running shared-cpu-2x workspace is 0.8 a minute, 48 an hour", () => {
    expect(workspaceConfigFromEnv({}).cSatsPerVcpuMinute).toBe(0.4);
    expect(timeChargeCSats(0, MIN, RATE)).toBe(0.8);
    expect(timeChargeCSats(0, 60 * MIN, RATE)).toBe(48);
    expect(timeChargeCSats(5 * MIN, 5 * MIN, RATE)).toBe(0);
    expect(chargeKey("ws_x", 0, 300_000)).toBe("cloud_workspace:ws_x:0-300000");
  });

  it("charges whole 5-minute batches from the sweep, the rest on final; the sum is the metered time", async () => {
    const u = user(100);
    const rows = new MemoryRows();
    const l = ledger();
    const b = billing(rows, l.charge, () => Date.now());
    expect(await b.settle(ws(u.userId, 4 * MIN))).toMatchObject({ chargedCSats: 0 });
    expect(l.calls).toHaveLength(0);
    expect(await b.settle(ws(u.userId, 5 * MIN))).toMatchObject({ chargedCSats: 4 });
    expect(await b.settle(ws(u.userId, 7 * MIN))).toMatchObject({ chargedCSats: 0 });
    expect(await b.settle(ws(u.userId, 12 * MIN))).toMatchObject({ chargedCSats: 5.6 });
    expect(await b.settle(ws(u.userId, 13.5 * MIN), { final: true })).toMatchObject({ chargedCSats: 1.2 });
    expect(l.calls.map((c) => c.key)).toEqual(["cloud_workspace:ws_one:0-300000", "cloud_workspace:ws_one:300000-720000", "cloud_workspace:ws_one:720000-810000"]);
    expect(u.balance()).toBeCloseTo(100 - 13.5 * 0.8, 6);
    const st = (await b.state(u.userId)).state.workspaces.ws_one;
    expect(st).toMatchObject({ billedMs: 13.5 * MIN, chargedCSats: 10.8, shortCSats: 0, pending: null });
  });

  it("plans: the month's included hours are used first (free), then per minute; a new UTC month starts again", async () => {
    const u = user(100);
    const rows = new MemoryRows();
    const l = ledger();
    let now = Date.UTC(2026, 11, 31, 23, 0);
    // 7 minutes included a month.
    const b = new WorkspaceBilling({ rows, charge: l.charge, rate: RATE, now: () => now, includedMsFor: async () => 7 * MIN });
    expect(await b.settle(ws(u.userId, 5 * MIN))).toMatchObject({ chargedCSats: 0 });
    expect(l.calls).toHaveLength(0); // all of it included: no charge sent
    expect(await b.settle(ws(u.userId, 10 * MIN))).toMatchObject({ chargedCSats: 2.4 }); // 2 included + 3 charged
    expect((await b.state(u.userId)).state.included).toEqual({ month: "2026-12", usedMs: 7 * MIN });
    now = Date.UTC(2027, 0, 1, 0, 5);
    expect(await b.settle(ws(u.userId, 15 * MIN))).toMatchObject({ chargedCSats: 0 });
    expect((await b.state(u.userId)).state.included).toEqual({ month: "2027-01", usedMs: 5 * MIN });
    expect(u.balance()).toBeCloseTo(100 - 2.4, 6);
  });

  it("a lost answer, then a restart: the same key goes again and the ledger takes it once", async () => {
    const u = user(50);
    const rows = new MemoryRows();
    const l = ledger();
    l.set("lose_answer");
    const first = billing(rows, l.charge, () => Date.now());
    expect(await first.settle(ws(u.userId, 10 * MIN))).toMatchObject({ retry: true, chargedCSats: 0 });
    // The ledger did take it; the portal didn't hear back and kept the window pending.
    expect(u.balance()).toBe(42);
    expect((await first.state(u.userId)).state.workspaces.ws_one.pending).toMatchObject({ fromMs: 0, toMs: 10 * MIN, key: "cloud_workspace:ws_one:0-600000" });
    // More time is metered meanwhile; a new portal process (restart) settles.
    l.set("ok");
    const restarted = billing(rows, l.charge, () => Date.now());
    const r = await restarted.settle(ws(u.userId, 16 * MIN));
    expect(l.calls.map((c) => c.key)).toEqual(["cloud_workspace:ws_one:0-600000", "cloud_workspace:ws_one:0-600000", "cloud_workspace:ws_one:600000-960000"]);
    expect(r.chargedCSats).toBeCloseTo(8 + 4.8, 6); // the duplicate reports what the first took
    expect(u.balance()).toBeCloseTo(50 - 16 * 0.8, 6);
    expect(u.spends()).toHaveLength(2);
    expect((await restarted.state(u.userId)).state.workspaces.ws_one).toMatchObject({ billedMs: 16 * MIN, chargedCSats: 12.8, shortCSats: 0, pending: null });
  });

  it("two portal machines settling the same workspace at once charge each window once", async () => {
    const u = user(200);
    const rows = new MemoryRows();
    const l = ledger();
    const a = billing(rows, l.charge, () => Date.now());
    const b = billing(rows, l.charge, () => Date.now());
    let metered = 0;
    for (let i = 0; i < 8; i++) {
      metered += 6 * MIN;
      await Promise.all([a.settle(ws(u.userId, metered)), b.settle(ws(u.userId, metered)), a.settle(ws(u.userId, metered))]);
    }
    await Promise.all([a.settle(ws(u.userId, metered), { final: true }), b.settle(ws(u.userId, metered), { final: true })]);
    expect(u.balance()).toBeCloseTo(200 - (metered / MIN) * 0.8, 6);
    const keys = u.spends().map((t) => t.txId);
    expect(new Set(keys).size).toBe(keys.length);
    const st = (await a.state(u.userId)).state.workspaces.ws_one;
    expect(st.billedMs).toBe(metered);
    expect(st.chargedCSats).toBeCloseTo((metered / MIN) * 0.8, 6);
  });

  it("an unreachable seed, or one without the route yet: the charge stays pending, nothing is lost or written off", async () => {
    const u = user(20);
    const rows = new MemoryRows();
    const l = ledger();
    const b = billing(rows, l.charge, () => Date.now());
    l.set("down");
    expect(await b.settle(ws(u.userId, 5 * MIN))).toMatchObject({ retry: true });
    l.set("no_route");
    expect(await b.settle(ws(u.userId, 9 * MIN))).toMatchObject({ retry: true });
    expect(u.balance()).toBe(20);
    l.set("ok");
    // The sweep's retry sends what was pending; the next settle charges the rest.
    await b.retryPending();
    expect(u.balance()).toBe(16);
    await b.settle(ws(u.userId, 9 * MIN), { final: true });
    expect(u.balance()).toBeCloseTo(20 - 9 * 0.8, 6);
    expect((await b.state(u.userId)).state.workspaces.ws_one).toMatchObject({ shortCSats: 0, pending: null });
  });

  it("a short wallet: charged down to 0, the rest recorded short, the account marked spent until cleared", async () => {
    const u = user(3);
    const rows = new MemoryRows();
    const l = ledger();
    const b = billing(rows, l.charge, () => Date.now());
    const r = await b.settle(ws(u.userId, 5 * MIN));
    expect(r).toMatchObject({ chargedCSats: 3, walletSpent: true });
    expect(u.balance()).toBe(0);
    expect(await b.walletSpent(u.userId)).toBe(true);
    const again = await b.settle(ws(u.userId, 6 * MIN), { final: true });
    expect(again).toMatchObject({ chargedCSats: 0, walletSpent: true });
    expect((await b.state(u.userId)).state.workspaces.ws_one).toMatchObject({ billedMs: 6 * MIN, chargedCSats: 3, shortCSats: 1.8 });
    await b.clearWalletSpent(u.userId);
    expect(await b.walletSpent(u.userId)).toBe(false);
  });

  it("the account's billing row is deleted with the account", () => {
    expect(USER_DELETE_PLAN).toContainEqual({ table: "portal_onboarding", column: "user_id", by: "userId", keyPrefix: WORKSPACE_BILLING_KEY_PREFIX });
  });

  it("the session says the balance is spent", () => {
    const base: CodeBlockInput = {
      failoverEnabled: true, workspacesEnabled: true, accountEnabled: true, machineControls: "on", repo: "acme/site", synced: true, e2e: false,
      hasGithubConnection: true, secretsEnabled: true, verified: true, funded: false, walletSpent: true, sessionSpentToday: 0, accountSpentToday: 0,
      accountActive: 0, totalActive: 0, hasWorkspace: true, config: { sessionCSatsPerDay: 100, accountCSatsPerDay: 500, maxPerAccount: 2, maxTotal: 20 },
    };
    expect(codeBlock(base)).toBe("wallet_spent");
    expect(CODE_BLOCK_TEXT.wallet_spent).toBe("your cSats balance is spent; add cSats to continue");
    expect(codeBlock({ ...base, walletSpent: false })).toBe("unfunded");
  });
});

/** Fly and the executor, in memory. */
function fakeFly() {
  const machines = new Map<string, string>();
  let n = 0;
  const fly = {
    create: async () => {
      const id = `m${++n}`;
      machines.set(id, "started");
      return { id, state: "created" } as never;
    },
    waitFor: async () => undefined,
    start: async (id: string) => void machines.set(id, "started"),
    suspend: async (id: string) => void machines.set(id, "suspended"),
    destroy: async (id: string) => void machines.delete(id),
    get: async () => null,
  };
  const fetch: FetchLike = async () => ({ status: 200, json: async () => ({ head: "abc" }), text: async () => "{}" }) as never;
  return { fly, fetch, machines };
}

function managerSetup(balance: number, instances = 1) {
  let clock = Date.UTC(2026, 10, 30, 12, 0, 0);
  const now = () => clock;
  const u = user(balance);
  const rows = new MemoryRows();
  const store = new MemoryWorkspaceStore();
  const l = ledger();
  const f = fakeFly();
  const config = workspaceConfigFromEnv({ CLOUD_WORKSPACES_ENABLED: "on", FLY_WORKSPACES_TOKEN: "fly-token" });
  const managers = Array.from({ length: instances }, () =>
    new WorkspaceManager({ config, store, fly: f.fly, secrets: new BotSecrets(Buffer.alloc(32, 9)), billing: new WorkspaceBilling({ rows, charge: l.charge, rate: config.cSatsPerVcpuMinute, now }), fetch: f.fetch, now }),
  );
  const open = () => managers[0].open({ userId: u.userId, sessionKey: "conv-1", repo: "acme/site", branch: "main", workBranch: "edgecoder/cloud/conv-1", leaseEpoch: 1, token: "gho_x" });
  return { u, rows, store, l, f, managers, open, tick: (ms: number) => (clock += ms), now };
}

describe("workspace manager: time charged to the wallet", () => {
  it("sweeps every 30 s for an hour of use, then destroy: 48 cSats taken, in 5-minute batches", async () => {
    const t = managerSetup(500);
    const r = await t.open();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const id = r.workspace.id;
    for (let i = 0; i < 120; i++) {
      t.tick(30_000);
      await t.store.update(id, { lastUsedAtMs: t.now() }); // in use: no idle suspend
      await t.managers[0].sweep();
    }
    await t.managers[0].destroy(id);
    expect(t.u.balance()).toBeCloseTo(500 - 48, 6);
    expect(t.u.spends()).toHaveLength(12);
    expect(t.u.spends().every((s) => s.relatedTaskId === id && s.type === "spend")).toBe(true);
    const row = (await t.store.get(id)) as WorkspaceRow;
    expect(row.runningMs).toBe(60 * MIN);
    const st = (await t.managers[0].billing!.state(t.u.userId)).state.workspaces[id];
    expect(st).toMatchObject({ billedMs: 60 * MIN, chargedCSats: 48, shortCSats: 0, pending: null });
    expect(st.endedAtMs).toBeGreaterThan(0);
  });

  it("idle suspend charges what is left; two portal machines sweeping the same workspaces charge it once", async () => {
    const t = managerSetup(500, 2);
    const r = await t.open();
    if (!r.ok) throw new Error("open failed");
    for (let i = 0; i < 24; i++) {
      t.tick(30_000);
      await Promise.all(t.managers.map((m) => m.sweep()));
    }
    // 10 minutes without a tool call: suspended at 10 min; nothing more after.
    const row = (await t.store.get(r.workspace.id)) as WorkspaceRow;
    expect(row.state).toBe("suspended");
    expect(row.runningMs).toBe(10 * MIN);
    const chargedMin = row.runningMs / MIN;
    expect(t.u.balance()).toBeCloseTo(500 - chargedMin * 0.8, 6);
    const keys = t.u.spends().map((s) => s.txId);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("an empty wallet suspends the running workspace and marks the account spent", async () => {
    const t = managerSetup(3);
    const r = await t.open();
    if (!r.ok) throw new Error("open failed");
    for (let i = 0; i < 10; i++) {
      t.tick(30_000);
      await t.store.update(r.workspace.id, { lastUsedAtMs: t.now() });
      await t.managers[0].sweep();
    }
    expect(t.u.balance()).toBe(0);
    expect(((await t.store.get(r.workspace.id)) as WorkspaceRow).state).toBe("suspended");
    expect(t.f.machines.get(r.workspace.machineId!)).toBe("suspended");
    expect(await t.managers[0].billing!.walletSpent(t.u.userId)).toBe(true);
    const st = (await t.managers[0].billing!.state(t.u.userId)).state.workspaces[r.workspace.id];
    expect(st.chargedCSats).toBe(3);
    expect(st.chargedCSats + st.shortCSats).toBeCloseTo(timeChargeCSats(0, st.billedMs, RATE), 6);
  });
});
