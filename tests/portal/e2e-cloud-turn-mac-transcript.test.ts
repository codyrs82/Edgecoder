// An end-to-end encrypted Code session's cloud turn, from the phone to the Mac's transcript
// (docs/chat-e2e.md "Cloud turns"). Real modules on both sides: the portal's route check
// (routes/code.ts sealedCommand), CodeFailover and e2e-turn.ts; the desktop's ChatE2E (chat-e2e.ts,
// chat-e2e-crypto.ts keysFor/unwrapTurnKey), ChatCloud (chat-cloud.ts, chat-sync.ts) and
// session-e2e-sync.ts. Faked: the model, the stores (conversations, account rows, E2E keys, the
// desktop's IndexedDB) and Fly/the workspace executor.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ChatPiece } from "../../src/inference-api/types.js";
import type { CloudInference } from "../../src/portal/cloud-bots/runner.js";
import { BotSecrets } from "../../src/portal/cloud-bots/secrets.js";
import type { KeyedRows } from "../../src/portal/cloud-failover/service.js";
import { CHAT_E2E_PLACEHOLDER } from "../../src/portal/chat-e2e.js";
import { CodeFailover, type AccessMessage, type CodeMachineLike, type ConversationAccess } from "../../src/portal/cloud-workspaces/code-failover.js";
import { FlyMachines, type FetchLike } from "../../src/portal/cloud-workspaces/fly.js";
import { workspaceConfigFromEnv } from "../../src/portal/cloud-workspaces/logic.js";
import { WorkspaceManager } from "../../src/portal/cloud-workspaces/manager.js";
import { MemoryWorkspaceStore } from "../../src/portal/cloud-workspaces/store.js";
import { sealedCommand } from "../../src/portal/routes/code.js";
import { ChatCloud, type PulledPage } from "../../desktop/src/lib/chat-cloud.js";
import { ChatE2E, type E2EApi, type E2ELocalState, type E2EStatusView } from "../../desktop/src/lib/chat-e2e.js";
import { E2EError, type DeviceWrap, type Envelope } from "../../desktop/src/lib/chat-e2e-crypto.js";
import type { SyncMessage, SyncRecord } from "../../desktop/src/lib/chat-sync.js";
import { handbackLine, latestHandback, ranInCloud } from "../../desktop/src/lib/code-cloud.js";
import { cloudTurnFor, openAccountRead, sealAwayMessage, type AccountItem } from "../../desktop/src/lib/session-e2e-sync.js";
import type { Conversation } from "../../desktop/src/lib/types.js";

const MIN = 60_000;
const USER = "u1";
const SESSION = "11111111-2222-4333-8444-555555555555";
const CHAT = "chat-1234abcd";

// ── fakes: storage ──

/** The portal's E2E key store (src/portal/chat-e2e.ts): keeps wraps, never opens them. */
function e2ePortal(): E2EApi {
  const s = {
    on: false,
    current: null as string | null,
    keys: [] as E2EStatusView["keys"],
    devices: [] as E2EStatusView["devices"],
    wraps: new Map<string, DeviceWrap>(),
  };
  return {
    status: async (deviceId) => structuredClone({
      chatE2E: s.on, currentKeyId: s.current, offProof: null, keys: s.keys, devices: s.devices,
      wraps: [...s.wraps].filter(([k]) => k.endsWith(`|${deviceId}`)).map(([k, w]) => ({ keyId: k.split("|")[0], wrapped: w })),
    }),
    registerDevice: async (d) => {
      if (!s.devices.some((x) => x.deviceId === d.deviceId)) s.devices.push({ ...d, status: "pending", cert: null, certKeyId: null, createdAtMs: s.devices.length });
    },
    putKey: async (k) => {
      s.keys.push({ keyId: k.keyId, commit: k.commit, endorsedBy: k.endorsedBy ?? null, endorsement: k.endorsement ?? null, createdAtMs: s.keys.length });
      for (const w of k.wraps) s.wraps.set(`${k.keyId}|${w.deviceId}`, w.wrapped);
      for (const c of k.certs) Object.assign(s.devices.find((d) => d.deviceId === c.deviceId)!, { status: "active", cert: c.cert, certKeyId: k.keyId });
      s.current = k.keyId;
    },
    approve: async (a) => {
      for (const w of a.wraps) s.wraps.set(`${w.keyId}|${a.deviceId}`, w.wrapped);
      Object.assign(s.devices.find((d) => d.deviceId === a.deviceId)!, { status: "active", cert: a.cert, certKeyId: a.certKeyId });
    },
    setEnabled: async (on) => void (s.on = on),
    recovery: async () => [],
    revokeDevice: async () => undefined,
    removePasskey: async () => undefined,
  };
}

