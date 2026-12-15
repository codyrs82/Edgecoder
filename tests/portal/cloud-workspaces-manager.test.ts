import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BotSecrets } from "../../src/portal/cloud-bots/secrets.js";
import { FlyMachines, type FetchLike } from "../../src/portal/cloud-workspaces/fly.js";
import {
  CODE_BLOCK_TEXT, cloudMode, codeBlock, codeBlockLine, continuingText, editPolicy, handbackText, idleAction, workBranchFor, workspaceConfigFromEnv, workspaceCostCSats,
  WORKSPACE_IDLE_DESTROY_MS, WORKSPACE_IDLE_SUSPEND_MS, workspaceImage, type CodeBlockInput,
} from "../../src/portal/cloud-workspaces/logic.js";
import { WorkspaceManager } from "../../src/portal/cloud-workspaces/manager.js";
import { MemoryWorkspaceStore } from "../../src/portal/cloud-workspaces/store.js";

const KEY = Buffer.alloc(32, 7);
const MIN = 60_000;

/** A fake Fly Machines API and executor: records every call. */
function fakeFly() {
  const calls: Array<{ method: string; url: string; body?: any; headers: Record<string, string> }> = [];
  const machines = new Map<string, { state: string; env: Record<string, string> }>();
  let n = 0;
  const fetch: FetchLike = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, url, body, headers: init.headers });
    const reply = (status: number, json: unknown) => ({ status, json: async () => json, text: async () => JSON.stringify(json) });
    const m = /\/apps\/([^/]+)\/machines(?:\/([^/?]+))?(?:\/(\w+))?/.exec(url);
    if (m) {
      if (init.headers.authorization !== "Bearer fly-token") return reply(401, { error: "unauthorized" });
      const [, , id, action] = m;
      if (init.method === "POST" && !id) {
        const mid = `m${++n}`;
        machines.set(mid, { state: "started", env: body.config.env });
        return reply(200, { id: mid, state: "created" });
      }
      const mach = id ? machines.get(id) : undefined;
      if (!mach) return reply(404, { error: "not found" });
      if (action === "wait") return reply(200, { ok: true });
      if (action === "suspend") return (mach.state = "suspended"), reply(200, {});
      if (action === "start") return (mach.state = "started"), reply(200, {});
      if (init.method === "DELETE") return machines.delete(id!), reply(200, {});
      return reply(200, { id, state: mach.state });
    }
    // The executor, through Fly's proxy.
    const instance = init.headers["fly-force-instance-id"];
    const mach = machines.get(instance);
    if (!mach) return reply(502, { error: "no instance" });
    const auth = init.headers.authorization ?? "";
    if (createHash("sha256").update(auth.replace(/^Bearer /, "")).digest("hex") !== mach.env.WORKSPACE_TOKEN_SHA256) return reply(401, { error: "unauthorized" });
    if (url.endsWith("/v1/clone")) return reply(200, { head: "abc", branch: body.workBranch });
    if (url.endsWith("/v1/read")) return reply(200, { content: "hello" });
    return reply(404, { error: "not_found" });
  };
  return { fetch, calls, machines };
}

function setup(over: Partial<ReturnType<typeof workspaceConfigFromEnv>> = {}, extra: { maxPerAccountFor?: (userId: string) => Promise<number | null> } = {}) {
  let clock = Date.UTC(2026, 10, 30, 12, 0, 0);
  const fly = fakeFly();
  const config = { ...workspaceConfigFromEnv({ CLOUD_WORKSPACES_ENABLED: "on", FLY_WORKSPACES_TOKEN: "fly-token" }), ...over };
  const store = new MemoryWorkspaceStore();
  const manager = new WorkspaceManager({
    config,
    store,
    fly: new FlyMachines({ app: config.app, token: "fly-token", fetch: fly.fetch }),
    secrets: new BotSecrets(KEY),
    fetch: fly.fetch,
    now: () => clock,
    ...extra,
  });
  const open = (sessionKey = "conv-aaaaaaaa", userId = "u1") =>
    manager.open({ userId, sessionKey, repo: "acme/site", branch: "main", workBranch: workBranchFor(sessionKey), leaseEpoch: 1, token: "gho_secret" });
  return { manager, store, fly, config, open, tick: (ms: number) => (clock += ms), now: () => clock };
}

