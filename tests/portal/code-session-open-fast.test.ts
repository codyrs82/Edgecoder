import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CloudInference } from "../../src/portal/cloud-bots/runner.js";
import type { KeyedRows } from "../../src/portal/cloud-failover/service.js";
import { CodeFailover, type ConversationAccess } from "../../src/portal/cloud-workspaces/code-failover.js";
import { MAC_READ_FALLBACK_MS, registerCodeRoutes } from "../../src/portal/routes/code.js";

/*
 * Opening a Code session never waits on its Mac (owner, 2026-12-02): an away Mac's session reads
 * from the account's copy at once, and a connected Mac that doesn't answer a read within
 * MAC_READ_FALLBACK_MS is answered from the account's copy too, long before the iPhone's 15 s.
 */
const SERVICE = "s".repeat(40);
const T0 = Date.UTC(2026, 11, 2, 12, 0, 0);
const SLOW = "11111111-1111-4111-8111-111111111111";
const AWAY = "22222222-2222-4222-8222-222222222222";
const PROJECT = "0123456789abcdef";
const CMD = "cmd-slow00001";

class MemoryRows implements KeyedRows {
  rows = new Map<string, { state: unknown; version: number }>();
  async getKeyedRow(key: string) {
    return this.rows.get(key) ?? null;
  }
  async compareAndSetKeyedRow(key: string, _expected: number | null, state: unknown, nowMs: number) {
    this.rows.set(key, { state, version: nowMs });
    return nowMs;
  }
  async listKeyedRows() {
    return [];
  }
}

type Msg = { messageId: string; role: "user" | "assistant" | "system"; content: string; createdAtMs: number; extra: Record<string, unknown> | null };
class MemoryConversations implements ConversationAccess {
  convs = new Map<string, { owner: string; messages: Msg[] }>();
  latestCalls: number[] = [];
  async owner(id: string) {
    return this.convs.get(id)?.owner ?? null;
  }
  async isE2E() {
    return false;
  }
  async accountE2E() {
    return false;
  }
  async create(userId: string, id: string) {
    if (!this.convs.has(id)) this.convs.set(id, { owner: userId, messages: [] });
  }
  async latest(_u: string, id: string, max: number) {
    this.latestCalls.push(max);
    return (this.convs.get(id)?.messages ?? []).slice(-max);
  }
  async append() {}
}

const summary = (id: string, title: string) => ({ id, title, projectId: PROJECT, projectName: "site", branch: "main", model: "m", mode: "ask", origin: "remote", published: true, running: false, pending: 0, queued: 0, messages: 3000, cSats: 0, createdAt: 1, updatedAt: T0 - 5 });
const snapshotOf = (sessions: unknown[]) => ({ v: 1, machineName: "MAW-MB-02", controls: "on", account: "acct-u1", generatedAtMs: T0 - 10, projects: [{ projectId: PROJECT, name: "site", parent: "Code", branch: "main" }], sessions });

/** mac-slow is connected but never answers a command; mac-away was last heard 4 h ago. */
let coordinatorReads = 0;
function fakeCoordinator(): Server {
  return createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const send = (status: number, j: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(j));
      };
      if (req.url === "/agent-control/code") {
        coordinatorReads++;
        const machines = [
          { agentId: "mac-slow", connected: true, reportedAtMs: T0, snapshot: snapshotOf([summary(SLOW, "Set up X conversion tracking")]) },
          { agentId: "mac-away", connected: false, reportedAtMs: T0 - 4 * 3_600_000, snapshot: snapshotOf([summary(AWAY, "Away one")]) },
        ];
        return send(200, { machines: machines.filter((m) => body.agentIds.includes(m.agentId)) });
      }
      if (/^\/agent-control\/agents\/mac-slow\/code-commands$/.test(req.url ?? "")) return send(200, { ok: true, commandId: CMD });
      if (req.url === `/agent-control/code-commands/${CMD}`) return send(200, { status: "sent", agentId: "mac-slow", action: "snapshot" });
      send(404, {});
    });
  });
}

let coord: Server;
let app: ReturnType<typeof Fastify>;
let clock = T0;
const conversations = new MemoryConversations();
const as = { "x-test-user": "u1" };