function e2eDevice(api: E2EApi, label: string): ChatE2E {
  let saved: E2ELocalState | undefined;
  return new ChatE2E({ api, store: { load: async () => saved, save: async (st) => void (saved = st) }, label: () => label });
}

interface Row { messageId: string; role: "user" | "assistant" | "system"; content: string; createdAtMs: number; updatedAtMs: number; extra: Record<string, unknown> | null; e2e?: Record<string, unknown> }

/**
 * The account's conversations, one store for both sides: what CodeFailover reads and appends
 * (ConversationAccess, as cloud-workspaces/setup.ts wires it) and what the desktop pushes and pulls
 * (PUT/GET /portal/api/conversations/:id/sync, as conversation-sync.ts answers it).
 */
class Conversations implements ConversationAccess {
  rows: Row[] = [];
  e2e = true;
  owned = false;
  updatedAtMs = 0;
  private put(r: Row) {
    this.rows = this.rows.filter((x) => x.messageId !== r.messageId);
    this.rows.push(r);
    this.updatedAtMs = Math.max(this.updatedAtMs + 1, r.updatedAtMs);
  }
  /** conversation-sync.ts pull: (createdAtMs, messageId) order, sealed ones as stored with the placeholder. */
  private sorted(): Row[] {
    return [...this.rows].sort((a, b) => a.createdAtMs - b.createdAtMs || (a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0));
  }
  async owner(id: string) {
    return id === CHAT && this.owned ? USER : null;
  }
  async isE2E() {
    return this.e2e;
  }
  async accountE2E() {
    return this.e2e;
  }
  async create() {
    this.owned = true;
  }
  async latest(_u: string, _id: string, max: number): Promise<AccessMessage[]> {
    return this.sorted().slice(-max).map((r) => (r.e2e ? { messageId: r.messageId, role: r.role, content: CHAT_E2E_PLACEHOLDER, createdAtMs: r.createdAtMs, extra: null, e2e: r.e2e } : { messageId: r.messageId, role: r.role, content: r.content, createdAtMs: r.createdAtMs, extra: r.extra }));
  }
  async append(_u: string, _id: string, msgs: Array<{ messageId: string; role: "user" | "assistant" | "system"; content: string; createdAtMs: number; extra?: Record<string, unknown> | null }>) {
    for (const m of msgs) this.put({ ...m, updatedAtMs: m.createdAtMs, extra: m.extra ?? null });
  }
  async appendE2E(_u: string, _id: string, m: { messageId: string; createdAtMs: number; e2e: Record<string, unknown>; role?: "user" | "assistant" | "system" }) {
    this.put({ messageId: m.messageId, role: m.role ?? "user", content: "", createdAtMs: m.createdAtMs, updatedAtMs: Number(m.e2e.t), extra: null, e2e: m.e2e });
  }
  async envelopes(_u: string, _id: string, ids: string[]) {
    return this.rows.filter((r) => r.e2e && ids.includes(r.messageId)).map((r) => ({ messageId: r.messageId, createdAtMs: r.createdAtMs, e2e: r.e2e! }));
  }
  // The desktop's side.
  async push(id: string, body: { messages: SyncMessage[] }) {
    if (id !== CHAT) throw Object.assign(new Error("404"), { status: 404 });
    this.owned = true;
    for (const m of body.messages) {
      // E2E on: the portal takes sealed messages only (conversation-sync.ts e2e_required).
      if (this.e2e && !m.e2e) throw Object.assign(new Error("409"), { status: 409 });
      this.put({ messageId: m.messageId, role: m.role, content: "", createdAtMs: m.createdAtMs, updatedAtMs: m.updatedAtMs, extra: null, e2e: m.e2e as unknown as Record<string, unknown> });
    }
    return { applied: body.messages.map((m) => m.messageId), skipped: [], updatedAtMs: this.updatedAtMs };
  }
  async pull(id: string): Promise<PulledPage> {
    if (id !== CHAT || !this.owned) throw Object.assign(new Error("404"), { status: 404 });
    return {
      conversation: { conversationId: CHAT, title: "Encrypted chat", source: "editor", meta: null, createdAtMs: 0, updatedAtMs: this.updatedAtMs },
      messages: this.sorted().map((r) => (r.e2e
        ? { messageId: r.messageId, role: r.role, content: CHAT_E2E_PLACEHOLDER, createdAtMs: r.createdAtMs, updatedAtMs: r.updatedAtMs, extra: null, e2e: r.e2e as unknown as Envelope }
        : { messageId: r.messageId, role: r.role, content: r.content, createdAtMs: r.createdAtMs, updatedAtMs: r.updatedAtMs, extra: r.extra })),
      next: null,
    };
  }
}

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