describe("workspace manager (Fly Machines API mocked)", () => {
  it("creates one machine per session, gives it only the secret's hash, and clones", async () => {
    const t = setup();
    const r = await t.open();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.workspace.state).toBe("running");
    const create = t.fly.calls.find((c) => c.method === "POST" && c.url.endsWith("/apps/edgecoder-workspaces/machines"))!;
    expect(create.url.startsWith("https://api.machines.dev/v1/apps/edgecoder-workspaces/machines")).toBe(true);
    expect(create.body.config.guest).toEqual({ cpu_kind: "shared", cpus: 2, memory_mb: 2048 });
    expect(create.body.config.services[0].ports[0]).toEqual({ port: 443, handlers: ["tls", "http"] });
    expect(Object.keys(create.body.config.env).sort()).toEqual(["WORKSPACE_ID", "WORKSPACE_TOKEN_SHA256"]);
    // No account email, repository or token in Fly's records.
    expect(JSON.stringify(create.body)).not.toMatch(/acme|gho_secret|u1/);
    const clone = t.fly.calls.find((c) => c.url.endsWith("/v1/clone"))!;
    expect(clone.url).toBe("https://edgecoder-workspaces.fly.dev/v1/clone");
    expect(clone.body).toMatchObject({ repo: "acme/site", branch: "main", workBranch: "edgecoder/cloud/conv-aaaaaaa", token: "gho_secret" });
    // The secret is sealed at rest.
    const row = (await t.store.get(r.workspace.id))!;
    expect(row.secretSealed).toMatch(/^v1\./);
    // The same session gets the same workspace back.
    const again = await t.open();
    expect(again.ok && again.workspace.id).toBe(r.workspace.id);
    expect(t.fly.calls.filter((c) => c.method === "POST" && c.url.endsWith("/machines")).length).toBe(1);
  });

  it("caps workspaces per account and across the service", async () => {
    const t = setup({ maxPerAccount: 2, maxTotal: 3 });
    expect((await t.open("conv-1aaaaaaa")).ok).toBe(true);
    expect((await t.open("conv-2aaaaaaa")).ok).toBe(true);
    const third = await t.open("conv-3aaaaaaa");
    expect(third).toMatchObject({ ok: false, reason: "account_full" });
    expect((await t.open("conv-4aaaaaaa", "u2")).ok).toBe(true);
    expect(await t.open("conv-5aaaaaaa", "u3")).toMatchObject({ ok: false, reason: "service_full" });
  });

  it("plans: the account's workspaces at once come from its plan (src/portal/plans/)", async () => {
    const t = setup({ maxPerAccount: 2, maxTotal: 20 }, { maxPerAccountFor: async (userId) => (userId === "u1" ? 1 : userId === "u2" ? 4 : null) });
    expect((await t.open("conv-1aaaaaaa")).ok).toBe(true);
    expect(await t.open("conv-2aaaaaaa")).toMatchObject({ ok: false, reason: "account_full" });
    for (const k of ["conv-3aaaaaaa", "conv-4aaaaaaa", "conv-5aaaaaaa"]) expect((await t.open(k, "u2")).ok).toBe(true);
    expect((await t.open("conv-6aaaaaaa", "u3")).ok).toBe(true);
    expect((await t.open("conv-7aaaaaaa", "u3")).ok).toBe(true);
    expect(await t.open("conv-8aaaaaaa", "u3")).toMatchObject({ ok: false, reason: "account_full" });
  });

  it("destroys every live workspace of an account being deleted, and only those (safe to repeat)", async () => {
    const t = setup({ maxPerAccount: 3, maxTotal: 5 });
    await t.open("conv-1aaaaaaa", "u1");
    await t.open("conv-2aaaaaaa", "u1");
    await t.open("conv-3aaaaaaa", "u2");
    expect(t.fly.machines.size).toBe(3);
    expect(await t.manager.destroyAllForUser("u1")).toBe(2);
    expect(t.fly.machines.size).toBe(1);
    expect(await t.store.countLive("u1")).toBe(0);
    expect(await t.store.countLive("u2")).toBe(1);
    expect(await t.manager.destroyAllForUser("u1")).toBe(0);
  });

  it("is off without the flag, the Fly token or the secrets key", async () => {
    const off = new WorkspaceManager({ config: workspaceConfigFromEnv({}), store: new MemoryWorkspaceStore(), fly: null, secrets: new BotSecrets(KEY) });
    expect(off.available).toBe(false);
    expect(await off.open({ userId: "u", sessionKey: "k", repo: "a/b", branch: null, workBranch: "edgecoder/cloud/k", leaseEpoch: 1, token: "t" })).toMatchObject({ ok: false, reason: "off" });
    const noKey = new WorkspaceManager({ config: workspaceConfigFromEnv({ CLOUD_WORKSPACES_ENABLED: "on" }), store: new MemoryWorkspaceStore(), fly: new FlyMachines({ app: "x", token: "t", fetch: fakeFly().fetch }), secrets: new BotSecrets(null) });
    expect(noKey.available).toBe(false);
  });

  it("calls the executor with the bearer secret pinned to its machine", async () => {
    const t = setup();
    const r = await t.open();
    if (!r.ok) throw new Error("open failed");
    expect(await t.manager.call(r.workspace, "/v1/read", { path: "README.md" })).toEqual({ content: "hello" });
    const read = t.fly.calls.find((c) => c.url.endsWith("/v1/read"))!;
    expect(read.headers["fly-force-instance-id"]).toBe(r.workspace.machineId);
  });

  it("suspends after 10 idle minutes, starts again on the next call, destroys after 24 idle hours", async () => {
    const t = setup();
    const r = await t.open();
    if (!r.ok) throw new Error("open failed");
    t.tick(WORKSPACE_IDLE_SUSPEND_MS - 1);
    await t.manager.sweep();
    expect((await t.store.get(r.workspace.id))!.state).toBe("running");
    t.tick(1);
    await t.manager.sweep();
    expect((await t.store.get(r.workspace.id))!.state).toBe("suspended");
    expect(t.fly.machines.get(r.workspace.machineId!)!.state).toBe("suspended");
    // Busy (a turn waiting on an approval) isn't suspended.
    const row = (await t.store.get(r.workspace.id))!;
    await t.manager.call(row, "/v1/read", { path: "README.md" });
    expect((await t.store.get(r.workspace.id))!).toMatchObject({ state: "running", runningSinceMs: t.now(), lastUsedAtMs: t.now() });
    t.tick(WORKSPACE_IDLE_SUSPEND_MS + 1);
    await t.manager.sweep(() => true);
    expect((await t.store.get(r.workspace.id))!.state).toBe("running");
    t.tick(WORKSPACE_IDLE_DESTROY_MS);
    await t.manager.sweep(() => true);
    expect((await t.store.get(r.workspace.id))!.state).toBe("destroyed");
    expect(t.fly.machines.has(r.workspace.machineId!)).toBe(false);
  });

  it("meters running time at the vCPU-minute rate and counts it towards today's spend", async () => {
    const t = setup({ cSatsPerVcpuMinute: 0.2 });
    const r = await t.open();
    if (!r.ok) throw new Error("open failed");
    t.tick(5 * MIN);
    await t.manager.sweep();
    // 5 min × 2 vCPUs × 0.2 = 2 cSats.
    expect((await t.store.get(r.workspace.id))!.costCSats).toBeCloseTo(2, 3);
    await t.manager.addModelCost(r.workspace.id, 3.5);
    expect(await t.manager.spentToday("u1", "conv-aaaaaaaa")).toEqual({ session: 5.5, account: 5.5 });
  });

  it("destroys the session's workspace on hand-back (the branch is the state)", async () => {
    const t = setup();
    const r = await t.open();
    if (!r.ok) throw new Error("open failed");
    await t.manager.destroyForSession("u1", "conv-aaaaaaaa");
    const row = (await t.store.get(r.workspace.id))!;
    expect(row.state).toBe("destroyed");
    expect(row.secretSealed).toBeNull();
    expect(await t.manager.counts("u1")).toEqual({ account: 0, total: 0 });
  });

  it("waits while Fly's proxy answers 502/503 with no executor error (the executor isn't listening yet)", async () => {
    const t = setup();
    const fetch = t.fly.fetch;
    let proxyErrors = 2;
    const warming: FetchLike = async (url, init) => (new URL(url).pathname === "/v1/git/status" && proxyErrors-- > 0 ? { status: 503, json: async () => { throw new Error("not json"); }, text: async () => "" } : fetch(url, init));
    const m = new WorkspaceManager({ config: t.config, store: t.store, fly: new FlyMachines({ app: t.config.app, token: "fly-token", fetch }), secrets: new BotSecrets(KEY), fetch: warming, now: t.now });
    const r = await m.open({ userId: "u1", sessionKey: "conv-cccccccc", repo: "acme/site", branch: "main", workBranch: "edgecoder/cloud/x", leaseEpoch: 1, token: "t" });
    expect(r.ok).toBe(true);
    expect(proxyErrors).toBe(-1);
  });

  it("cleans up a machine whose clone failed", async () => {
    const t = setup();
    const fetch = t.fly.fetch;
    const failing: FetchLike = async (url, init) => (url.endsWith("/v1/clone") ? { status: 502, json: async () => ({ error: "clone_failed", message: "no access" }), text: async () => "" } : fetch(url, init));
    const m = new WorkspaceManager({ config: t.config, store: t.store, fly: new FlyMachines({ app: t.config.app, token: "fly-token", fetch }), secrets: new BotSecrets(KEY), fetch: failing, now: t.now });
    const r = await m.open({ userId: "u1", sessionKey: "conv-bbbbbbbb", repo: "acme/site", branch: null, workBranch: "edgecoder/cloud/x", leaseEpoch: 1, token: "t" });
    expect(r).toMatchObject({ ok: false, reason: "failed" });
    expect(t.fly.machines.size).toBe(0);
    expect(await t.store.countLive("u1")).toBe(0);
  });
});

