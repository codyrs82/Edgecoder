import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ChatPiece } from "../../src/inference-api/types.js";
import type { CloudInference } from "../../src/portal/cloud-bots/runner.js";
import { BotSecrets } from "../../src/portal/cloud-bots/secrets.js";
import { parseAccountState } from "../../src/portal/cloud-failover/logic.js";
import type { KeyedRows } from "../../src/portal/cloud-failover/service.js";
import { CodeFailover, type CodeMachineLike, type ConversationAccess } from "../../src/portal/cloud-workspaces/code-failover.js";
import { FlyMachines, type FetchLike } from "../../src/portal/cloud-workspaces/fly.js";
import { workspaceConfigFromEnv } from "../../src/portal/cloud-workspaces/logic.js";
import { WorkspaceManager } from "../../src/portal/cloud-workspaces/manager.js";
import { WorkspaceBilling } from "../../src/portal/cloud-workspaces/billing.js";
import { MemoryWorkspaceStore } from "../../src/portal/cloud-workspaces/store.js";
import { b64u, chatKeyFromRaw, decryptMessage, encryptField, encryptMessage, generateDeviceKeyPair, keysFor, newTurnKey, type ChatKey, type DeviceKeyPair, type Envelope } from "../../desktop/src/lib/chat-e2e-crypto.js";

const MIN = 60_000;
const SESSION = "11111111-2222-4333-8444-555555555555";
const CHAT = "chat-1234abcd";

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

class MemoryConversations implements ConversationAccess {
  convs = new Map<string, { owner: string; e2e: boolean; messages: Array<{ messageId: string; role: "user" | "assistant" | "system"; content: string; createdAtMs: number; extra: Record<string, unknown> | null; e2e?: Record<string, unknown> }> }>();
  async owner(id: string) {
    return this.convs.get(id)?.owner ?? null;
  }
  async isE2E(id: string) {
    return this.convs.get(id)?.e2e ?? false;
  }
  accountE2EOn = false;
  async accountE2E() {
    return this.accountE2EOn;
  }
  async create(userId: string, id: string) {
    if (!this.convs.has(id)) this.convs.set(id, { owner: userId, e2e: false, messages: [] });
  }
  async latest(_u: string, id: string, max: number) {
    return (this.convs.get(id)?.messages ?? []).slice(-max);
  }
  async append(_u: string, id: string, msgs: Array<{ messageId: string; role: "user" | "assistant" | "system"; content: string; createdAtMs: number; extra?: Record<string, unknown> | null }>) {
    const c = this.convs.get(id);
    if (!c) throw new Error("not_found");
    for (const m of msgs) c.messages.push({ ...m, extra: m.extra ?? null });
  }
  async appendE2E(u: string, id: string, m: { messageId: string; createdAtMs: number; e2e: Record<string, unknown>; role?: "user" | "assistant" | "system" }) {
    // As conversation-sync.ts: the first sealed message starts the account's copy.
    if (!this.convs.has(id)) this.convs.set(id, { owner: u, e2e: true, messages: [] });
    const c = this.convs.get(id)!;
    c.messages.push({ messageId: m.messageId, role: m.role ?? "user", content: "", createdAtMs: m.createdAtMs, extra: null, e2e: m.e2e });
  }
  async envelopes(_u: string, id: string, ids: string[]) {
    return (this.convs.get(id)?.messages ?? []).filter((m) => m.e2e && ids.includes(m.messageId)).map((m) => ({ messageId: m.messageId, createdAtMs: m.createdAtMs, e2e: m.e2e! }));
  }
  /** The account's active E2E devices (web turns wrap their key to each). */
  devices: Array<{ deviceId: string; publicKey: string }> = [];
  async e2eDevices() {
    return this.devices;
  }
  titles = new Map<string, Record<string, unknown>>();
  async setE2ETitle(_u: string, id: string, t: Record<string, unknown>) {
    this.titles.set(id, t);
  }
  async head(_u: string, id: string) {
    const t = this.titles.get(id);
    return t ? { title: "Encrypted chat", meta: null, e2eTitle: t } : null;
  }
}

/** Fly and the executor in one fake (see cloud-workspaces-manager.test.ts). */
function fakeFly(log: string[]) {
  const machines = new Map<string, { env: Record<string, string>; files: Record<string, string> }>();
  let n = 0;
  const fetch: FetchLike = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : {};
    const reply = (status: number, json: unknown) => ({ status, json: async () => json, text: async () => JSON.stringify(json) });
    const m = /\/machines(?:\/([^/?]+))?(?:\/(\w+))?/.exec(url);
    if (url.startsWith("https://api.machines.dev") && m) {
      if (init.method === "POST" && !m[1]) {
        const id = `m${++n}`;
        machines.set(id, { env: body.config.env, files: {} });
        log.push("fly:create");
        return reply(200, { id, state: "created" });
      }
      if (init.method === "DELETE") {
        machines.delete(m[1]);
        log.push("fly:destroy");
      }
      return reply(200, {});
    }
    const mach = machines.get(init.headers["fly-force-instance-id"]);
    if (!mach || createHash("sha256").update(init.headers.authorization.slice(7)).digest("hex") !== mach.env.WORKSPACE_TOKEN_SHA256) return reply(401, { error: "unauthorized" });
    const route = new URL(url).pathname;
    log.push(`exec:${route}`);
    if (route === "/v1/clone") return reply(200, { head: "abc", branch: body.workBranch });
    if (route === "/v1/init") return reply(200, { head: "abc", branch: body.workBranch });
    if (route === "/v1/git/remote") return reply(200, { repo: body.repo });
    if (route === "/v1/git/status") return reply(200, { branch: "edgecoder/cloud/x", files: [], commits: 1 });
    if (route === "/v1/write") {
      mach.files[body.path] = body.content;
      return reply(200, { path: body.path, bytes: body.content.length, created: true });
    }
    if (route === "/v1/git/commit") {
      log.push(`commit:${body.message}`);
      return reply(200, { committed: true, sha: "def" });
    }
    if (route === "/v1/git/push") return reply(200, { pushed: true, branch: "edgecoder/cloud/x", commits: 1 });
    return reply(404, { error: "not_found" });
  };
  return { fetch, machines };
}

function inference(turns: ChatPiece[][], seen?: unknown[]): CloudInference {
  return {
    async open() {
      return {
        where: "Fake",
        backend: async function* (req: unknown) {
          seen?.push(structuredClone(req));
          for (const p of turns.shift() ?? [{ delta: "Done." }, { done: true, cSatsSpent: 0.5 }]) yield p;
        },
      };
    },
  };
}

function machine(over: Partial<CodeMachineLike> = {}, mode = "auto-edits"): CodeMachineLike {
  return {
    agentId: "agent-mac",
    name: "MAW-MB-02",
    online: false,
    controls: "on",
    updatedAtMs: 0,
    projects: [{ projectId: "0123456789abcdef", branch: "feature-x", remote: "acme/site", ahead: 2, dirty: true }],
    sessions: [{ sessionId: SESSION, projectId: "0123456789abcdef", title: "Fix the header", status: "idle", updatedAtMs: 0, pendingApprovals: 0, startedFrom: "mac", mode, chatId: CHAT }],
    ...over,
  };
}

function setup(opts: { seen?: unknown[]; github?: boolean; turns?: ChatPiece[][]; e2e?: boolean; anywhere?: boolean; verified?: boolean; funded?: boolean; mode?: string; billing?: (rows: KeyedRows) => WorkspaceBilling; isFunded?: () => boolean; capsFor?: (userId: string) => Promise<{ accountCSatsPerDay: number; maxPerAccount: number } | null> } = {}) {
  let clock = Date.UTC(2026, 10, 30, 12, 0, 0);
  const now = () => clock;
  const log: string[] = [];
  const fly = fakeFly(log);
  const rows = new MemoryRows();
  const conversations = new MemoryConversations();
  conversations.convs.set(CHAT, { owner: "u1", e2e: !!opts.e2e, messages: [{ messageId: "m1", role: "user", content: "Make the header blue", createdAtMs: clock - 60 * MIN, extra: null }, { messageId: "m2", role: "assistant", content: "Done on the Mac.", createdAtMs: clock - 59 * MIN, extra: null }] });
  const config = workspaceConfigFromEnv({ CLOUD_WORKSPACES_ENABLED: "on", FLY_WORKSPACES_TOKEN: "fly-token" });
  const store = new MemoryWorkspaceStore();
  const manager = new WorkspaceManager({ config, store, fly: new FlyMachines({ app: config.app, token: "fly-token", fetch: fly.fetch }), secrets: new BotSecrets(Buffer.alloc(32, 3)), fetch: fly.fetch, now, billing: opts.billing?.(rows) ?? null });
  const failover = new CodeFailover({
    failover: { enabled: true, graceMs: 10 * MIN, messageGraceMs: 2 * MIN },
    workspacesEnabled: true,
    rows,
    manager,
    conversations,
    githubToken: async () => (opts.github === false ? null : "gho_token"),
    secretsEnabled: true,
    account: async () => ({ verified: opts.verified ?? true, funded: opts.isFunded ? opts.isFunded() : (opts.funded ?? true) }),
    inference: inference([...(opts.turns ?? [])], opts.seen),
    caps: { sessionCSatsPerDay: 100, accountCSatsPerDay: 500, maxPerAccount: 2, maxTotal: 20 },
    ...(opts.capsFor ? { capsFor: opts.capsFor } : {}),
    ...(opts.anywhere ? { e2eAnywhere: true } : {}),
    now,
  });
  let mac = machine({ updatedAtMs: clock - MIN }, opts.mode);
  failover.attach({ machinesFor: async () => [mac] });
  const state = async () => parseAccountState((await rows.getKeyedRow("cloudfailover:u1"))?.state);
  return {
    failover, rows, conversations, store, log, state, now, manager,
    tick: (ms: number) => (clock += ms),
    mac: () => mac,
    setMac: (m: Partial<CodeMachineLike>) => (mac = { ...mac, ...m }),
    messages: () => conversations.convs.get(CHAT)!.messages,
    send: (text: string) => failover.command("u1", mac, "message", { sessionId: SESSION, text, via: "iphone" }),
  };
}