/** Fly and the workspace executor (as cloud-code-failover.test.ts). */
function fakeFly(): FetchLike {
  const machines = new Map<string, { env: Record<string, string> }>();
  let n = 0;
  return async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : {};
    const reply = (status: number, json: unknown) => ({ status, json: async () => json, text: async () => JSON.stringify(json) });
    const m = /\/machines(?:\/([^/?]+))?(?:\/(\w+))?/.exec(url);
    if (url.startsWith("https://api.machines.dev") && m) {
      if (init.method === "POST" && !m[1]) {
        const id = `m${++n}`;
        machines.set(id, { env: body.config.env });
        return reply(200, { id, state: "created" });
      }
      if (init.method === "DELETE") machines.delete(m[1]);
      return reply(200, {});
    }
    const mach = machines.get(init.headers["fly-force-instance-id"]);
    if (!mach || createHash("sha256").update(init.headers.authorization.slice(7)).digest("hex") !== mach.env.WORKSPACE_TOKEN_SHA256) return reply(401, { error: "unauthorized" });
    const route = new URL(url).pathname;
    if (route === "/v1/clone") return reply(200, { head: "abc", branch: body.workBranch });
    if (route === "/v1/git/status") return reply(200, { branch: "edgecoder/cloud/x", files: [], commits: 1 });
    if (route === "/v1/write") return reply(200, { path: body.path, bytes: body.content.length, created: true });
    if (route === "/v1/git/commit") return reply(200, { committed: true, sha: "def" });
    if (route === "/v1/git/push") return reply(200, { pushed: true, branch: "edgecoder/cloud/x", commits: 1 });
    return reply(404, { error: "not_found" });
  };
}

// ── fakes: the model ──

function inference(turns: ChatPiece[][], seen: unknown[], tick: () => void): CloudInference {
  return {
    async open() {
      return {
        where: "Fake",
        backend: async function* (req: unknown) {
          seen.push(structuredClone(req));
          // A model call takes time (the notice and the replies don't share a millisecond).
          tick();
          for (const p of turns.shift() ?? [{ delta: "Done." }, { done: true, cSatsSpent: 0.5 }]) yield p;
        },
      };
    },
  };
}

const TURN: ChatPiece[][] = [
  [{ toolCalls: [{ function: { name: "write_file", arguments: { path: "src/footer.css", content: "footer { color: purple }" } } }] } as ChatPiece, { done: true, cSatsSpent: 1 }],
  [{ delta: "Made the footer purple in src/footer.css." }, { done: true, cSatsSpent: 1 }],
];

// ── the whole path ──