describe("cloud workspaces: rules", () => {
  const ok: CodeBlockInput = {
    failoverEnabled: true, workspacesEnabled: true, synced: true, verified: true, funded: true, sessionSpentToday: 0, accountSpentToday: 0, accountActive: 0, totalActive: 0,
    hasWorkspace: false, config: { sessionCSatsPerDay: 100, accountCSatsPerDay: 500, maxPerAccount: 2, maxTotal: 20 },
  };

  it("blocks in order, with the doc's words: billing and abuse limits only (owner, 2026-12-15)", () => {
    expect(codeBlock(ok)).toBeNull();
    expect(codeBlock({ ...ok, workspacesEnabled: false })).toBe("workspaces_off");
    expect(codeBlock({ ...ok, synced: false })).toBe("no_sync");
    expect(codeBlock({ ...ok, verified: false })).toBe("unverified");
    expect(codeBlock({ ...ok, funded: false })).toBe("unfunded");
    expect(codeBlock({ ...ok, sessionSpentToday: 100 })).toBe("budget");
    expect(codeBlock({ ...ok, accountSpentToday: 500 })).toBe("budget");
    expect(codeBlock({ ...ok, accountActive: 2 })).toBe("account_full");
    expect(codeBlock({ ...ok, accountActive: 2, hasWorkspace: true })).toBeNull();
    expect(codeBlock({ ...ok, totalActive: 20 })).toBe("service_full");
    expect(CODE_BLOCK_TEXT.budget).toBe("today's cloud budget is spent; it resets at 00:00 UTC");
    expect(codeBlockLine("unfunded")).toBe("Add cSats to continue in the cloud.");
  });

  it("runs Full access as Auto, and Plan makes no changes", () => {
    expect(cloudMode("full")).toBe("auto");
    expect(cloudMode("auto-edits")).toBe("auto-edits");
    expect(cloudMode(undefined)).toBe("ask");
    expect(editPolicy("plan")).toBe("refuse");
    expect(editPolicy("ask")).toBe("ask");
    expect(editPolicy("auto")).toBe("allow");
  });

  it("says what didn't follow from the Mac, and what the hand-back brought", () => {
    expect(continuingText({ machineName: "MAW-MB-02", branch: "feature-x", ahead: 2, dirty: true })).toBe(
      "Continuing in the cloud while its desktop app is away, from origin/feature-x. Its computer had 2 commits and uncommitted changes that aren't on GitHub, so they aren't here.",
    );
    expect(continuingText({ machineName: "M", branch: null, mode: "full" })).toContain("Full access runs as Auto in the cloud");
    expect(handbackText({ turns: 3, commits: 1, branch: "edgecoder/cloud/abc123" })).toBe("Continued in the cloud: 3 turns, 1 commit on edgecoder/cloud/abc123");
  });

  it("prices and idles as documented", () => {
    expect(workspaceCostCSats(60 * MIN, 0.2)).toBe(24);
    expect(workspaceCostCSats(-1, 0.2)).toBe(0);
    expect(idleAction({ state: "running", lastUsedAtMs: 0, nowMs: 10 * MIN })).toBe("suspend");
    expect(idleAction({ state: "suspended", lastUsedAtMs: 0, nowMs: 10 * MIN })).toBeNull();
    expect(idleAction({ state: "suspended", lastUsedAtMs: 0, nowMs: 24 * 60 * MIN })).toBe("destroy");
    const c = workspaceConfigFromEnv({});
    expect(c).toMatchObject({ enabled: false, maxTotal: 20, maxPerAccount: 2, sessionCSatsPerDay: 100, accountCSatsPerDay: 500, cSatsPerVcpuMinute: 0.4 });
  });
});