const writeTurn: ChatPiece[][] = [
  [{ toolCalls: [{ function: { name: "write_file", arguments: { path: "src/header.css", content: "h1 { color: blue }" } } }] } as ChatPiece, { done: true, cSatsSpent: 1 }],
  [{ delta: "Made the header blue in src/header.css." }, { done: true, cSatsSpent: 1 }],
];

describe("Code sessions in the cloud: plan caps (src/portal/plans/)", () => {
  it("the account's daily cloud cap comes from its plan", async () => {
    const t = setup({ turns: writeTurn, capsFor: async () => ({ accountCSatsPerDay: 0, maxPerAccount: 2 }) });
    await t.send("Now make it bold");
    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();
    // Blocked before a workspace is made: the plan's cap (0) is spent.
    expect(t.log).not.toContain("fly:create");
    expect((await t.failover.statuses("u1", [t.mac()])).get(SESSION)!.text).toMatch(/budget/);
  });
});

describe("Code sessions in the cloud: the lease", () => {
  it("a message while the Mac is away waits for the grace period, then the cloud takes the lease and runs the turn", async () => {
    const t = setup({ turns: writeTurn });
    const sent = await t.send("Now make it bold");
    expect(sent).toMatchObject({ status: 202, body: { commandId: `cloud-msg-${SESSION}` } });
    expect((await t.state()).codeQueue?.[CHAT]).toMatchObject({ agentId: "agent-mac", sessionId: SESSION });
    expect((await t.state()).code).toBeUndefined();
    const status = (await t.failover.statuses("u1", [t.mac()])).get(SESSION)!;
    expect(status.state).toBe("grace");
    expect(status.text).toBe("Continues in the cloud in 1 min");

    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();
    const s = await t.state();
    expect(s.codeQueue).toBeUndefined();
    expect(s.code?.[CHAT]).toMatchObject({ holder: "cloud", agentId: "agent-mac", sessionId: SESSION, turns: 1, commits: 1, pendingAtMs: null, workBranch: "edgecoder/cloud/11111111-222", repo: "acme/site", branch: "feature-x" });
    const msgs = t.messages();
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "user", "system", "assistant"]);
    expect(msgs[2].extra).toMatchObject({ ranIn: "cloud", via: "iphone" });
    expect(msgs[3].content).toBe("Continuing in the cloud while its desktop app is away, from origin/feature-x. Its computer had 2 commits and uncommitted changes that aren't on GitHub, so they aren't here.");
    expect(msgs[4]).toMatchObject({ role: "assistant", content: "Made the header blue in src/header.css." });
    expect(msgs[4].extra).toMatchObject({ ranIn: "cloud", usage: { cSats: 2 } });
    expect(t.log).toEqual(expect.arrayContaining(["fly:create", "exec:/v1/clone", "exec:/v1/write", "exec:/v1/git/commit", "exec:/v1/git/push"]));
    const commitMsgs = t.log.filter((l) => l.startsWith("commit:"));
    expect(commitMsgs.length).toBeGreaterThan(0);
    for (const c of commitMsgs) {
      expect(c).toContain("Made in the cloud while its computer was away.");
      expect(c).not.toContain("MAW-MB-02");
    }
    expect((await t.failover.statuses("u1", [t.mac()])).get(SESSION)!.state).toBe("cloud");
  });

  it("the Mac comes back: the hand-back goes into the chat, the workspace is destroyed and the lease deleted", async () => {
    const t = setup({ turns: writeTurn });
    await t.send("Now make it bold");
    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();
    t.setMac({ online: true, updatedAtMs: t.now() });
    await t.failover.sweep();
    expect((await t.state()).code).toBeUndefined();
    const last = t.messages().at(-1)!;
    expect(last).toMatchObject({ role: "system", content: "Continued in the cloud: 1 turn, 1 commit on edgecoder/cloud/11111111-222" });
    expect(last.extra).toMatchObject({ ranIn: "cloud", cloudNotice: "handback", cloudHandback: { turns: 1, commits: 1, branch: "edgecoder/cloud/11111111-222", repo: "acme/site" } });
    expect(t.log).toContain("fly:destroy");
    expect(await t.store.countLive("u1")).toBe(0);
  });

  it("the Mac asks for the lease before a turn: 409 while a cloud turn runs, then the hand-back", async () => {
    const t = setup({ turns: writeTurn });
    await t.send("Now make it bold");
    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();
    // A turn running on some portal machine.
    const row = (await t.rows.getKeyedRow("cloudfailover:u1"))!;
    const st = parseAccountState(row.state);
    st.code![CHAT].turn = { id: "t1", startedAtMs: t.now(), untilMs: t.now() + 60_000 };
    await t.rows.compareAndSetKeyedRow("cloudfailover:u1", row.version, st, t.now());
    const busy = await t.failover.leaseAsk("u1", CHAT);
    expect(busy).toMatchObject({ status: 409, body: { error: "cloud_running" } });
    expect((await t.state()).code?.[CHAT].cancel).toBe(true);
    // The turn stopped (its lease ran out).
    t.tick(2 * MIN);
    const ok = await t.failover.leaseAsk("u1", CHAT);
    expect(ok.status).toBe(200);
    expect(ok.body.handback).toMatchObject({ turns: 1, commits: 1, branch: "edgecoder/cloud/11111111-222", text: "Continued in the cloud: 1 turn, 1 commit on edgecoder/cloud/11111111-222" });
    expect((await t.state()).code).toBeUndefined();
    // Nothing held: the next ask is a plain ok.
    expect(await t.failover.leaseAsk("u1", CHAT)).toEqual({ status: 200, body: { ok: true } });
  });

  it("while the cloud holds the session, the web reads it from the conversation (snapshot and messages)", async () => {
    const t = setup({ turns: writeTurn });
    await t.send("Now make it bold");
    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();
    const find = async () => ({ machine: t.mac(), session: t.mac().sessions[0] });
    const snap = await t.failover.command("u1", t.mac(), "snapshot", { sessionId: SESSION });
    expect(snap).toEqual({ status: 202, body: { commandId: `cloud-snap-${SESSION}` } });
    const r = await t.failover.result("u1", `cloud-snap-${SESSION}`, find);
    expect(r!.body.status).toBe("done");
    const data = r!.body.result as any;
    expect(data.session).toMatchObject({ id: SESSION, mode: "auto-edits", cloud: true, running: false });
    expect(data.tail.at(-1)).toMatchObject({ role: "assistant", by: "remote" });
    // Another account can't read it.
    expect((await t.failover.result("u2", `cloud-snap-${SESSION}`, find))!.status).toBe(404);
  });

  it("Full access runs as Auto in the cloud", async () => {
    const t = setup({ mode: "full" });
    await t.send("Go on");
    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();
    expect(t.messages().find((m) => m.role === "system")!.content).toContain("Full access runs as Auto in the cloud");
    const r = await t.failover.result("u1", `cloud-snap-${SESSION}`, async () => ({ machine: t.mac(), session: t.mac().sessions[0] }));
    expect((r!.body.result as any).session.mode).toBe("auto");
  });

  it("Plan mode makes no file changes in the cloud (no commit, no push)", async () => {
    const t = setup({ mode: "plan", turns: [...writeTurn] });
    await t.send("Go on");
    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();
    expect(t.log).not.toContain("exec:/v1/write");
    expect(t.log).not.toContain("exec:/v1/git/push");
    expect((await t.state()).code?.[CHAT].commits).toBe(0);
  });
});

