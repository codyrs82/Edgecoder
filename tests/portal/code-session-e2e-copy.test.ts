import { describe, expect, it } from "vitest";
import type { CloudInference } from "../../src/portal/cloud-bots/runner.js";
import { parseAccountState } from "../../src/portal/cloud-failover/logic.js";
import type { KeyedRows } from "../../src/portal/cloud-failover/service.js";
import { CHAT_E2E_PLACEHOLDER } from "../../src/portal/chat-e2e.js";
import { CodeFailover, type AccessMessage, type CodeMachineLike, type ConversationAccess } from "../../src/portal/cloud-workspaces/code-failover.js";
import { sealedCommand } from "../../src/portal/routes/code.js";
import { accountMessage as macAccountMessage } from "../../src/apps/ide/session-account-sync.js";
import { decryptField, decryptMessage, encryptField, encryptMessage, generateChatKey, newTurnKey, unwrapTurnKey, type ChatKey, type Envelope } from "../../desktop/src/lib/chat-e2e-crypto.js";
import { accountMessage, openAccountRead, sealAwayMessage } from "../../desktop/src/lib/session-e2e-sync.js";
import type { SyncMessage } from "../../desktop/src/lib/chat-sync.js";

/*
 * Code sessions' account copies for accounts with end-to-end encrypted chats (docs/chat-e2e.md): the
 * portal keeps them sealed exactly like synced chats (the Mac's desktop app seals them), hands the
 * envelopes to devices that can open them, keeps a sealed title and sealed messages for an away Mac,
 * and never runs or stores any of it in the clear. Real envelopes (desktop/src/lib/chat-e2e-crypto.ts).
 */
const SESSION = "11111111-2222-4333-8444-555555555555";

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

/** Conversations as conversation-sync.ts keeps them: a sealed message has its envelope and the placeholder. */
class MemoryConversations implements ConversationAccess {
  convs = new Map<string, { owner: string; title: string; e2eTitle: Record<string, unknown> | null; meta: Record<string, unknown> | null; messages: AccessMessage[] }>();
  accountE2EOn = true;
  async owner(id: string) {
    return this.convs.get(id)?.owner ?? null;
  }
  async isE2E(id: string) {
    const c = this.convs.get(id);
    return !!c && (!!c.e2eTitle || c.messages.some((m) => m.e2e) || this.accountE2EOn);
  }
  async accountE2E() {
    return this.accountE2EOn;
  }
  private ensure(userId: string, id: string) {
    if (!this.convs.has(id)) this.convs.set(id, { owner: userId, title: "New chat", e2eTitle: null, meta: null, messages: [] });
    return this.convs.get(id)!;
  }
  async create(userId: string, id: string, title: string) {
    this.ensure(userId, id).title = title;
  }
  async latest(_u: string, id: string, max: number) {
    return (this.convs.get(id)?.messages ?? []).slice(-max);
  }
  async append(_u: string, id: string, msgs: Array<Omit<AccessMessage, "extra"> & { extra?: Record<string, unknown> | null }>) {
    for (const m of msgs) this.convs.get(id)!.messages.push({ ...m, extra: m.extra ?? null });
  }
  async head(userId: string, id: string) {
    const c = this.convs.get(id);
    return c && c.owner === userId ? { title: c.e2eTitle ? "Encrypted chat" : c.title, meta: c.e2eTitle ? null : c.meta, e2eTitle: c.e2eTitle } : null;
  }
  async setHead() {
    throw new Error("never in the clear for an E2E session");
  }
  async setE2ETitle(userId: string, id: string, e2eTitle: Record<string, unknown>) {
    const c = this.ensure(userId, id);
    c.e2eTitle = e2eTitle;
    c.title = "Encrypted chat";
  }
  async appendE2E(userId: string, id: string, m: { messageId: string; createdAtMs: number; e2e: Record<string, unknown> }) {
    this.ensure(userId, id).messages.push({ messageId: m.messageId, role: "user", content: CHAT_E2E_PLACEHOLDER, createdAtMs: m.createdAtMs, extra: null, e2e: m.e2e });
  }
  async envelopes(_u: string, id: string, ids: string[]) {
    return (this.convs.get(id)?.messages ?? []).filter((m) => ids.includes(m.messageId) && m.e2e).map((m) => ({ messageId: m.messageId, createdAtMs: m.createdAtMs, e2e: m.e2e! }));
  }
}