describe("workspace image selection (CLOUD_WORKSPACES_IMAGE)", () => {
  const DIGEST = "sha256:" + "ab".repeat(32);

  it("defaults to :latest, which is not pinned", () => {
    expect(workspaceImage(undefined)).toEqual({ image: "registry.fly.io/edgecoder-workspaces:latest", pinned: false });
    expect(workspaceImage("  ")).toEqual({ image: "registry.fly.io/edgecoder-workspaces:latest", pinned: false });
    expect(workspaceImage("registry.fly.io/edgecoder-workspaces")).toEqual({ image: "registry.fly.io/edgecoder-workspaces", pinned: false });
    expect(workspaceConfigFromEnv({})).toMatchObject({ image: "registry.fly.io/edgecoder-workspaces:latest", imagePinned: false });
  });

  it("treats a digest or a fixed tag as pinned", () => {
    expect(workspaceImage(`registry.fly.io/edgecoder-workspaces@${DIGEST}`)).toEqual({ image: `registry.fly.io/edgecoder-workspaces@${DIGEST}`, pinned: true });
    expect(workspaceImage(" registry.fly.io/edgecoder-workspaces:git-0c4e44e5 ").pinned).toBe(true);
    expect(workspaceImage(`registry.fly.io/edgecoder-workspaces:latest@${DIGEST}`).pinned).toBe(true);
    expect(workspaceImage("localhost:5000/edgecoder/workspaces:v1").pinned).toBe(true);
    expect(workspaceImage("localhost:5000/edgecoder/workspaces").pinned).toBe(false);
  });

  it("falls back to the default on a malformed value", () => {
    for (const bad of ["not an image", "registry.fly.io/x@sha256:short", "Registry.fly.io/x:1", "x:1; rm -rf /", "registry.fly.io/x:"]) {
      expect(workspaceImage(bad)).toEqual({ image: "registry.fly.io/edgecoder-workspaces:latest", pinned: false });
    }
  });

  it("creates machines from the configured image", async () => {
    const image = `registry.fly.io/edgecoder-workspaces@${DIGEST}`;
    const t = setup(workspaceConfigFromEnv({ CLOUD_WORKSPACES_ENABLED: "on", FLY_WORKSPACES_TOKEN: "fly-token", CLOUD_WORKSPACES_IMAGE: image }));
    expect(t.config.imagePinned).toBe(true);
    expect((await t.open()).ok).toBe(true);
    const create = t.fly.calls.find((c) => c.method === "POST" && c.url.endsWith("/machines"))!;
    expect(create.body.config.image).toBe(image);
    // Fly's options for a workspace machine: never restarted or destroyed on its own (suspend keeps it).
    expect(create.body.config).toMatchObject({ restart: { policy: "no" }, auto_destroy: false });
  });
});