describe("Code sessions in the cloud: who can", () => {
  it("an end-to-end encrypted chat: a plain message is refused (nothing of it stored in the clear); the cloud can still run sealed ones", async () => {
    const t = setup({ e2e: true });
    expect(await t.send("hi")).toMatchObject({ status: 409, body: { error: "e2e" } });
    expect(t.messages().map((m) => m.content)).not.toContain("hi");
    const st = (await t.failover.statuses("u1", [t.mac()])).get(SESSION)!;
    expect(st.canMessage).toBe(true);
    expect(st.text).not.toMatch(/end-to-end/i);
  });

  it("verified and funded accounts only", async () => {
    expect((await setup({ verified: false }).failover.statuses("u1", [machine({ updatedAtMs: 0 })])).get(SESSION)!.text).toBe("Verify your email to continue in the cloud.");
    expect((await setup({ funded: false }).failover.statuses("u1", [machine({ updatedAtMs: 0 })])).get(SESSION)!.text).toBe("Add cSats to continue in the cloud.");
  });

  it("a charge for workspace time found the wallet empty: the session says so until the balance is back", async () => {
    let funded = false;
    const t = setup({ isFunded: () => funded, billing: (rows) => new WorkspaceBilling({ rows, charge: async () => ({ status: 200, json: { status: "empty", chargedCSats: 0, balanceCSats: 0 } }), rate: 0.4 }) });
    const billing = t.manager.billing!;
    await billing.settle({ id: "ws_x", userId: "u1", runningMs: 5 * MIN });
    expect(await billing.walletSpent("u1")).toBe(true);
    expect((await t.failover.statuses("u1", [machine({ updatedAtMs: 0 })])).get(SESSION)!.text).toBe("Your cSats balance is spent; add cSats to continue.");
    expect((await t.failover.createCloudSession("u1", { repo: "acme/site" })).body.error).toBe("wallet_spent");
    funded = true; // topped up
    expect((await t.failover.statuses("u1", [machine({ updatedAtMs: 0 })])).get(SESSION)!.text).not.toMatch(/balance is spent/);
    expect(await billing.walletSpent("u1")).toBe(false);
  });

  it("a session the cloud holds: the next turn doesn't start once the wallet is spent", async () => {
    let funded = true;
    let answer: { status: string; chargedCSats: number; balanceCSats: number } = { status: "charged", chargedCSats: 4, balanceCSats: 50 };
    const t = setup({ turns: writeTurn, isFunded: () => funded, billing: (rows) => new WorkspaceBilling({ rows, charge: async () => ({ status: 200, json: answer }), rate: 0.4 }) });
    await t.send("Now make it bold");
    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();
    expect((await t.state()).code?.[CHAT]).toMatchObject({ turns: 1 });
    // The sweep's charge finds the wallet empty.
    funded = false;
    answer = { status: "empty", chargedCSats: 0, balanceCSats: 0 };
    await t.manager.billing!.settle({ id: "ws_any", userId: "u1", runningMs: 6 * MIN });
    const before = t.log.length;
    await t.send("And italic");
    await t.failover.sweep();
    await t.failover.idle();
    expect(t.messages().at(-1)).toMatchObject({ role: "assistant", content: "I couldn't continue in the cloud: Your cSats balance is spent. Add cSats to continue in the cloud." });
    expect(t.log.slice(before).filter((l) => l.startsWith("exec:"))).toEqual([]);
  });

  it("a folder that isn't on GitHub runs in the cloud too, without its files; the reply's first line says so", async () => {
    const t = setup({ turns: [[{ delta: "Here's the plan." }, { done: true, cSatsSpent: 0.5 }]] });
    t.setMac({ updatedAtMs: 0, projects: [{ projectId: "0123456789abcdef", branch: "main" }] });
    const st = (await t.failover.statuses("u1", [t.mac()])).get(SESSION)!;
    expect(st.reason).toBeUndefined();
    expect(st.text).not.toMatch(/computer is back|isn't on GitHub/);
    await t.send("Plan the footer");
    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();
    expect(t.log).toContain("exec:/v1/init");
    expect(t.log).not.toContain("exec:/v1/clone");
    expect(t.messages().at(-1)).toMatchObject({ role: "assistant", content: "The repo isn't in the cloud yet: this folder isn't on GitHub, so this ran without its files.\n\nHere's the plan." });
  });

  it("an online Mac gets its commands as before", async () => {
    const t = setup();
    t.setMac({ online: true });
    expect(await t.send("hi")).toBeNull();
  });
});

describe("Code sessions started in the cloud (no Mac)", () => {
  it("a new session from a repository runs at once in the cloud, with no grace period, and is listed", async () => {
    const t = setup({ turns: writeTurn });
    const r = await t.failover.createCloudSession("u1", { repo: "https://github.com/acme/site.git", branch: "main", mode: "auto-edits", text: "Make the header blue", via: "web" });
    expect(r.status).toBe(201);
    const id = r.body.sessionId as string;
    expect(r.body.agentId).toBe("cloud-workspaces");
    await t.failover.idle();
    const st = await t.state();
    expect(st.cloudSessions?.[id]).toMatchObject({ repo: "acme/site", branch: "main", title: "Make the header blue" });
    expect(st.code?.[id]).toMatchObject({ agentId: "cloud-workspaces", turns: 1, commits: 1, repo: "acme/site" });
    const msgs = t.conversations.convs.get(id)!.messages;
    expect(msgs.map((m) => m.role)).toEqual(["user", "system", "assistant"]);
    expect(msgs[1].content).toBe("Working in the cloud on acme/site, from origin/main.");
    const view = (await t.failover.cloudView("u1"))!;
    expect(view.machine.sessions).toEqual([expect.objectContaining({ sessionId: id, title: "Make the header blue", chatId: id })]);
    expect(view.runners.get(id)).toMatchObject({ state: "cloud", text: "In the cloud" });
    // The sweep never hands a cloud session back (it has no Mac).
    await t.failover.sweep();
    expect((await t.state()).code?.[id]).toBeDefined();
  });

  it("a later message from the web runs right away too", async () => {
    const t = setup();
    const id = (await t.failover.createCloudSession("u1", { repo: "acme/site" })).body.sessionId as string;
    const machine = (await t.failover.cloudView("u1"))!.machine;
    const r = await t.failover.command("u1", machine, "message", { sessionId: id, text: "hello" });
    expect(r).toMatchObject({ status: 202 });
    await t.failover.idle();
    expect(t.conversations.convs.get(id)!.messages.at(-1)).toMatchObject({ role: "assistant", content: "Done." });
  });

  it("keeps the abuse limits: a GitHub repository, verified and funded, no end-to-end encrypted account", async () => {
    expect((await setup().failover.createCloudSession("u1", { repo: "not a repo" })).status).toBe(400);
    expect((await setup().failover.createCloudSession("u1", { repo: "acme/site", branch: "../x" })).status).toBe(400);
    expect((await setup({ verified: false }).failover.createCloudSession("u1", { repo: "acme/site" })).body.error).toBe("unverified");
    expect((await setup({ funded: false }).failover.createCloudSession("u1", { repo: "acme/site" })).body.error).toBe("unfunded");
    const t = setup();
    t.conversations.accountE2EOn = true;
    expect((await t.failover.createCloudSession("u1", { repo: "acme/site" })).body.error).toBe("e2e");
  });
});

describe("Code sessions in the cloud with no repository", () => {
  it("start with no repo and no GitHub: an empty project, commits kept, nothing pushed until a repo is chosen", async () => {
    const t = setup({ turns: writeTurn, github: false });
    const r = await t.failover.createCloudSession("u1", { mode: "auto-edits", text: "Make a landing page", via: "iphone" });
    expect(r.status).toBe(201);
    const id = r.body.sessionId as string;
    await t.failover.idle();
    expect(t.log).toContain("exec:/v1/init");
    expect(t.log).not.toContain("exec:/v1/clone");
    expect(t.log).toContain("exec:/v1/git/commit");
    expect(t.log).not.toContain("exec:/v1/git/push");
    const st = await t.state();
    expect(st.cloudSessions?.[id]).toMatchObject({ repo: "", branch: null });
    const msgs = t.conversations.convs.get(id)!.messages;
    expect(msgs[1].content).toBe("Working in the cloud in a new, empty project. Choose a repo when you want to push its changes.");
    expect(msgs.at(-1)!.content).toContain("Choose a repo to push it.");
    expect(msgs.map((m) => m.content).join(" ")).not.toMatch(/offline/i);
    const view = (await t.failover.cloudView("u1"))!;
    expect(view.machine.projects).toEqual([expect.objectContaining({ name: "No repo yet" })]);
    expect(view.machine.projects[0].remote).toBeUndefined();
    // Choosing a repo needs GitHub.
    expect((await t.failover.attachRepo("u1", id, { repo: "acme/site" })).body.error).toBe("no_token");
  });

  it("choosing a repo sets the workspace's origin and pushes what's committed; it's set once", async () => {
    const t = setup({ turns: writeTurn });
    const id = (await t.failover.createCloudSession("u1", { mode: "auto-edits", text: "Make a landing page" })).body.sessionId as string;
    await t.failover.idle();
    expect(t.log).not.toContain("exec:/v1/git/push");
    expect((await t.failover.attachRepo("u1", id, { repo: "not a repo" })).status).toBe(400);
    expect((await t.failover.attachRepo("u1", "00000000-0000-4000-8000-000000000000", { repo: "acme/site" })).status).toBe(404);
    const a = await t.failover.attachRepo("u1", id, { repo: "acme/site" });
    expect(a).toMatchObject({ status: 200, body: { repo: "acme/site", pushed: true } });
    expect(a.body.workBranch).toMatch(/^edgecoder\/cloud\//);
    expect(t.log).toContain("exec:/v1/git/remote");
    expect(t.log).toContain("exec:/v1/git/push");
    const st = await t.state();
    expect(st.cloudSessions?.[id].repo).toBe("acme/site");
    expect(st.code?.[id].repo).toBe("acme/site");
    expect((await t.failover.attachRepo("u1", id, { repo: "acme/other" })).body.error).toBe("has_repo");
    expect((await t.failover.attachRepo("u1", id, { repo: "acme/site" })).status).toBe(200);
  });

  it("a branch needs a repository; the other limits still apply", async () => {
    expect((await setup().failover.createCloudSession("u1", { branch: "main" })).status).toBe(400);
    expect((await setup({ verified: false }).failover.createCloudSession("u1", {})).body.error).toBe("unverified");
    expect((await setup({ funded: false }).failover.createCloudSession("u1", {})).body.error).toBe("unfunded");
  });
});

describe("Code sessions never wait for their Mac (owner, 2026-12-02)", () => {
  /** A session started on the Mac from the web or the iPhone: no desktop chat, so no synced conversation. */
  const remoteSession = () => machine({ updatedAtMs: 0, sessions: [{ sessionId: SESSION, projectId: "0123456789abcdef", title: "From the phone", status: "idle", updatedAtMs: 5, pendingApprovals: 0, startedFrom: "phone", mode: "auto-edits" }] });

  it("a session with no synced conversation isn't blocked: it opens at once and its first cloud message starts the account's copy", async () => {
    const t = setup({ turns: writeTurn });
    t.setMac(remoteSession());
    const st = (await t.failover.statuses("u1", [t.mac()])).get(SESSION)!;
    expect(st.reason).toBeUndefined();
    expect(st.canMessage).toBe(true);
    // Reading it never goes to the Mac: answered from the account (the session; no messages until its Mac sends them).
    const snap = await t.failover.command("u1", t.mac(), "snapshot", { sessionId: SESSION });
    expect(snap).toEqual({ status: 202, body: { commandId: `cloud-snap-${SESSION}` } });
    const read = await t.failover.result("u1", `cloud-snap-${SESSION}`, async () => ({ machine: t.mac(), session: t.mac().sessions[0] }));
    expect(read!.body).toMatchObject({ status: "done", result: { session: { id: SESSION, title: "From the phone", accountCopy: true }, tail: [] } });

    expect(await t.send("Make it bold")).toMatchObject({ status: 202 });
    const conv = t.conversations.convs.get(SESSION)!;
    expect(conv.owner).toBe("u1");
    // No "earlier messages are on its Mac" line: its Mac sends the whole transcript to this conversation (session-account-sync.ts).
    expect(conv.messages.map((m) => [m.role, m.content])).toEqual([["user", "Make it bold"]]);
    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();
    expect((await t.state()).code?.[SESSION]).toMatchObject({ holder: "cloud", sessionId: SESSION, turns: 1 });
  });

  it("another account's conversation is never read or written", async () => {
    const t = setup();
    t.setMac(remoteSession());
    t.conversations.convs.set(SESSION, { owner: "u2", e2e: false, messages: [] });
    expect(await t.failover.command("u1", t.mac(), "snapshot", { sessionId: SESSION })).toBeNull();
    expect((await t.failover.statuses("u1", [t.mac()])).get(SESSION)!.reason).toBe("no_sync");
  });

  it("an account with end-to-end encrypted chats doesn't get a plaintext copy", async () => {
    const t = setup();
    t.setMac(remoteSession());
    t.conversations.accountE2EOn = true;
    expect(await t.send("hi")).toMatchObject({ status: 409, body: { error: "e2e" } });
    expect(t.conversations.convs.has(SESSION)).toBe(false);
  });

  it("a session a billing limit stops takes messages for its Mac and sends them when it's back", async () => {
    const t = setup({ funded: false });
    const sent: Array<{ agentId: string; action: string; args: Record<string, unknown> }> = [];
    t.failover.attach({ machinesFor: async () => [t.mac()], send: async (_u, agentId, action, args) => (sent.push({ agentId, action, args }), { status: 200, body: { commandId: "c1" } }) });
    const st = (await t.failover.statuses("u1", [t.mac()])).get(SESSION)!;
    expect(st).toMatchObject({ text: "Add cSats to continue in the cloud.", canMessage: true, reason: "unfunded" });
    // Other commands go to the (away) Mac: the route answers them at once.
    expect(await t.failover.command("u1", t.mac(), "cancel", { sessionId: SESSION })).toBeNull();
    expect(await t.send("Fix the footer")).toMatchObject({ status: 202 });
    expect(await t.send("And the header")).toMatchObject({ status: 202 });
    expect(t.messages().slice(-3).map((m) => [m.role, m.content])).toEqual([
      ["user", "Fix the footer"],
      ["system", "Add cSats to continue in the cloud. Your message is kept."],
      ["user", "And the header"],
    ]);
    // No machine names in the conversation (sessions are account items).
    expect(t.messages().some((m) => m.content.includes("MAW-MB-02"))).toBe(false);
    expect((await t.state()).codeQueue?.[CHAT]?.forMac).toEqual(["Fix the footer", "And the header"]);
    t.tick(10 * MIN);
    await t.failover.sweep();
    expect(sent).toEqual([]);
    expect((await t.state()).code).toBeUndefined();
    // Back: sent as one message, and the queue is cleared.
    t.setMac({ online: true });
    await t.failover.sweep();
    expect(sent).toEqual([{ agentId: "agent-mac", action: "message", args: { sessionId: SESSION, text: "Fix the footer\n\nAnd the header" } }]);
    expect((await t.state()).codeQueue).toBeUndefined();
  });

  it("checks only the session asked about", async () => {
    const t = setup();
    const many = machine({ sessions: Array.from({ length: 30 }, (_, i) => ({ sessionId: `${SESSION.slice(0, -2)}${String(i).padStart(2, "0")}`, projectId: "0123456789abcdef", title: `s${i}`, status: "idle", updatedAtMs: 0, pendingApprovals: 0, startedFrom: "phone" })) });
    let owners = 0;
    const orig = t.conversations.owner.bind(t.conversations);
    t.conversations.owner = async (id: string) => (owners++, orig(id));
    await t.failover.command("u1", many, "approve", { sessionId: many.sessions[3].sessionId, callId: "x", approved: true });
    expect(owners).toBeLessThanOrEqual(2);
  });
});

describe("A3: messages kept for an away Mac and Full access (security audit 2026-12-03)", () => {
  it("each kept message records whether it was stepped up; a Mac back in Full access gets only those, and a note asks to resend the rest", async () => {
    const t = setup({ funded: false });
    const sent: Array<{ agentId: string; action: string; args: Record<string, unknown>; opts?: unknown }> = [];
    t.failover.attach({ machinesFor: async () => [t.mac()], send: async (_u, agentId, action, args, opts) => (sent.push({ agentId, action, args, opts }), { status: 200, body: { commandId: "c1" } }) });
    expect(await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, text: "Unconfirmed", via: "web", stepUp: false })).toMatchObject({ status: 202 });
    expect(await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, text: "Confirmed", via: "web", stepUp: true })).toMatchObject({ status: 202 });
    expect((await t.state()).codeQueue?.[CHAT]).toMatchObject({ forMac: ["Unconfirmed", "Confirmed"], forMacStepUp: [false, true] });
    // Back, and the session was switched to Full access on the Mac meanwhile.
    t.setMac({ online: true, sessions: t.mac().sessions.map((s) => ({ ...s, mode: "full" })) });
    await t.failover.sweep();
    expect(sent).toEqual([{ agentId: "agent-mac", action: "message", args: { sessionId: SESSION, text: "Confirmed" }, opts: { stepUp: true } }]);
    expect(t.messages().at(-1)).toMatchObject({ role: "system", content: "1 message sent while this Mac was away wasn't run: the session is in Full access now. Send it again to run it." });
    expect((await t.state()).codeQueue).toBeUndefined();
  });

  it("none stepped up and the session in Full access: nothing is sent, only the note", async () => {
    const t = setup({ funded: false });
    const sent: unknown[] = [];
    t.failover.attach({ machinesFor: async () => [t.mac()], send: async (...a) => (sent.push(a), { status: 200, body: {} }) });
    await t.send("Old message from an older state");
    t.setMac({ online: true, sessions: t.mac().sessions.map((s) => ({ ...s, mode: "full" })) });
    await t.failover.sweep();
    expect(sent).toEqual([]);
    expect(t.messages().at(-1)?.content).toMatch(/^1 message sent while this Mac was away wasn't run/);
  });

  it("a session in a limited mode gets every kept message, as before (stepped up only if all were)", async () => {
    const t = setup({ funded: false });
    const sent: Array<{ args: Record<string, unknown>; opts?: unknown }> = [];
    t.failover.attach({ machinesFor: async () => [t.mac()], send: async (_u, _a, _act, args, opts) => (sent.push({ args, opts }), { status: 200, body: {} }) });
    await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, text: "One", via: "web", stepUp: true });
    await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, text: "Two", via: "web" });
    t.setMac({ online: true });
    await t.failover.sweep();
    expect(sent).toEqual([{ args: { sessionId: SESSION, text: "One\n\nTwo" }, opts: { stepUp: false } }]);
  });
});


