import { describe, expect, it } from "vitest";
import type { CloudInference } from "../../src/portal/cloud-bots/runner.js";
import { parseAccountState } from "../../src/portal/cloud-failover/logic.js";
import type { KeyedRows } from "../../src/portal/cloud-failover/service.js";
import { CodeFailover, EARLIER_ON_MAC_TEXT, type CodeMachineLike, type ConversationAccess } from "../../src/portal/cloud-workspaces/code-failover.js";

/*
 * A Code session's account copy (owner, 2026-12-02: "These should be in the cloud and not on the
 * machine alone"): read at once whatever its Mac is doing, paged from the account, its settings
 * shown and changed there while the Mac is away and applied on the Mac when it's back. Failover
 * (the cloud running turns) is off here: none of this needs it.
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

type Msg = { messageId: string; role: "user" | "assistant" | "system"; content: string; createdAtMs: number; extra: Record<string, unknown> | null };
class MemoryConversations implements ConversationAccess {
  convs = new Map<string, { owner: string; e2e: boolean; title: string; meta: Record<string, unknown> | null; messages: Msg[] }>();
  accountE2EOn = false;
  async owner(id: string) {
    return this.convs.get(id)?.owner ?? null;
  }
  async isE2E(id: string) {
    return this.convs.get(id)?.e2e ?? false;
  }
  async accountE2E() {
    return this.accountE2EOn;
  }
  async create(userId: string, id: string, title: string) {
    if (!this.convs.has(id)) this.convs.set(id, { owner: userId, e2e: false, title, meta: null, messages: [] });
  }
  async latest(_u: string, id: string, max: number) {
    return (this.convs.get(id)?.messages ?? []).slice(-max);
  }
  async append(_u: string, id: string, msgs: Array<Omit<Msg, "extra"> & { extra?: Record<string, unknown> | null }>) {
    for (const m of msgs) this.convs.get(id)!.messages.push({ ...m, extra: m.extra ?? null });
  }
  async page(_u: string, id: string, max: number, beforeId: string) {
    const all = this.convs.get(id)?.messages ?? [];
    const at = all.findIndex((m) => m.messageId === beforeId);
    const older = at < 0 ? [] : all.slice(0, at);
    return { messages: older.slice(-max), more: older.length > max };
  }
  async head(userId: string, id: string) {
    const c = this.convs.get(id);
    return c && c.owner === userId ? { title: c.title, meta: c.meta } : null;
  }
  async setHead(_u: string, id: string, head: { title?: string; meta?: Record<string, unknown> }) {
    const c = this.convs.get(id)!;
    if (head.title) c.title = head.title;
    if (head.meta) c.meta = head.meta;
  }
}

function setup() {
  let clock = Date.UTC(2026, 11, 2, 12, 0, 0);
  const rows = new MemoryRows();
  const conversations = new MemoryConversations();
  const failover = new CodeFailover({
    failover: { enabled: false, graceMs: 600_000, messageGraceMs: 120_000 },
    workspacesEnabled: false,
    rows,
    manager: null,
    conversations,
    githubToken: async () => null,
    secretsEnabled: false,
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
    projects: [{ projectId: "0123456789abcdef", branch: "main" }],
    sessions: [{ sessionId: SESSION, projectId: "0123456789abcdef", title: "Set up X conversion tracking", status: "idle", updatedAtMs: clock - 4 * 3_600_000, pendingApprovals: 0, startedFrom: "phone", mode: "auto-edits", model: "network/qwen3-coder:30b" }],
  };
  const sent: Array<{ agentId: string; action: string; args: Record<string, unknown> }> = [];
  failover.attach({ machinesFor: async () => [mac], send: async (_u, agentId, action, args) => (sent.push({ agentId, action, args }), { status: 200, body: { commandId: "c1" } }) });
  const state = async () => parseAccountState((await rows.getKeyedRow("cloudfailover:u1"))?.state);
  return { failover, conversations, sent, state, mac: () => mac, setMac: (m: Partial<CodeMachineLike>) => (mac = { ...mac, ...m }), tick: (ms: number) => (clock += ms) };
}

/** The Mac's account copy: 120 messages (session-account-sync.ts), and the line an older portal wrote. */
function synced(t: ReturnType<typeof setup>) {
  const messages: Msg[] = [{ messageId: "cloud-old-earlier", role: "system", content: EARLIER_ON_MAC_TEXT, createdAtMs: 0, extra: { cloudNotice: "earlier" } }];
  for (let i = 0; i < 120; i++) messages.push({ messageId: `m-${String(i).padStart(4, "0")}xx`, role: i % 2 ? "assistant" : "user", content: `message ${i}`, createdAtMs: 1_000 + i, extra: { ranIn: "mac", ...(i % 2 ? { turnId: `t${i}`, steps: [{ tool: "read_file", detail: "a.txt", status: "ok" }] } : { by: "remote" }) } });
  t.conversations.convs.set(SESSION, { owner: "u1", e2e: false, title: "Set up X conversion tracking", meta: { codeSession: { sessionId: SESSION, model: "network/qwen3-coder:30b", mode: "auto-edits", fromMac: true } }, messages });
}