/** The desktop app's crypto as ChatE2E does it, under one key (chat-e2e.ts sealMessage/openMessage). */
function deviceCrypto(key: ChatKey) {
  const keys = (kid: string) => (kid === key.kid ? key : undefined);
  return {
    pushMode: async () => ({ kid: key.kid }),
    sealMessage: async (cid: string, m: SyncMessage): Promise<SyncMessage> => ({ messageId: m.messageId, role: m.role, content: "", createdAtMs: m.createdAtMs, updatedAtMs: m.updatedAtMs, e2e: await encryptMessage(key, cid, { ...m, extra: m.extra ?? null }) }),
    sealField: (cid: string, f: "title" | "meta", v: unknown) => encryptField(key, cid, f, v),
    openMessage: async (cid: string, m: SyncMessage): Promise<SyncMessage> => {
      const r = await decryptMessage(keys, cid, m, m.e2e!);
      return { messageId: m.messageId, role: m.role, content: r.content, createdAtMs: m.createdAtMs, updatedAtMs: r.updatedAtMs, ...(r.extra ? { extra: r.extra } : {}) };
    },
    openField: (cid: string, f: "title" | "meta", env: Envelope) => decryptField(keys, cid, f, env),
  };
}

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

function setup(opts: { failover?: boolean } = {}) {
  let clock = NOW;
  const rows = new MemoryRows();
  const conversations = new MemoryConversations();
  const failover = new CodeFailover({
    failover: { enabled: opts.failover === true, graceMs: 600_000, messageGraceMs: 120_000 },
    workspacesEnabled: opts.failover === true,
    rows,
    manager: opts.failover ? ({ available: true, sweep: async () => undefined } as never) : null,
    conversations,
    githubToken: async () => "gh-token",
    secretsEnabled: true,
    account: async () => ({ verified: true, funded: true }),
    inference: {} as CloudInference,
    caps: { sessionCSatsPerDay: 1, accountCSatsPerDay: 1, maxPerAccount: 1, maxTotal: 1 },
    now: () => clock,
  });
  let mac: CodeMachineLike = {
    agentId: "app-mac1",
    name: "MAW-MB-02",
    online: false,
    controls: "on",
    updatedAtMs: clock - 4 * 3_600_000,
    projects: [{ projectId: "0123456789abcdef", branch: "main", remote: "https://github.com/o/r" }],
    sessions: [{ sessionId: SESSION, projectId: "0123456789abcdef", title: "Session", status: "idle", updatedAtMs: clock - 4 * 3_600_000, pendingApprovals: 0, startedFrom: "phone", mode: "auto-edits", model: "network/qwen3-coder:30b" }],
  };
  const sent: Array<{ agentId: string; action: string; args: Record<string, unknown> }> = [];
  failover.attach({ machinesFor: async () => [mac], send: async (_u, agentId, action, args) => (sent.push({ agentId, action, args }), { status: 200, body: { commandId: "c1" } }) });
  const state = async () => parseAccountState((await rows.getKeyedRow("cloudfailover:u1"))?.state);
  return { failover, conversations, sent, state, rows, mac: () => mac, setMac: (m: Partial<CodeMachineLike>) => (mac = { ...mac, ...m }), tick: (ms: number) => (clock += ms) };
}

/** The Mac's transcript: what the provider gives (code-remote.ts RemoteMessage). */
const TRANSCRIPT = [
  { id: "u-aaaaaaaa-1", role: "user" as const, content: "Add conversion tracking", at: 1_000, by: "remote" },
  { id: "a-aaaaaaaa-2", role: "assistant" as const, content: "Done: added the pixel.", at: 2_000, turnId: "t1", steps: [{ tool: "edit_file", detail: "index.html", status: "ok" }], changedFiles: ["index.html"], answerAt: 6 },
  { id: "n-aaaaaaaa-3", role: "note" as const, content: "Started from iPhone", at: 3_000 },
];