async function setup() {
  let clock = Date.UTC(2026, 11, 13, 12, 0, 0);
  const now = () => clock;
  const tick = (ms = 1_000) => (clock += ms);

  // The account turned E2E on from this Mac; the phone joined by approval (safety code compared).
  const keys = e2ePortal();
  const mac = e2eDevice(keys, "EdgeCoder desktop (Mac)");
  await mac.load(USER);
  await mac.enable();
  const phone = e2eDevice(keys, "EdgeCoder (iPhone)");
  await phone.load(USER);
  await phone.refresh();
  await phone.mySafetyCode();
  await mac.refresh();
  await mac.approve((await mac.pendingDevices())[0].deviceId);
  await phone.refresh();
  expect(phone.phase).toBe("ready");

  const conversations = new Conversations();
  // The Mac's Code chat, pushed sealed by its chat sync.
  const local = new Map<string, Conversation>();
  const records = new Map<string, SyncRecord>();
  const undecryptable: number[] = [];
  const chatCloud = new ChatCloud({
    api: {
      push: (id, body) => conversations.push(id, body),
      index: async () => ({ conversations: [], complete: false }),
      pull: (id) => conversations.pull(id),
      remove: async () => undefined,
    },
    local: {
      load: async (id) => structuredClone(local.get(id)),
      list: async () => [...local.values()].map((c) => structuredClone(c)),
      write: async (c) => void local.set(c.id, structuredClone(c)),
      remove: async (id) => void local.delete(id),
      getRecord: async (id) => structuredClone(records.get(id)),
      putRecord: async (r) => void records.set(r.id, structuredClone(r)),
      removeRecord: async (id) => void records.delete(id),
    },
    queue: { load: () => ({ push: [], remove: [] }), save: () => undefined },
    now,
    // Pushes run when the test flushes.
    setTimer: () => 0,
    clearTimer: () => undefined,
    crypto: mac,
    onUndecryptable: (_id, n) => undecryptable.push(n),
  });
  local.set(CHAT, {
    id: CHAT, title: "Fix the header", source: "editor", createdAt: clock - 61 * MIN, updatedAt: clock - 59 * MIN,
    messages: [
      { id: "m-header-ask", role: "user", content: "Make the header blue", timestamp: clock - 60 * MIN },
      { id: "m-header-done", role: "assistant", content: "Done on the Mac.", timestamp: clock - 59 * MIN },
    ],
  });
  await chatCloud.start(USER);
  expect(conversations.rows).toHaveLength(2);
  expect(JSON.stringify(conversations.rows)).not.toContain("header blue");

  // The portal: the Mac went away a minute ago.
  const config = workspaceConfigFromEnv({ CLOUD_WORKSPACES_ENABLED: "on", FLY_WORKSPACES_TOKEN: "fly-token" });
  const fetch = fakeFly();
  const manager = new WorkspaceManager({ config, store: new MemoryWorkspaceStore(), fly: new FlyMachines({ app: config.app, token: "fly-token", fetch }), secrets: new BotSecrets(Buffer.alloc(32, 3)), fetch, now, billing: null });
  const seen: unknown[] = [];
  const rows = new MemoryRows();
  const failover = new CodeFailover({
    failover: { enabled: true, graceMs: 10 * MIN, messageGraceMs: 2 * MIN },
    workspacesEnabled: true,
    rows,
    manager,
    conversations,
    githubToken: async () => "gho_token",
    secretsEnabled: true,
    account: async () => ({ verified: true, funded: true }),
    inference: inference([...TURN], seen, () => tick()),
    caps: { sessionCSatsPerDay: 100, accountCSatsPerDay: 500, maxPerAccount: 2, maxTotal: 20 },
    now,
  });
  let machine: CodeMachineLike = {
    agentId: "agent-mac", name: "mac-1", online: false, controls: "on", updatedAtMs: clock - MIN,
    projects: [{ projectId: "0123456789abcdef", branch: "feature-x", remote: "acme/site", ahead: 0, dirty: false }],
    sessions: [{ sessionId: SESSION, projectId: "0123456789abcdef", title: "Fix the header", status: "idle", updatedAtMs: 0, pendingApprovals: 0, startedFrom: "mac", mode: "auto-edits", chatId: CHAT }],
  };
  failover.attach({ machinesFor: async () => [machine] });

  /** The phone's session panel (MachineSessionPanel.svelte): read the account copy, opened here. */
  const phoneRead = async () => {
    const r = await failover.accountRead(USER, machine, machine.sessions[0], {});
    expect(r.status).toBe(200);
    return openAccountRead(phone, r.body as { conversationId: string; tail: AccountItem[]; session: { e2e?: boolean; e2eCloud?: boolean } });
  };

  /** The phone sends (sendSealed): sealed under the chat key, with a turn key and the opened history; then the route's check. */
  const phoneSend = async (text: string) => {
    const snap = await phoneRead();
    expect(snap.session).toMatchObject({ e2e: true, e2eCloud: true });
    const sealed = await sealAwayMessage(phone, snap.conversationId, text, now());
    const cloud = await cloudTurnFor(phone, snap.conversationId, snap.tail, text);
    expect(sealed && cloud).toBeTruthy();
    const checked = sealedCommand("message", { sessionId: SESSION, e2e: sealed, cloud }, now());
    if (!checked || checked === "bad") throw new Error(`route refused: ${String(checked)}`);
    const r = await failover.command(USER, machine, "message", { sessionId: checked.sessionId, e2e: checked.message, cloud: checked.cloud, stepUp: false });
    expect(r).toMatchObject({ status: 202 });
    return { sealed: sealed!, cloud: cloud! };
  };

  return {
    mac, phone, chatCloud, conversations, failover, rows, seen, undecryptable, now, tick, phoneRead, phoneSend,
    macChat: () => local.get(CHAT)!,
    setMachine: (m: Partial<CodeMachineLike>) => (machine = { ...machine, ...m }),
  };
}