describe("a Code session's account copy", () => {
  it("opens with its newest messages, its own model and mode, and no 'earlier messages are on its Mac' line", async () => {
    const t = setup();
    synced(t);
    const r = await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0]);
    expect(r.status).toBe(200);
    const body = r.body as any;
    expect(body).toMatchObject({ synced: true, more: true, session: { id: SESSION, title: "Set up X conversion tracking", model: "network/qwen3-coder:30b", mode: "auto-edits", accountCopy: true } });
    expect(body.session.cloud).toBeUndefined();
    expect(body.tail).toHaveLength(50);
    expect(body.tail.at(-1)).toMatchObject({ content: "message 119", turnId: "t119", steps: [{ tool: "read_file" }] });
    expect(JSON.stringify(body)).not.toContain(EARLIER_ON_MAC_TEXT);
    // The same while its Mac is online: the account answers; the Mac adds live state on its own read.
    t.setMac({ online: true });
    expect((await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0])).body).toMatchObject({ synced: true, session: { model: "network/qwen3-coder:30b" } });
  });

  it("pages back from the account copy", async () => {
    const t = setup();
    synced(t);
    const first = (await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0])).body as any;
    const page = (await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0], { beforeId: first.tail[0].id, limit: 30 })).body as any;
    expect(page.items.map((m: any) => m.content)).toEqual(Array.from({ length: 30 }, (_, i) => `message ${40 + i}`));
    expect(page.more).toBe(true);
    const last = (await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0], { beforeId: "m-0005xx" })).body as any;
    expect(last.items.map((m: any) => m.content)).toEqual(["message 0", "message 1", "message 2", "message 3", "message 4"]);
    expect(last.more).toBe(false);
  });

  it("no copy yet: the session with no messages (not a line pointing at the Mac); another account's: nothing", async () => {
    const t = setup();
    expect((await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0])).body).toMatchObject({ synced: false, tail: [], session: { id: SESSION } });
    t.conversations.convs.set(SESSION, { owner: "u2", e2e: false, title: "x", meta: null, messages: [] });
    expect((await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0])).status).toBe(404);
  });

  it("settings changed while its Mac is away: on the account copy at once, applied on the Mac when it's back", async () => {
    const t = setup();
    synced(t);
    expect(await t.failover.command("u1", t.mac(), "settings", { sessionId: SESSION, model: "frontier/anthropic/claude-sonnet" })).toMatchObject({ status: 202 });
    expect(await t.failover.command("u1", t.mac(), "settings", { sessionId: SESSION, mode: "plan", title: "X tracking" })).toMatchObject({ status: 202 });
    // Full access still needs its confirm.
    expect(await t.failover.command("u1", t.mac(), "settings", { sessionId: SESSION, mode: "full" })).toMatchObject({ status: 409, body: { error: "confirm_full" } });
    const read = (await t.failover.accountRead("u1", t.mac(), t.mac().sessions[0])).body as any;
    expect(read.session).toMatchObject({ title: "X tracking", model: "frontier/anthropic/claude-sonnet", mode: "plan", settingsPending: true });
    expect(t.conversations.convs.get(SESSION)!.meta).toMatchObject({ codeSession: { model: "frontier/anthropic/claude-sonnet", mode: "plan", fromMac: true } });
    // Still away: nothing sent.
    await t.failover.sweep();
    expect(t.sent).toEqual([]);
    // Back: sent to the Mac once, then the queue is empty.
    t.setMac({ online: true });
    await t.failover.sweep();
    expect(t.sent).toEqual([{ agentId: "app-mac1", action: "settings", args: { sessionId: SESSION, title: "X tracking", model: "frontier/anthropic/claude-sonnet", mode: "plan" } }]);
    expect((await t.state()).codeSettings).toBeUndefined();
    await t.failover.sweep();
    expect(t.sent).toHaveLength(1);
  });

  it("an account with end-to-end encrypted chats: a plain title is refused and nothing is written in the clear (code-session-e2e-copy.test.ts has the rest)", async () => {
    const t = setup();
    t.conversations.accountE2EOn = true;
    expect(await t.failover.command("u1", t.mac(), "settings", { sessionId: SESSION, title: "Secret plan" })).toMatchObject({ status: 409, body: { error: "e2e_required" } });
    expect(t.conversations.convs.has(SESSION)).toBe(false);
    expect(JSON.stringify(await t.state())).not.toContain("Secret plan");
  });
});