describe("an end-to-end encrypted Code session's account copy", () => {
  it("is read as envelopes with the conversation they're sealed for; opened on a device it reads exactly like a plain copy", async () => {
    const key = await generateChatKey();
    const c = deviceCrypto(key);
    // The desktop app's copy (session-e2e-sync.ts) is the provider's copy (session-account-sync.ts), sealed.
    const plain = await Promise.all(TRANSCRIPT.map((m) => accountMessage(m, m.at)));
    expect(plain).toEqual(TRANSCRIPT.map((m) => macAccountMessage(m as never, m.at)));
    const sealed = await Promise.all(plain.map((m) => c.sealMessage(SESSION, m)));

    // A plain account's copy, as a baseline.
    const p = setup();
    p.conversations.accountE2EOn = false;
    p.conversations.convs.set(SESSION, { owner: "u1", title: "X tracking", e2eTitle: null, meta: null, messages: plain.map((m) => ({ messageId: m.messageId, role: m.role, content: m.content, createdAtMs: m.createdAtMs, extra: m.extra ?? null })) });
    const plainRead = (await p.failover.accountRead("u1", p.mac(), p.mac().sessions[0])).body as any;

    const t = setup();
    t.conversations.convs.set(SESSION, {
      owner: "u1", title: "Encrypted chat", e2eTitle: (await c.sealField(SESSION, "title", "X tracking")) as never, meta: null,
      messages: sealed.map((m) => ({ messageId: m.messageId, role: m.role, content: CHAT_E2E_PLACEHOLDER, createdAtMs: m.createdAtMs, extra: null, e2e: m.e2e as never })),
    });
    const read = (await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0])).body as any;
    expect(read.conversationId).toBe(SESSION);
    expect(read.session).toMatchObject({ e2e: true, e2eTitle: { v: 1, kid: key.kid } });
    // The web reads the placeholder (it has no key); nothing of the transcript is in the answer.
    for (const item of read.tail) expect(item).toMatchObject({ content: CHAT_E2E_PLACEHOLDER, e2e: { v: 1, kid: key.kid } });
    expect(JSON.stringify(read)).not.toMatch(/conversion|pixel|index\.html|X tracking/);

    const opened = await openAccountRead(c, read);
    expect(opened.tail).toEqual(plainRead.tail);
    expect(opened.session.title).toBe("X tracking");
    // Another key (another account, a revoked device): placeholders stay, nothing breaks.
    const other = await openAccountRead(deviceCrypto(await generateChatKey()), read);
    expect(other.tail.map((x: any) => x.content)).toEqual(read.tail.map(() => CHAT_E2E_PLACEHOLDER));
  });

  it("settings while its Mac is away: the title only sealed, model and mode kept in the clear and applied on the Mac; the title waits for its app", async () => {
    const key = await generateChatKey();
    const c = deviceCrypto(key);
    const t = setup();
    expect(await t.failover.command("u1", t.mac(), "settings", { sessionId: SESSION, title: "Secret plan" })).toMatchObject({ status: 409, body: { error: "e2e_required" } });
    const e2eTitle = await c.sealField(SESSION, "title", "Secret plan");
    expect(await t.failover.command("u1", t.mac(), "settings", { sessionId: SESSION, e2eTitle, mode: "plan", model: "network/glm-4.6" })).toMatchObject({ status: 202 });
    expect(t.conversations.convs.get(SESSION)!.e2eTitle).toEqual(e2eTitle);
    const st = await t.state();
    expect(st.codeSettings?.[SESSION].settings).toEqual({ mode: "plan", model: "network/glm-4.6" });
    expect(st.codeE2E?.[SESSION].title?.e2e).toEqual(e2eTitle);
    expect(JSON.stringify(t.rows.rows.get("cloudfailover:u1"))).not.toContain("Secret plan");
    const read = (await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0])).body as any;
    expect(read.session).toMatchObject({ mode: "plan", model: "network/glm-4.6", settingsPending: true, e2eTitle });
    expect((await openAccountRead(c, read)).session.title).toBe("Secret plan");

    // Back: the provider gets the clear settings only; the sealed title stays for the app.
    t.setMac({ online: true });
    await t.failover.sweep();
    expect(t.sent).toEqual([{ agentId: "app-mac1", action: "settings", args: { sessionId: SESSION, mode: "plan", model: "network/glm-4.6" } }]);
    const inbox = await t.failover.e2eInbox("u1");
    expect(inbox).toEqual([expect.objectContaining({ sessionId: SESSION, conversationId: SESSION, messages: [], title: { e2e: e2eTitle, atMs: NOW } })]);
    expect(await t.failover.e2eInboxDone("u1", SESSION, { messageIds: [], titleAtMs: NOW })).toBe(true);
    expect(await t.failover.e2eInbox("u1")).toEqual([]);
    // A sealed title for a session that isn't end-to-end encrypted is refused.
    t.conversations.accountE2EOn = false;
    t.conversations.convs.clear();
    t.setMac({ online: false });
    t.tick(61_000);
    expect(await t.failover.command("u1", t.mac(), "settings", { sessionId: SESSION, e2eTitle })).toMatchObject({ status: 409, body: { error: "e2e_off" } });
  });

  it("messages while its Mac is away: plaintext refused, a sealed one kept for the Mac (sealed at rest), said in one line, cleared once its app ran it", async () => {
    const key = await generateChatKey();
    const c = deviceCrypto(key);
    const t = setup({ failover: true });
    // The web (no key) can't: its plain message is refused, nothing stored.
    expect(await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, text: "deploy to prod" })).toMatchObject({ status: 409, body: { error: "e2e" } });
    expect(t.conversations.convs.has(SESSION)).toBe(false);

    const one = (await sealAwayMessage(c, SESSION, "deploy to prod", NOW))!;
    const two = (await sealAwayMessage(c, SESSION, "and tag it", NOW + 5))!;
    for (const m of [one, two]) expect(await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: { messageId: m.messageId, createdAtMs: m.createdAtMs, e2e: m.envelope } })).toMatchObject({ status: 202, body: { commandId: `cloud-msg-${SESSION}` } });
    expect(t.conversations.convs.get(SESSION)!.messages.map((m) => m.content)).toEqual([CHAT_E2E_PLACEHOLDER, CHAT_E2E_PLACEHOLDER]);
    const raw = JSON.stringify([...t.rows.rows.values()]);
    expect(raw).not.toContain("deploy");
    expect((await t.state()).codeE2E?.[SESSION].messages.map((m) => m.messageId)).toEqual([one.messageId, two.messageId]);

    // One line (here the cloud is off, so the Mac runs them), never a cloud turn without a turn key; the snapshot says something waits.
    const status = (await t.failover.statuses("u1", [t.mac()])).get(SESSION)!;
    expect(status).toMatchObject({ reason: "server_off", canMessage: true });
    expect(status.text).toBe("The cloud isn't on for this server.");
    expect(((await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0])).body as any).session.queued).toBe(1);
    await t.failover.sweep();
    await t.failover.idle();
    expect((await t.state()).code).toBeUndefined();
    expect(t.sent).toEqual([]);

    // The Mac's app opens what waits and clears it.
    const inbox = await t.failover.e2eInbox("u1");
    expect(inbox[0].messages.map((m) => m.messageId)).toEqual([one.messageId, two.messageId]);
    const texts = await Promise.all(inbox[0].messages.map(async (m) => (await c.openMessage(inbox[0].conversationId, { messageId: m.messageId, role: "user", content: "", createdAtMs: m.createdAtMs, updatedAtMs: m.createdAtMs, e2e: m.e2e as never })).content));
    expect(texts).toEqual(["deploy to prod", "and tag it"]);
    expect(await t.failover.e2eInboxDone("u1", SESSION, { messageIds: [one.messageId] })).toBe(true);
    expect((await t.failover.e2eInbox("u1"))[0].messages.map((m) => m.messageId)).toEqual([two.messageId]);
    await t.failover.e2eInboxDone("u1", SESSION, { messageIds: [two.messageId] });
    expect((await t.state()).codeE2E).toBeUndefined();

    // The Mac came back before the message reached the portal: the client sends it as usual.
    t.setMac({ online: true });
    expect(await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: { messageId: "cq-x-123456", createdAtMs: NOW, e2e: one.envelope } })).toMatchObject({ status: 409, body: { error: "agent_connected" } });
  });

  it("no account copy yet (its Mac never synced one): the read still says it's end-to-end encrypted, with settings changed while it's away", async () => {
    // Production, 2026-12-15: an e2e account's session with no synced conversation read as a plain
    // session, so the iPhone sent its message in the clear (refused) and its model change never showed.
    const t = setup({ failover: true });
    expect(t.conversations.convs.has(SESSION)).toBe(false);
    const before = (await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0])).body as any;
    expect(before).toMatchObject({ synced: false, tail: [], conversationId: SESSION, session: { id: SESSION, e2e: true, model: "network/qwen3-coder:30b", queued: 0, running: false } });
    expect(await t.failover.command("u1", t.mac(), "settings", { sessionId: SESSION, model: "auto" })).toMatchObject({ status: 202 });
    const after = (await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0])).body as any;
    expect(after.session).toMatchObject({ e2e: true, model: "auto", settingsPending: true });
    // The snapshot command's answer while its Mac is away (cloud-snap) says the same.
    const snap = await t.failover.result("u1", `cloud-snap-${SESSION}`, async () => ({ machine: t.mac(), session: t.mac().sessions[0] }));
    expect((snap!.body as any).result.session).toMatchObject({ e2e: true, model: "auto", settingsPending: true });
    // Still nothing stored for it but the settings (no conversation made by a read).
    expect(t.conversations.convs.has(SESSION)).toBe(false);
    // A plain account's session with no copy reads as before: not encrypted.
    const p = setup({ failover: true });
    p.conversations.accountE2EOn = false;
    const plain = (await p.failover.accountRead("u1", p.mac(), p.mac().sessions[0])).body as any;
    expect(plain.session.e2e).toBeUndefined();
    expect(plain).toMatchObject({ synced: false, tail: [] });
  });

  it("remembers which sealed messages were sent with a step-up (the inbox signs those for the Mac)", async () => {
    const c = deviceCrypto(await generateChatKey());
    const t = setup();
    const a = (await sealAwayMessage(c, SESSION, "with step-up", NOW))!;
    const b = (await sealAwayMessage(c, SESSION, "without", NOW + 1))!;
    await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: { messageId: a.messageId, createdAtMs: a.createdAtMs, e2e: a.envelope }, stepUp: true });
    await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: { messageId: b.messageId, createdAtMs: b.createdAtMs, e2e: b.envelope }, stepUp: false });
    expect((await t.state()).codeE2E?.[SESSION].messages).toEqual([{ messageId: a.messageId, createdAtMs: a.createdAtMs, stepUp: true }, { messageId: b.messageId, createdAtMs: b.createdAtMs }]);
    expect((await t.failover.e2eInbox("u1"))[0].messages.map((m) => [m.messageId, m.stepUp])).toEqual([[a.messageId, true], [b.messageId, undefined]]);
  });

  it("works with the cloud off on the server too (failover isn't needed to keep a sealed message for the Mac)", async () => {
    const c = deviceCrypto(await generateChatKey());
    const t = setup();
    const m = (await sealAwayMessage(c, SESSION, "hello", NOW))!;
    expect(await t.failover.command("u1", t.mac(), "message", { sessionId: SESSION, e2e: { messageId: m.messageId, createdAtMs: m.createdAtMs, e2e: m.envelope } })).toMatchObject({ status: 202 });
    expect((await t.failover.e2eInbox("u1"))[0].messages).toHaveLength(1);
  });
});