describe("an E2E Code session's cloud turn reaches the Mac's transcript (docs/chat-e2e.md \"Cloud turns\")", () => {
  it("the phone's sealed message runs in the cloud; the Mac's chat sync opens the notice and replies with the turn key, in order", async () => {
    const t = await setup();
    const text = "Make the footer purple-zebra";
    const { sealed, cloud } = await t.phoneSend(text);
    // The history came from the phone, opened there (the Mac's sealed messages), the new message last.
    expect(cloud.history).toEqual([
      { role: "user", content: "Make the header blue" },
      { role: "assistant", content: "Done on the Mac." },
      { role: "user", content: text },
    ]);

    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();
    expect(t.seen.length).toBeGreaterThan(0);

    // Everything the cloud stored is sealed: the notice and the reply under the turn key, with its wrap.
    const added = t.conversations.rows.filter((r) => r.messageId.startsWith("cloud-"));
    expect(added.map((r) => r.role)).toEqual(["system", "assistant"]);
    for (const r of added) {
      expect(r.content).toBe("");
      expect(r.e2e).toMatchObject({ kid: cloud.turnKid, w: { kid: cloud.wrap.kid } });
    }
    const stored = JSON.stringify(t.conversations.rows) + JSON.stringify([...t.rows.rows.values()]);
    expect(stored).not.toContain("purple-zebra");
    expect(stored).not.toContain("footer.css");
    expect(stored).not.toContain("Continuing in the cloud");

    // The Mac is back on the network: its chat sync pulls the chat and opens it with its own chat key.
    const pulled = await t.chatCloud.pullOne(CHAT);
    expect(pulled).not.toBeNull();
    expect(t.undecryptable).toEqual([]);
    const msgs = t.macChat().messages;
    expect(msgs.map((m) => [m.role, m.content])).toEqual([
      ["user", "Make the header blue"],
      ["assistant", "Done on the Mac."],
      ["user", text],
      ["system", "Continuing in the cloud while its desktop app is away, from origin/feature-x."],
      ["assistant", "Made the footer purple in src/footer.css."],
    ]);
    expect(msgs[2].id).toBe(sealed.messageId);
    // The notice and the reply read as the cloud's (ran-note, code-cloud.ts); the user's message doesn't.
    expect(ranInCloud(msgs[2])).toBe(false);
    expect(msgs[3].syncExtra).toMatchObject({ ranIn: "cloud", cloudNotice: "continuing", workBranch: "edgecoder/cloud/11111111-222" });
    expect(ranInCloud(msgs[3])).toBe(true);
    expect(ranInCloud(msgs[4])).toBe(true);
    expect(msgs[4].turnId).toMatch(/^[0-9a-f-]{36}$/);
    expect(msgs[4].syncExtra?.steps).toEqual(expect.arrayContaining([expect.objectContaining({ tool: "write_file" })]));

    // Pulled messages aren't pushed back, even when the chat is saved here again: the cloud's stay
    // as the cloud sealed them (turn key and wrap).
    const before = JSON.stringify(t.conversations.rows);
    await t.chatCloud.noteSaved(t.macChat());
    await t.chatCloud.flush();
    expect(JSON.stringify(t.conversations.rows)).toBe(before);

    // The phone's panel shows the same, in the same order.
    const snap = await t.phoneRead();
    expect(snap.tail.map((i) => [i.role, i.content, i.ranIn ?? null])).toEqual([
      ["user", "Make the header blue", null],
      ["assistant", "Done on the Mac.", null],
      ["user", text, null],
      ["event", "Continuing in the cloud while its desktop app is away, from origin/feature-x.", "cloud"],
      ["assistant", "Made the footer purple in src/footer.css.", "cloud"],
    ]);

    // The Mac comes back: the hand-back follows the cloud's turn in the Mac's chat.
    t.setMachine({ online: true, updatedAtMs: t.now() });
    await t.failover.sweep();
    await t.failover.idle();
    await t.chatCloud.pullOne(CHAT);
    const after = t.macChat().messages;
    expect(after.slice(0, 5).map((m) => m.content)).toEqual(msgs.map((m) => m.content));
    expect(after.at(-1)).toMatchObject({ role: "system", content: handbackLine({ turns: 1, commits: 1, branch: "edgecoder/cloud/11111111-222" }) });
    expect(latestHandback(after)).toMatchObject({ turns: 1, commits: 1, branch: "edgecoder/cloud/11111111-222" });
  });

  it("a second turn has a new turn key; the Mac opens both turns' replies", async () => {
    const t = await setup();
    const one = await t.phoneSend("First change");
    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();
    const two = await t.phoneSend("Second change");
    expect(two.cloud.turnKid).not.toBe(one.cloud.turnKid);
    // The history for the second turn has the first turn's reply, opened on the phone with its turn key.
    expect(two.cloud.history.map((h) => h.content)).toContain("Made the footer purple in src/footer.css.");
    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();

    await t.chatCloud.pullOne(CHAT);
    expect(t.undecryptable).toEqual([]);
    const msgs = t.macChat().messages;
    expect(msgs.map((m) => m.content)).toEqual([
      "Make the header blue",
      "Done on the Mac.",
      "First change",
      "Continuing in the cloud while its desktop app is away, from origin/feature-x.",
      "Made the footer purple in src/footer.css.",
      "Second change",
      "Done.",
    ]);
    const kids = t.conversations.rows.filter((r) => r.role === "assistant" && r.messageId.startsWith("cloud-")).map((r) => (r.e2e as { kid: string }).kid);
    expect(kids).toEqual([one.cloud.turnKid, two.cloud.turnKid]);
  });

  it("a turn-key envelope stored as role \"user\" is refused (only the cloud seals with a turn key; the portal can't speak as the owner)", async () => {
    const t = await setup();
    await t.phoneSend("Make the footer purple");
    t.tick(2 * MIN);
    await t.failover.sweep();
    await t.failover.idle();
    const reply = t.conversations.rows.find((r) => r.role === "assistant" && r.messageId.startsWith("cloud-"))!;

    // The envelope itself opens on the Mac as the cloud's reply...
    const asSync = (role: SyncMessage["role"]): SyncMessage => ({ messageId: reply.messageId, role, content: "", createdAtMs: reply.createdAtMs, updatedAtMs: reply.updatedAtMs, e2e: reply.e2e as unknown as Envelope });
    expect((await t.mac.openMessage(CHAT, asSync("assistant"))).content).toBe("Made the footer purple in src/footer.css.");
    // ...but never as the owner's own words, even before the AAD (which binds the role) is checked.
    await expect(t.mac.openMessage(CHAT, asSync("user"))).rejects.toThrow(E2EError);
    await expect(t.mac.openMessage(CHAT, asSync("user"))).rejects.toMatchObject({ reason: "bad_envelope" });

    // Only role "user" is checked here: a turn-key "assistant" or "system" row is accepted by design,
    // since the cloud holds the turn key and writes exactly those rows.
    // A portal that adds one as "user" to the conversation: the Mac's sync leaves it out and says so.
    t.tick();
    t.conversations.rows.push({ ...reply, messageId: "forged-user-1", role: "user", createdAtMs: t.now() });
    await t.chatCloud.pullOne(CHAT);
    expect(t.undecryptable).toEqual([1]);
    expect(t.macChat().messages.some((m) => m.id === "forged-user-1")).toBe(false);
    expect(t.macChat().messages.at(-1)).toMatchObject({ role: "assistant", content: "Made the footer purple in src/footer.css." });

    // The phone's panel keeps the placeholder for it (never opened, never shown as the owner's).
    const snap = await t.phoneRead();
    const forged = snap.tail.find((i) => i.id === "forged-user-1")!;
    expect(forged).toMatchObject({ role: "user", content: CHAT_E2E_PLACEHOLDER });

    // And the route never takes a turn-key envelope from a device as its message.
    const fake = { messageId: "cq-forged-0001", createdAtMs: reply.createdAtMs, envelope: reply.e2e };
    expect(sealedCommand("message", { sessionId: SESSION, e2e: fake }, reply.createdAtMs)).toBe("bad");
  });
});