/** A device with the account's chat key (the desktop's own crypto, so the portal is checked against it). */
async function device(): Promise<{ key: ChatKey; seal: (text: string, at: number) => Promise<{ messageId: string; createdAtMs: number; e2e: Envelope }>; open: (m: { messageId: string; role: string; e2e?: Record<string, unknown> }) => Promise<{ content: string; extra: Record<string, unknown> | null }> }> {
  const key = await chatKeyFromRaw("k_testkey0001", new Uint8Array(32).fill(7));
  const keys = (kid: string) => (kid === key.kid ? key : undefined);
  return {
    key,
    seal: async (text, at) => {
      const messageId = `cq-${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
      return { messageId, createdAtMs: at, e2e: await encryptMessage(key, CHAT, { messageId, role: "user", updatedAtMs: at, content: text }) };
    },
    open: async (m) => {
      const env = m.e2e as unknown as Envelope;
      return decryptMessage(await keysFor(keys, CHAT, env, undefined, m.role), CHAT, m, env);
    },
  };
}

describe("Code sessions in the cloud: end-to-end encrypted (docs/chat-e2e.md \"Cloud turns\")", () => {
  it("runs a sealed message with the device's turn key: history from the device, replies stored sealed, nothing in the clear", async () => {
    const seen: unknown[] = [];
    const t = setup({ e2e: true, turns: writeTurn, seen });
    const d = await device();
    // The snapshot tells devices the cloud can run it.
    const read = await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0], {});
    expect((read!.body as { session: { e2e?: boolean; e2eCloud?: boolean } }).session).toMatchObject({ e2e: true, e2eCloud: true });

    const text = "Make the footer purple-zebra";
    const msg = await d.seal(text, t.now());
    const cloud = { ...(await newTurnKey(d.key, CHAT)), history: [{ role: "user", content: "Make the header blue" }, { role: "assistant", content: "Done on the Mac." }, { role: "user", content: text }] };
    expect(await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: msg, cloud })).toMatchObject({ status: 202 });
    // Kept for the Mac too, in case it's back first.
    expect((await t.state()).codeE2E?.[CHAT]?.messages.map((m) => m.messageId)).toEqual([msg.messageId]);

    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();

    // The model saw the device's history (the new message last).
    const req = seen[0] as { messages: Array<{ role: string; content: string }> };
    expect(req.messages.filter((m) => m.role === "user").at(-1)!.content).toContain(text);
    // Everything the cloud stored for this turn is sealed under the turn key and opens on the device.
    const added = t.messages().slice(2);
    expect(added.length).toBeGreaterThanOrEqual(2);
    for (const m of added) {
      expect(m.content).toBe("");
      expect(m.e2e).toBeTruthy();
    }
    const replies = added.filter((m) => m.role === "assistant");
    expect((replies[0].e2e as { kid: string; w?: { kid: string } }).kid).toMatch(/^t_/);
    expect((replies[0].e2e as { w?: { kid: string } }).w?.kid).toBe(d.key.kid);
    const opened = await d.open(replies.at(-1)!);
    expect(opened.content).toContain("Made the header blue in src/header.css.");
    expect(opened.extra).toMatchObject({ ranIn: "cloud" });
    // A turn-key envelope claiming to be the user's is refused (only the cloud seals with a turn key).
    await expect(d.open({ ...replies.at(-1)!, role: "user" })).rejects.toThrow();
    // No words of the session in the account row or the commit; no longer kept for the Mac.
    const row = JSON.stringify([...t.rows.rows.values()]);
    expect(row).not.toContain("purple-zebra");
    expect(row).not.toContain("header.css");
    expect(t.log.join("\n")).not.toContain("purple-zebra");
    expect((await t.state()).codeE2E?.[CHAT]).toBeUndefined();
    expect((await t.state()).code?.[CHAT]).toMatchObject({ turns: 1, pendingAtMs: null });
  });

  it("a plain message is refused while the cloud holds an encrypted session", async () => {
    const t = setup({ e2e: true, turns: writeTurn });
    const d = await device();
    const msg = await d.seal("Go", t.now());
    await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: msg, cloud: { ...(await newTurnKey(d.key, CHAT)), history: [{ role: "user", content: "Go" }] } });
    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();
    expect((await t.state()).code?.[CHAT]).toBeTruthy();
    expect(await t.send("now in the clear")).toMatchObject({ status: 409, body: { error: "e2e" } });
    expect(t.messages().some((m) => m.content.includes("in the clear"))).toBe(false);
  });

  it("without a turn key it's kept for the Mac; a malformed one is refused", async () => {
    const t = setup({ e2e: true, turns: writeTurn });
    const d = await device();
    const msg = await d.seal("Later", t.now());
    expect(await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: msg })).toMatchObject({ status: 202 });
    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();
    expect((await t.state()).code).toBeUndefined();
    expect(t.log).not.toContain("fly:create");
    const bad = await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: await d.seal("x", t.now()), cloud: { turnKid: "k_nope", turnKey: "x", wrap: {}, history: [] } });
    expect(bad).toMatchObject({ status: 400 });
  });

  it("another portal machine never runs it without the key; a lease left waiting with no key anywhere is dropped with a note", async () => {
    const t = setup({ e2e: true, turns: writeTurn });
    const d = await device();
    await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: await d.seal("Go", t.now()), cloud: { ...(await newTurnKey(d.key, CHAT)), history: [{ role: "user", content: "Go" }] } });
    // Another portal machine (same rows, no key in memory) sweeps: it doesn't take it.
    const other = new CodeFailover((t.failover as unknown as { d: ConstructorParameters<typeof CodeFailover>[0] }).d);
    other.attach({ machinesFor: async () => [t.mac()] });
    t.tick(2 * MIN);
    await other.sweep();
    await other.idle();
    // It may take the lease (any machine can), but never makes a workspace or runs it without the key.
    expect((await t.state()).code?.[CHAT]?.turns ?? 0).toBe(0);
    expect(t.log).not.toContain("fly:create");
    // Still kept for the Mac.
    expect((await t.state()).codeE2E?.[CHAT]?.messages).toHaveLength(1);
    // A lease waiting for a turn whose key went with a restarted machine.
    const row = (await t.rows.getKeyedRow("cloudfailover:u1"))!;
    const st = parseAccountState(row.state);
    const nowMs = t.now();
    const lease = { holder: "cloud" as const, epoch: st.epoch + 1, sinceMs: nowMs, untilMs: nowMs + 10 * MIN, agentId: "agent-mac", sessionId: SESSION, machineName: "MAW-MB-02", repo: "acme/site", branch: "feature-x", workBranch: "edgecoder/cloud/11111111-222", mode: "auto-edits", turns: 0, commits: 0, pendingAtMs: nowMs };
    await t.rows.compareAndSetKeyedRow("cloudfailover:u1", row.version, { ...st, epoch: lease.epoch, codeQueue: undefined, code: { [CHAT]: lease } }, nowMs);
    await other.sweep();
    await other.idle();
    expect((await t.state()).code?.[CHAT]).toMatchObject({ pendingAtMs: nowMs, turns: 0 });
    t.tick(3 * MIN);
    await other.sweep();
    await other.idle();
    expect((await t.state()).code?.[CHAT]).toMatchObject({ pendingAtMs: null, turns: 0 });
    expect(t.messages().at(-1)).toMatchObject({ role: "system", extra: { cloudNotice: "e2e_lost" } });
    expect(t.log).not.toContain("fly:create");
  });
});

/** An approved device of the account (the desktop's own crypto): it opens web turns with its device key. */
async function approvedDevice(chat: ChatKey, deviceId = "d_desktop0001"): Promise<{ deviceId: string; pair: DeviceKeyPair; open: (conv: string, m: { messageId: string; role: string; e2e?: Record<string, unknown> }) => Promise<{ content: string; extra: Record<string, unknown> | null }> }> {
  const pair = await generateDeviceKeyPair();
  const keys = (kid: string) => (kid === chat.kid ? chat : undefined);
  return {
    deviceId,
    pair,
    open: async (conv, m) => {
      const env = m.e2e as unknown as Envelope;
      return decryptMessage(await keysFor(keys, conv, env, undefined, m.role, { deviceId, device: pair }), conv, m, env);
    },
  };
}

/** What the web page makes for a web turn: a `w_` id and 32 random bytes (pages/code-session.ts webTurnNew). */
function webTurnKey(): { turnKid: string; turnKey: string } {
  const raw = new Uint8Array(32);
  const id = new Uint8Array(12);
  globalThis.crypto.getRandomValues(raw);
  globalThis.crypto.getRandomValues(id);
  return { turnKid: `w_${b64u(id)}`, turnKey: b64u(raw) };
}

/** The web page reading back a turn it sent, with only the turn key it kept (pages/code-session.ts webTurnOpen). */
async function webOpen(conv: string, turn: { turnKid: string; turnKey: string }, m: { messageId: string; role: string; e2e?: Record<string, unknown> }) {
  const k = await chatKeyFromRaw(turn.turnKid, Buffer.from(turn.turnKey, "base64url"));
  return decryptMessage((kid) => (kid === turn.turnKid ? k : undefined), conv, m, m.e2e as unknown as Envelope);
}

describe("Code sessions in the cloud: web turns for encrypted sessions (docs/chat-e2e.md \"Web turns\")", () => {
  it("the web sends to an encrypted session whose Mac is away: sealed under the web's key, wrapped to every device, never kept for the Mac", async () => {
    const seen: unknown[] = [];
    const t = setup({ e2e: true, anywhere: true, turns: writeTurn, seen });
    const d = await device();
    const a = await approvedDevice(d.key);
    const b = await approvedDevice(d.key, "d_iphone000001");
    t.conversations.devices = [{ deviceId: a.deviceId, publicKey: a.pair.publicKey }, { deviceId: b.deviceId, publicKey: b.pair.publicKey }];
    // The snapshot tells the web it can send.
    const read = await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0], {});
    expect((read.body as { session: Record<string, unknown> }).session).toMatchObject({ e2e: true, e2eCloud: true, e2eWeb: true });
    const text = "Make the footer teal-giraffe";
    const turn = webTurnKey();
    const sent = await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, text, webTurn: { ...turn, history: [{ role: "user", content: text }] }, via: "web" });
    expect(sent).toMatchObject({ status: 202 });
    // Another web turn while this one waits: refused (its history couldn't include this one).
    const second = webTurnKey();
    expect(await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, text: "And the header", webTurn: { ...second, history: [{ role: "user", content: "And the header" }] } })).toMatchObject({ status: 409, body: { error: "e2e_waiting" } });
    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();

    // The model saw the web's message; nothing is kept for the Mac.
    const req = seen[0] as { messages: Array<{ role: string; content: string }> };
    expect(req.messages.filter((m) => m.role === "user").at(-1)!.content).toContain(text);
    expect((await t.state()).codeE2E?.[CHAT]?.messages ?? []).toHaveLength(0);
    // Everything stored is sealed: the web's message and the cloud's replies, under the web's key, with wraps for both devices.
    const added = t.messages().slice(2);
    expect(added.length).toBeGreaterThanOrEqual(3);
    for (const m of added) {
      expect(m.content).toBe("");
      expect((m.e2e as { kid: string }).kid).toBe(turn.turnKid);
      expect(Object.keys((m.e2e as { pw: Record<string, unknown> }).pw).sort()).toEqual([a.deviceId, b.deviceId].sort());
      expect((m.e2e as { w?: unknown }).w).toBeUndefined();
    }
    const mine = added.find((m) => m.role === "user")!;
    expect(await a.open(CHAT, mine)).toMatchObject({ content: text, extra: { via: "web" } });
    expect((await b.open(CHAT, added.filter((m) => m.role === "assistant").at(-1)!)).content).toContain("Made the header blue in src/header.css.");
    // The web reads its turn back with the key it kept.
    expect((await webOpen(CHAT, turn, mine)).content).toBe(text);
    // Another device's wrap doesn't open for this one; another conversation doesn't open at all.
    const c = await approvedDevice(d.key, a.deviceId);
    await expect(c.open(CHAT, mine)).rejects.toThrow();
    await expect(a.open("chat-other123", mine)).rejects.toThrow();
    // Nothing in the clear in the account row or the log.
    const row = JSON.stringify([...t.rows.rows.values()]);
    expect(row).not.toContain("teal-giraffe");
    expect(row).not.toContain(turn.turnKey);
    expect(t.log.join("\n")).not.toContain("teal-giraffe");
  });

  it("refused while a device's sealed message waits for the Mac: the web turn would run ahead of it without it", async () => {
    const t = setup({ e2e: true, anywhere: true, turns: writeTurn });
    const d = await device();
    const a = await approvedDevice(d.key);
    t.conversations.devices = [{ deviceId: a.deviceId, publicKey: a.pair.publicKey }];
    await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: await d.seal("For the Mac", t.now()) });
    expect((await t.state()).codeE2E?.[CHAT]?.messages).toHaveLength(1);
    const turn = webTurnKey();
    expect(await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, text: "Go", webTurn: { ...turn, history: [{ role: "user", content: "Go" }] } })).toMatchObject({ status: 409, body: { error: "e2e_waiting" } });
    // Nothing of it stored; the kept message stays kept, in order.
    expect(t.messages().some((m) => (m.e2e as { kid?: string } | undefined)?.kid === turn.turnKid)).toBe(false);
    expect((await t.state()).codeE2E?.[CHAT]?.messages).toHaveLength(1);
  });

  it("refused: with the switch off, with no approved device, a mismatched history, a session that isn't encrypted, or the Mac back", async () => {
    const turn = webTurnKey();
    const args = (text: string, history?: unknown[]) => ({ sessionId: SESSION, text, webTurn: { ...turn, history: history ?? [{ role: "user", content: text }] } });
    const off = setup({ e2e: true, turns: writeTurn });
    off.conversations.devices = [{ deviceId: "d_desktop0001", publicKey: (await generateDeviceKeyPair()).publicKey }];
    expect(await off.failover.command("u1", off.mac(), "message", args("Go"))).toMatchObject({ status: 409, body: { error: "e2e" } });
    const t = setup({ e2e: true, anywhere: true, turns: writeTurn });
    expect(await t.failover.command("u1", t.mac(), "message", args("Go"))).toMatchObject({ status: 409, body: { error: "no_devices" } });
    expect((await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0], {})).body.session).not.toHaveProperty("e2eWeb");
    t.conversations.devices = [{ deviceId: "d_desktop0001", publicKey: (await generateDeviceKeyPair()).publicKey }];
    expect(await t.failover.command("u1", t.mac(), "message", args("Go", [{ role: "user", content: "Something else" }]))).toMatchObject({ status: 400 });
    expect(await t.failover.command("u1", t.mac(), "message", { ...args("Go"), webTurn: { ...turn, turnKid: "t_aaaaaaaaaaaaaaaa" } })).toMatchObject({ status: 400 });
    t.setMac({ online: true });
    expect(await t.failover.command("u1", t.mac(), "message", args("Go"))).toMatchObject({ status: 409, body: { error: "agent_connected" } });
    const plain = setup({ anywhere: true, turns: writeTurn });
    plain.conversations.devices = t.conversations.devices;
    expect(await plain.failover.command("u1", plain.mac(), "message", args("Go"))).toMatchObject({ status: 409, body: { error: "e2e_off" } });
    // Nothing stored by any of them.
    expect(t.messages().some((m) => m.e2e)).toBe(false);
    expect(t.log).not.toContain("fly:create");
  });
});

describe("Code sessions in the cloud: started encrypted (docs/chat-e2e.md \"Sessions started in the cloud\")", () => {
  it("an encrypted account starts a cloud session; the device's sealed first message runs with its turn key; plaintext is refused", async () => {
    const seen: unknown[] = [];
    const t = setup({ anywhere: true, turns: writeTurn, seen });
    t.conversations.accountE2EOn = true;
    // A plaintext first message (an older app) is refused; the session starts empty, with no title in the clear.
    expect(await t.failover.createCloudSession("u1", { repo: "acme/site", text: "Add a footer" })).toMatchObject({ status: 409, body: { error: "e2e_first_message" } });
    const r = await t.failover.createCloudSession("u1", { repo: "acme/site", title: "Secret plan", mode: "auto-edits" });
    expect(r.status).toBe(201);
    // The client is told the title wasn't kept (the web says so in one line).
    expect(r.body).toMatchObject({ e2e: true, titleKept: false });
    const id = r.body.sessionId as string;
    const st = await t.state();
    expect(st.cloudSessions?.[id]).toMatchObject({ e2e: true, title: "" });
    expect(JSON.stringify([...t.rows.rows.values()])).not.toContain("Secret plan");
    const view = (await t.failover.cloudView("u1"))!;
    const s = view.machine.sessions.find((x) => x.sessionId === id)!;
    // Listed by its repository's name until a device opens its sealed title.
    expect(s.title).toBe("site");
    const read = await t.failover.accountRead("u1", view.machine, s, {});
    expect((read.body as { session: Record<string, unknown> }).session).toMatchObject({ e2e: true, e2eCloud: true });

    // A device with the key: the first message sealed for the session's own conversation, with a turn key.
    const chat = await chatKeyFromRaw("k_testkey0001", new Uint8Array(32).fill(7));
    const text = "Add a footer, mauve-otter";
    const messageId = "cq-first-message-1";
    const e2e = await encryptMessage(chat, id, { messageId, role: "user", updatedAtMs: t.now(), content: text });
    const cloud = { ...(await newTurnKey(chat, id)), history: [{ role: "user", content: text }] };
    // No turn key: nothing could run it (there's no Mac to keep it for).
    expect(await t.failover.command("u1", view.machine, "message", { sessionId: id, e2e: { messageId, createdAtMs: t.now(), e2e } })).toMatchObject({ status: 409, body: { error: "update_app" } });
    expect(await t.failover.command("u1", view.machine, "message", { sessionId: id, e2e: { messageId, createdAtMs: t.now(), e2e }, cloud })).toMatchObject({ status: 202 });
    await t.failover.idle();
    const req = seen[0] as { messages: Array<{ role: string; content: string }> };
    expect(req.messages.filter((m) => m.role === "user").at(-1)!.content).toContain(text);
    const msgs = t.conversations.convs.get(id)!.messages;
    expect(msgs.every((m) => m.content === "" && !!m.e2e)).toBe(true);
    const reply = msgs.filter((m) => m.role === "assistant").at(-1)!;
    const keys = (kid: string) => (kid === chat.kid ? chat : undefined);
    const env = reply.e2e as unknown as Envelope;
    expect((await decryptMessage(await keysFor(keys, id, env, undefined, "assistant"), id, reply, env)).content).toContain("Made the header blue");
    // Not kept for any Mac; nothing in the clear.
    expect((await t.state()).codeE2E).toBeUndefined();
    expect(JSON.stringify([...t.rows.rows.values()])).not.toContain("mauve-otter");
    // A plain message to it is refused.
    const v2 = (await t.failover.cloudView("u1"))!;
    expect(await t.failover.command("u1", v2.machine, "message", { sessionId: id, text: "in the clear" })).toMatchObject({ status: 409, body: { error: "e2e" } });
    // A sealed title is kept for devices to open.
    const e2eTitle = await encryptField(chat, id, "title", "Footer work");
    expect(await t.failover.setCloudE2ETitle("u1", id, e2eTitle as unknown as Record<string, unknown>)).toMatchObject({ status: 202 });
    expect(t.conversations.titles.get(id)).toEqual(e2eTitle);
  });

  it("the web sends a cloud session's first message as a web turn", async () => {
    const seen: unknown[] = [];
    const t = setup({ anywhere: true, turns: writeTurn, seen });
    t.conversations.accountE2EOn = true;
    const chat = await chatKeyFromRaw("k_testkey0001", new Uint8Array(32).fill(7));
    const a = await approvedDevice(chat);
    t.conversations.devices = [{ deviceId: a.deviceId, publicKey: a.pair.publicKey }];
    const id = (await t.failover.createCloudSession("u1", { mode: "auto-edits" })).body.sessionId as string;
    const view = (await t.failover.cloudView("u1"))!;
    const s = view.machine.sessions.find((x) => x.sessionId === id)!;
    expect(((await t.failover.accountRead("u1", view.machine, s, {})).body as { session: Record<string, unknown> }).session).toMatchObject({ e2e: true, e2eWeb: true });
    const turn = webTurnKey();
    expect(await t.failover.command("u1", view.machine, "message", { sessionId: id, text: "Start a README", webTurn: turn })).toMatchObject({ status: 202 });
    await t.failover.idle();
    expect((seen[0] as { messages: Array<{ role: string; content: string }> }).messages.filter((m) => m.role === "user").at(-1)!.content).toContain("Start a README");
    const msgs = t.conversations.convs.get(id)!.messages;
    expect(msgs.every((m) => m.content === "" && (m.e2e as { kid: string }).kid === turn.turnKid)).toBe(true);
    expect((await a.open(id, msgs.find((m) => m.role === "user")!)).content).toBe("Start a README");
  });

  it("with the switch off nothing changes: an encrypted account can't start one; older cloud sessions stay plaintext", async () => {
    const t = setup({ turns: writeTurn });
    t.conversations.accountE2EOn = true;
    expect((await t.failover.createCloudSession("u1", { repo: "acme/site" })).body.error).toBe("e2e");
    // A cloud session from before the account turned E2E on: not marked encrypted, even with the switch on.
    const on = setup({ anywhere: true, turns: writeTurn });
    const id = (await on.failover.createCloudSession("u1", { repo: "acme/site" })).body.sessionId as string;
    on.conversations.accountE2EOn = true;
    const view = (await on.failover.cloudView("u1"))!;
    const s = view.machine.sessions.find((x) => x.sessionId === id)!;
    expect(((await on.failover.accountRead("u1", view.machine, s, {})).body as { session: Record<string, unknown> }).session).not.toHaveProperty("e2e");
    expect((await on.failover.setCloudE2ETitle("u1", id, {})).status).toBe(409);
  });
});


describe("Code sessions run in the cloud whenever their Mac is away (owner, 2026-12-15)", () => {
  /** An e2e account's Mac session that never synced an account copy, its Mac away for days (the owner's TestFlight 75 case). */
  function awaySetup(opts: Parameters<typeof setup>[0] = {}) {
    const t = setup({ e2e: true, ...opts });
    t.conversations.convs.delete(CHAT);
    t.conversations.accountE2EOn = true;
    t.tick(7 * 24 * 60 * MIN);
    return t;
  }
  type Read = { session: Record<string, unknown>; tail: unknown[] };

  it("an encrypted session with no GitHub, no remote and no synced copy: devices seal with a turn key, the cloud runs it at once and the reply comes back sealed", async () => {
    const seen: unknown[] = [];
    const t = awaySetup({ github: false, seen, turns: [[{ delta: "I can't see the repository's pull requests from here." }, { done: true, cSatsSpent: 0.5 }]] });
    t.setMac({ projects: [{ projectId: "0123456789abcdef", branch: "main" }] });
    // The read tells devices to seal with a turn key: no reason, no waiting line.
    const read = (await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0], {})).body as unknown as Read & { synced: boolean };
    expect(read.synced).toBe(false);
    expect(read.session).toMatchObject({ e2e: true, e2eCloud: true });
    expect(read.session.e2eCloudBlock).toBeUndefined();
    expect(read.session.e2eAway).toBeUndefined();
    expect(JSON.stringify(read)).not.toMatch(/computer is back|Waiting for its computer/);
    const st = (await t.failover.statuses("u1", [t.mac()])).get(SESSION)!;
    expect(st).toMatchObject({ canMessage: true });
    expect(st.reason).toBeUndefined();

    const d = await device();
    const text = "what open PRs do we have?";
    const msg = await d.seal(text, t.now());
    const cloud = { ...(await newTurnKey(d.key, CHAT)), history: [{ role: "user", content: text }] };
    expect(await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: msg, cloud })).toMatchObject({ status: 202 });
    // Its Mac has been away past the grace period: the turn starts now, no sweep needed.
    await t.failover.idle();
    expect(t.log).toContain("fly:create");
    expect(t.log).toContain("exec:/v1/init");
    expect(t.log).not.toContain("exec:/v1/clone");
    // The cloud started the account copy; everything in it is sealed.
    const conv = t.conversations.convs.get(CHAT)!;
    expect(conv.owner).toBe("u1");
    for (const m of conv.messages) expect(m.e2e).toBeTruthy();
    expect(JSON.stringify(conv)).not.toContain("open PRs");
    const reply = conv.messages.filter((m) => m.role === "assistant").at(-1)!;
    const opened = await d.open(reply);
    expect(opened.content.split("\n")[0]).toBe("The repo isn't in the cloud yet: this folder isn't on GitHub, so this ran without its files.");
    expect(opened.content).toContain("I can't see the repository's pull requests from here.");
    expect((seen[0] as { messages: Array<{ role: string; content: string }> }).messages.at(-1)!.content).toContain(text);
    expect((await t.state()).code?.[CHAT]).toMatchObject({ turns: 1, pendingAtMs: null });
    // Never a double turn: nothing waits, and a sweep doesn't run it again.
    expect((await t.state()).codeE2E?.[CHAT]).toBeUndefined();
    const creates = t.log.filter((l) => l === "fly:create").length;
    await t.failover.sweep();
    await t.failover.idle();
    expect(t.log.filter((l) => l === "fly:create").length).toBe(creates);
    expect(conv.messages.filter((m) => m.role === "assistant")).toHaveLength(1);
  });

  it("a GitHub remote but no GitHub connection: a public repository is cloned; one that can't be is run without, with Connect GitHub first", async () => {
    const t = awaySetup({ github: false, turns: [[{ delta: "Answered from the conversation." }, { done: true, cSatsSpent: 0.5 }]] });
    // The clone fails (a private repository and no token).
    const fetch = (t.manager as unknown as { fetch: FetchLike }).fetch;
    (t.manager as unknown as { fetch: FetchLike }).fetch = async (url, init) => (new URL(url).pathname === "/v1/clone" ? { status: 502, json: async () => ({ error: "clone_failed", message: "clone failed: repository not found" }), text: async () => "" } : fetch(url, init));
    const d = await device();
    const msg = await d.seal("Summarize the README", t.now());
    expect(await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: msg, cloud: { ...(await newTurnKey(d.key, CHAT)), history: [{ role: "user", content: "Summarize the README" }] } })).toMatchObject({ status: 202 });
    await t.failover.idle();
    expect(t.log).toContain("exec:/v1/init");
    const reply = t.conversations.convs.get(CHAT)!.messages.filter((m) => m.role === "assistant").at(-1)!;
    const opened = await d.open(reply);
    expect(opened.content.split("\n")[0]).toBe("The repo isn't in the cloud yet, so this ran without its files. [Connect GitHub](https://edgecoder.io/portal/settings#profile) to work on it here.");
    expect(opened.content).toContain("Answered from the conversation.");
    expect((await t.store.liveForSession("u1", CHAT))?.repo).toBe("");
  });

  it("a plain session with no GitHub connection runs too (a public repo is cloned without a token)", async () => {
    const t = setup({ github: false, turns: [[{ delta: "Done." }, { done: true, cSatsSpent: 0.5 }]] });
    t.setMac({ updatedAtMs: 0 });
    expect((await t.failover.statuses("u1", [t.mac()])).get(SESSION)!.reason).toBeUndefined();
    await t.send("Fix the footer");
    await t.failover.idle();
    expect(t.log).toContain("exec:/v1/clone");
    expect(t.messages().at(-1)).toMatchObject({ role: "assistant", content: "Done." });
  });

  it("the account's failover switch and the Mac's phone controls don't stop it", async () => {
    const t = awaySetup();
    t.setMac({ controls: "view" });
    await t.rows.compareAndSetKeyedRow("cloudfailover:u1", null, { enabled: false }, t.now());
    const session = ((await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0], {})).body as unknown as Read).session;
    expect(session).toMatchObject({ e2e: true, e2eCloud: true });
    expect(session.e2eCloudBlock).toBeUndefined();
  });

  it("only billing and abuse limits stop it: said in one line with the fix, the message kept (and devices still seal with a turn key)", async () => {
    const unfunded = awaySetup({ funded: false });
    const session = ((await unfunded.failover.accountRead("u1", unfunded.mac(), unfunded.mac().sessions[0], {})).body as unknown as Read).session;
    expect(session).toMatchObject({ e2eCloud: true, e2eCloudBlock: "unfunded", e2eAway: "Add cSats to continue in the cloud." });
    const budget = awaySetup({ capsFor: async () => ({ accountCSatsPerDay: 0, maxPerAccount: 2 }) });
    expect(((await budget.failover.accountRead("u1", budget.mac(), budget.mac().sessions[0], {})).body as unknown as Read).session).toMatchObject({ e2eCloudBlock: "budget", e2eAway: "Today's cloud budget is spent; it resets at 00:00 UTC." });
  });

  it("the cloud off on this server is said in one line (never a wait for its computer)", async () => {
    const t = awaySetup();
    const off = new CodeFailover({ ...(t.failover as unknown as { d: ConstructorParameters<typeof CodeFailover>[0] }).d, failover: { enabled: false, graceMs: 10 * MIN, messageGraceMs: 2 * MIN } });
    const session = ((await off.accountRead("u1", t.mac(), t.mac().sessions[0], {})).body as unknown as Read).session;
    expect(session).toMatchObject({ e2e: true, e2eCloudBlock: "server_off", e2eAway: "The cloud isn't on for this server." });
  });

  it("a sealed message sent while a billing limit stops it is kept, never lost, and runs in the cloud once it's lifted", async () => {
    let funded = false;
    const t = awaySetup({ isFunded: () => funded, turns: [[{ delta: "Ran after the top-up." }, { done: true, cSatsSpent: 0.5 }]] });
    const d = await device();
    const msg = await d.seal("what open PRs do we have?", t.now());
    expect(await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: msg, cloud: { ...(await newTurnKey(d.key, CHAT)), history: [{ role: "user", content: "what open PRs do we have?" }] } })).toMatchObject({ status: 202 });
    await t.failover.idle();
    expect(t.log).not.toContain("fly:create");
    expect((await t.state()).codeE2E?.[CHAT]?.messages.map((m) => m.messageId)).toEqual([msg.messageId]);
    const read = (await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0], {})).body as unknown as Read;
    expect(read.session).toMatchObject({ queued: 1, e2eCloudBlock: "unfunded" });
    expect(read.tail).toHaveLength(1);
    expect(JSON.stringify(t.conversations.convs.get(CHAT))).not.toContain("open PRs");
    expect((await t.failover.statuses("u1", [t.mac()])).get(SESSION)!).toMatchObject({ text: "Add cSats to continue in the cloud.", reason: "unfunded", canMessage: true });
    // Topped up: the next sweep runs it (the key is still on this machine), once.
    funded = true;
    (t.failover as unknown as { accountCache: Map<string, unknown> }).accountCache.clear();
    await t.failover.sweep();
    await t.failover.idle();
    expect(t.log).toContain("fly:create");
    const replies = t.conversations.convs.get(CHAT)!.messages.filter((m) => m.role === "assistant");
    expect(replies).toHaveLength(1);
    expect((await d.open(replies[0])).content).toContain("Ran after the top-up.");
    expect((await t.state()).codeE2E?.[CHAT]).toBeUndefined();
  });

  it("a held sealed turn isn't dropped when another portal machine (without its key) sweeps first after the limit is lifted", async () => {
    let funded = false;
    const t = awaySetup({ isFunded: () => funded, turns: [[{ delta: "Ran on the machine with the key." }, { done: true, cSatsSpent: 0.5 }]] });
    const d = await device();
    const msg = await d.seal("what open PRs do we have?", t.now());
    expect(await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: msg, cloud: { ...(await newTurnKey(d.key, CHAT)), history: [{ role: "user", content: "what open PRs do we have?" }] } })).toMatchObject({ status: 202 });
    await t.failover.idle();
    // Topped up five minutes later; another portal machine (same rows, no key in its memory) sweeps first.
    t.tick(5 * MIN);
    funded = true;
    (t.failover as unknown as { accountCache: Map<string, unknown> }).accountCache.clear();
    const other = new CodeFailover((t.failover as unknown as { d: ConstructorParameters<typeof CodeFailover>[0] }).d);
    other.attach({ machinesFor: async () => [t.mac()] });
    await other.sweep();
    await other.idle();
    const lost = () => t.conversations.convs.get(CHAT)!.messages.filter((m) => m.role === "system" && JSON.stringify(m).includes("e2e_lost"));
    expect(lost()).toHaveLength(0);
    expect((await t.state()).code?.[CHAT]?.pendingAtMs).not.toBeNull();
    // The machine with the key runs it at its next sweep, once.
    t.tick(30_000);
    await t.failover.sweep();
    await t.failover.idle();
    const replies = t.conversations.convs.get(CHAT)!.messages.filter((m) => m.role === "assistant");
    expect(replies).toHaveLength(1);
    expect((await d.open(replies[0])).content).toContain("Ran on the machine with the key.");
    expect(lost()).toHaveLength(0);
  });

  it("the Mac comes back mid-turn: the cloud turn stops at its next step, the session is handed back, and its later turns go to the Mac", async () => {
    const t = awaySetup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    (t.failover as unknown as { d: { inference: CloudInference } }).d.inference = {
      async open() {
        return {
          where: "Fake",
          backend: async function* () {
            calls++;
            if (calls === 1) {
              yield { toolCalls: [{ function: { name: "write_file", arguments: { path: "a.txt", content: "a" } } }] } as ChatPiece;
              yield { done: true, cSatsSpent: 0.5 } as ChatPiece;
              await gate;
              return;
            }
            yield { delta: "Should not run." } as ChatPiece;
            yield { done: true, cSatsSpent: 0.5 } as ChatPiece;
          },
        };
      },
    };
    const d = await device();
    await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: await d.seal("Make it blue", t.now()), cloud: { ...(await newTurnKey(d.key, CHAT)), history: [{ role: "user", content: "Make it blue" }] } });
    await new Promise((r) => setTimeout(r, 20));
    expect((await t.state()).code?.[CHAT]?.turn).toBeTruthy();
    // Back while the turn runs: the sweep asks it to stop; its next step sees that.
    t.setMac({ online: true, updatedAtMs: t.now() });
    await t.failover.sweep();
    expect((await t.state()).code?.[CHAT]?.cancel).toBe(true);
    release();
    await t.failover.idle();
    await t.failover.sweep();
    expect((await t.state()).code?.[CHAT]).toBeUndefined();
    expect(calls).toBe(1);
    // Its next message goes to the Mac (the route sends it there).
    expect(await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, text: "hi" })).toBeNull();
  });

  it("an online Mac still gets its turns", async () => {
    const t = awaySetup();
    t.setMac({ online: true, updatedAtMs: t.now() });
    const d = await device();
    expect(await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: await d.seal("x", t.now()), cloud: { ...(await newTurnKey(d.key, CHAT)), history: [{ role: "user", content: "x" }] } })).toMatchObject({ status: 409, body: { error: "agent_connected" } });
    expect(t.log).not.toContain("fly:create");
  });
});

describe("Code sessions in the cloud: the account's idle workspaces make room", () => {
  it("a new session's turn evicts the account's least recently used idle workspace instead of saying it's full", async () => {
    const t = setup({ turns: writeTurn });
    t.setMac({ updatedAtMs: 0 });
    const now = t.now();
    for (const [i, key] of ["old-a", "old-b"].entries()) {
      await t.store.insert({ id: `ws_old${i}`, userId: "u1", sessionKey: key, machineId: `mold${i}`, state: "suspended", secretSealed: null, leaseEpoch: 1, repo: "acme/x", branch: null, workBranch: "edgecoder/cloud/old", createdAtMs: now - (10 - i) * MIN, lastUsedAtMs: now - (10 - i) * MIN, runningSinceMs: null, runningMs: 0, costCSats: 0, dayStartMs: 0, dayCSats: 0, endedAtMs: null });
    }
    expect((await t.failover.statuses("u1", [t.mac()])).get(SESSION)!.reason).toBeUndefined();
    await t.send("Make it blue");
    await t.failover.idle();
    expect((await t.store.get("ws_old0"))?.state).toBe("destroyed");
    expect((await t.store.get("ws_old1"))?.state).toBe("suspended");
    expect(t.messages().at(-1)).toMatchObject({ role: "assistant", content: "Made the header blue in src/header.css." });
  });
});