describe("sealed commands from clients (routes/code.ts)", () => {
  it("a sealed message: well-formed, its envelope's time is its own and near the portal's clock", async () => {
    const c = deviceCrypto(await generateChatKey());
    const m = (await sealAwayMessage(c, SESSION, "hi", NOW))!;
    const args = { sessionId: SESSION, e2e: { messageId: m.messageId, createdAtMs: m.createdAtMs, envelope: m.envelope } };
    expect(sealedCommand("message", args, NOW + 1_000)).toEqual({ sessionId: SESSION, message: { messageId: m.messageId, createdAtMs: NOW, e2e: m.envelope } });
    expect(sealedCommand("message", { ...args, text: "also plain" }, NOW)).toBe("bad");
    expect(sealedCommand("message", { ...args, e2e: { ...args.e2e, createdAtMs: NOW + 1 } }, NOW)).toBe("bad");
    expect(sealedCommand("message", args, NOW + 3_600_000)).toBe("bad");
    expect(sealedCommand("message", { ...args, e2e: { ...args.e2e, envelope: { ...m.envelope, v: 2 } } }, NOW)).toBe("bad");
    expect(sealedCommand("message", { sessionId: SESSION, text: "plain" }, NOW)).toBeNull();
  });

  it("a sealed message with a cloud turn (docs/chat-e2e.md \"Cloud turns\"): passed on; the device's own envelope never under a turn key", async () => {
    const key = await generateChatKey();
    const c = deviceCrypto(key);
    const m = (await sealAwayMessage(c, SESSION, "hi", NOW))!;
    const cloud = { ...(await newTurnKey(key, SESSION)), history: [{ role: "user", content: "hi" }] };
    const args = { sessionId: SESSION, e2e: { messageId: m.messageId, createdAtMs: m.createdAtMs, envelope: m.envelope }, cloud };
    expect(sealedCommand("message", args, NOW)).toEqual({ sessionId: SESSION, message: { messageId: m.messageId, createdAtMs: NOW, e2e: m.envelope }, cloud });
    expect(sealedCommand("message", { ...args, cloud: { ...cloud, extra: 1 } }, NOW)).toBe("bad");
    expect(sealedCommand("message", { ...args, cloud: { ...cloud, history: [] } }, NOW)).toBe("bad");
    expect(sealedCommand("message", { ...args, e2e: { ...args.e2e, envelope: { ...m.envelope, w: cloud.wrap } } }, NOW)).toBe("bad");
    expect(sealedCommand("message", { ...args, e2e: { ...args.e2e, envelope: { ...m.envelope, kid: cloud.turnKid } } }, NOW)).toBe("bad");
    // Nor under a web turn's key (docs/chat-e2e.md "Web turns"): only the portal seals those.
    expect(sealedCommand("message", { ...args, e2e: { ...args.e2e, envelope: { ...m.envelope, kid: "w_aaaaaaaaaaaaaaaa" } } }, NOW)).toBe("bad");
    const pw = { d_desktop0001: { epk: `B${"A".repeat(86)}`, n: "A".repeat(16), c: "A".repeat(64) } };
    expect(sealedCommand("message", { ...args, e2e: { ...args.e2e, envelope: { ...m.envelope, pw } } }, NOW)).toBe("bad");
    // The turn key opens only under the chat key that wrapped it, for this conversation.
    expect((await unwrapTurnKey((k) => (k === key.kid ? key : undefined), SESSION, cloud.turnKid, cloud.wrap)).kid).toBe(cloud.turnKid);
    await expect(unwrapTurnKey((k) => (k === key.kid ? key : undefined), "another-chat", cloud.turnKid, cloud.wrap)).rejects.toThrow();
    await expect(unwrapTurnKey(() => undefined, SESSION, cloud.turnKid, cloud.wrap)).rejects.toThrow();
  });

  it("a sealed title: a field envelope instead of the title, never both", async () => {
    const e2eTitle = await encryptField(await generateChatKey(), SESSION, "title", "t");
    expect(sealedCommand("settings", { sessionId: SESSION, e2eTitle }, NOW)).toEqual({ sessionId: SESSION, title: e2eTitle });
    expect(sealedCommand("settings", { sessionId: SESSION, e2eTitle, title: "t" }, NOW)).toBe("bad");
    expect(sealedCommand("settings", { sessionId: SESSION, e2eTitle: { v: 1 } }, NOW)).toBe("bad");
    expect(sealedCommand("settings", { sessionId: SESSION, mode: "plan" }, NOW)).toBeNull();
  });
});