beforeAll(async () => {
  coord = fakeCoordinator();
  await new Promise<void>((r) => coord.listen(0, "127.0.0.1", r));
  const failover = new CodeFailover({
    failover: { enabled: false, graceMs: 600_000, messageGraceMs: 120_000 },
    workspacesEnabled: false,
    rows: new MemoryRows(),
    manager: null,
    conversations,
    githubToken: async () => null,
    secretsEnabled: false,
    account: async () => ({ verified: true, funded: true }),
    inference: {} as CloudInference,
    caps: { sessionCSatsPerDay: 1, accountCSatsPerDay: 1, maxPerAccount: 1, maxTotal: 1 },
    now: () => clock,
  });
  app = Fastify();
  registerCodeRoutes(app, {
    PORTAL_SERVICE_TOKEN: SERVICE,
    EXTERNAL_HTTP_TIMEOUT_MS: 3000,
    discoverCoordinatorUrlsForPortal: async () => [`http://127.0.0.1:${(coord.address() as AddressInfo).port}`],
    getCurrentUser: async (req) => (req.headers["x-test-user"] ? { userId: String(req.headers["x-test-user"]) } : null),
    store: { listNodesByOwner: async () => [{ nodeId: "mac-slow", nodeKind: "agent" }, { nodeId: "mac-away", nodeKind: "agent" }] },
    codeFailover: failover,
    now: () => clock,
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await new Promise<void>((r) => coord.close(() => r()));
});
beforeEach(() => {
  clock = T0;
  conversations.latestCalls = [];
  // A long session: 3,000 messages in the account's copy.
  for (const id of [SLOW, AWAY]) {
    conversations.convs.set(id, {
      owner: "u1",
      messages: Array.from({ length: 3000 }, (_, i) => ({ messageId: `${id.slice(0, 4)}-m${i}`, role: i % 2 ? "assistant" : "user", content: `message ${i}`, createdAtMs: T0 - 3_000_000 + i * 1000, extra: null })),
    });
  }
});

describe("opening a Code session never waits on its Mac", () => {
  it("an away Mac's long session opens from the account's copy at once, reading only its newest messages", async () => {
    const started = performance.now();
    const post = await app.inject({ method: "POST", url: "/portal/api/code/mac-away/commands", headers: as, payload: { action: "snapshot", sessionId: AWAY } });
    expect(post.statusCode).toBe(202);
    expect(post.json().commandId).toBe(`cloud-snap-${AWAY}`);
    coordinatorReads = 0;
    const get = await app.inject({ url: `/portal/api/code/commands/cloud-snap-${AWAY}`, headers: as });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(get.statusCode).toBe(200);
    const result = get.json().result;
    expect(result.session).toMatchObject({ id: AWAY, title: "Away one", accountCopy: true });
    // Not marked as the cloud's: its replies ran on the Mac.
    expect(result.session.cloud).toBeUndefined();
    expect(result.tail.at(-1)).toMatchObject({ id: `${AWAY.slice(0, 4)}-m2999`, content: "message 2999" });
    expect(conversations.latestCalls.every((n) => n <= 50)).toBe(true);
    // The poll found the session where its POST left it: no coordinator was asked again.
    expect(coordinatorReads).toBe(0);
  });

  it("an online Mac that never answers: the account's copy answers after a few seconds", async () => {
    const post = await app.inject({ method: "POST", url: "/portal/api/code/mac-slow/commands", headers: as, payload: { action: "snapshot", sessionId: SLOW } });
    expect(post.statusCode).toBe(202);
    expect(post.json().commandId).toBe(CMD);
    // Still within the Mac's time: pending, as before.
    const first = await app.inject({ url: `/portal/api/code/commands/${CMD}`, headers: as });
    expect(first.json()).toMatchObject({ status: "pending" });
    clock += MAC_READ_FALLBACK_MS;
    const started = performance.now();
    const second = await app.inject({ url: `/portal/api/code/commands/${CMD}`, headers: as });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ status: "done", result: { session: { id: SLOW, title: "Set up X conversion tracking", accountCopy: true } } });
    expect(second.json().result.tail.at(-1)).toMatchObject({ content: "message 2999" });
  });

  it("another account's poll of that command gets no account copy", async () => {
    await app.inject({ method: "POST", url: "/portal/api/code/mac-slow/commands", headers: as, payload: { action: "snapshot", sessionId: SLOW } });
    clock += MAC_READ_FALLBACK_MS;
    const r = await app.inject({ url: `/portal/api/code/commands/${CMD}`, headers: { "x-test-user": "u2" } });
    expect(r.json().result?.session).toBeUndefined();
    // Its own account's poll takes it (once).
    expect((await app.inject({ url: `/portal/api/code/commands/${CMD}`, headers: as })).json().result.session.id).toBe(SLOW);
  });

  it("an older page of messages (beforeId) is still the Mac's to answer", async () => {
    await app.inject({ method: "POST", url: "/portal/api/code/mac-slow/commands", headers: as, payload: { action: "messages", sessionId: SLOW, beforeId: "33333333-3333-4333-8333-333333333333" } });
    clock += MAC_READ_FALLBACK_MS;
    const r = await app.inject({ url: `/portal/api/code/commands/${CMD}`, headers: as });
    expect(r.json()).toMatchObject({ status: "pending" });
  });

  it("the account's copy of an online Mac's session: at once, with paging, never waiting on the Mac", async () => {
    const started = performance.now();
    const r = await app.inject({ url: `/portal/api/code/sessions/${SLOW}/account?agentId=mac-slow`, headers: as });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ synced: true, more: true, session: { id: SLOW, accountCopy: true } });
    expect(r.json().tail).toHaveLength(50);
    expect((await app.inject({ url: `/portal/api/code/sessions/${SLOW}/account?agentId=mac-slow`, headers: { "x-test-user": "u2" } })).statusCode).toBe(404);
    expect((await app.inject({ url: `/portal/api/code/sessions/${SLOW}/account?agentId=not-mine`, headers: as })).statusCode).toBe(404);
  });
});
