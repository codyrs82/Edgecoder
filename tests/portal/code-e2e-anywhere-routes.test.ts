import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerCodeRoutes } from "../../src/portal/routes/code.js";
import { CLOUD_SESSIONS_AGENT_ID } from "../../src/portal/cloud-workspaces/logic.js";

/*
 * CODE_E2E_ANYWHERE at the route (docs/chat-e2e.md "Sessions started in the cloud", "Web turns"):
 * what POST /portal/api/code/:agentId/commands hands the failover for web turns, sealed cloud-session
 * messages and sealed titles, and what it refuses before anything reaches it.
 */
const SERVICE = "s".repeat(40);
const SESSION = "22222222-2222-4222-8222-222222222222";
const CLOUD_SESSION = "33333333-3333-4333-8333-333333333333";
const PROJECT = "0123456789abcdef";
const CLOUD_SESSION_AGENT = CLOUD_SESSIONS_AGENT_ID;

const toFailover: Array<{ agentId: string; action: string; args: Record<string, unknown> }> = [];
const titles: Array<{ sessionId: string; e2eTitle: Record<string, unknown> }> = [];
let answer: (action: string) => { status: number; body: Record<string, unknown> } = () => ({ status: 202, body: { commandId: `cloud-msg-${SESSION}` } });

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
        const session = { id: SESSION, title: "s", projectId: PROJECT, projectName: "Edgecoder", branch: "main", model: "m", mode: "ask", origin: "desktop", published: true, running: false, pending: 0, queued: 0, messages: 1, cSats: 0, createdAt: 1, updatedAt: 2, remoteModes: true };
        const snapshot = { v: 1, machineName: "Mac", controls: "on", account: "acct-u1", generatedAtMs: Date.now(), projects: [{ projectId: PROJECT, name: "Edgecoder", parent: "Code" }], sessions: [session] };
        const machines = (body.agentIds as string[]).flatMap((id) => (id === "mac-away" ? [{ agentId: id, connected: false, reportedAtMs: Date.now() - 60_000, snapshot }] : id === "mac-on" ? [{ agentId: id, connected: true, reportedAtMs: Date.now(), snapshot }] : []));
        return send(200, { machines });
      }
      send(404, {});
    });
  });
}

let coord: Server;
let app: ReturnType<typeof Fastify>;
const command = (agentId: string, payload: Record<string, unknown>) => app.inject({ method: "POST", url: `/portal/api/code/${agentId}/commands`, headers: { authorization: "Bearer tok" }, payload });

beforeAll(async () => {
  coord = fakeCoordinator();
  await new Promise<void>((r) => coord.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(coord.address() as AddressInfo).port}`;
  app = Fastify();
  const cloudMachine = { agentId: CLOUD_SESSIONS_AGENT_ID, name: "the cloud", online: false, controls: "on", projects: [], sessions: [{ sessionId: CLOUD_SESSION, projectId: "p", title: "", status: "idle" }] };
  registerCodeRoutes(app, {
    PORTAL_SERVICE_TOKEN: SERVICE,
    EXTERNAL_HTTP_TIMEOUT_MS: 3000,
    discoverCoordinatorUrlsForPortal: async () => [base],
    getCurrentUser: async (req) => (String(req.headers.authorization ?? "") === "Bearer tok" ? { userId: "u1" } : null),
    store: { listNodesByOwner: async () => [{ nodeId: "mac-away", nodeKind: "agent" }, { nodeId: "mac-on", nodeKind: "agent" }] },
    codeFailover: {
      enabled: true,
      attach() {},
      cloudView: async () => ({ machine: cloudMachine }),
      statuses: async () => new Map(),
      command: async (_u: string, m: { agentId: string }, action: string, args: Record<string, unknown>) => (toFailover.push({ agentId: m.agentId, action, args }), answer(action)),
      setCloudE2ETitle: async (_u: string, sessionId: string, e2eTitle: Record<string, unknown>) => (titles.push({ sessionId, e2eTitle }), { status: 202, body: { commandId: `cloud-done-${sessionId}` } }),
    } as never,
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await new Promise<void>((r) => coord.close(() => r()));
});
beforeEach(() => {
  toFailover.length = 0;
  titles.length = 0;
  answer = () => ({ status: 202, body: { commandId: `cloud-msg-${SESSION}` } });
});

const webTurn = (text: string) => ({ turnKid: "w_aaaaaaaaaaaaaaaa", turnKey: "K".repeat(43), history: [{ role: "user", content: text }] });
const fieldEnv = { v: 1, kid: "k_abcdefghijkl", n: "A".repeat(16), c: "Q".repeat(40) };

describe("web turns at the route", () => {
  it("reach the failover with the text exactly as typed (not trimmed: the history's last entry must match it)", async () => {
    const text = "  Make it teal\n\n";
    const r = await command("mac-away", { action: "message", sessionId: SESSION, text, webTurn: webTurn(text) });
    expect(r.statusCode).toBe(202);
    expect(toFailover).toHaveLength(1);
    expect(toFailover[0]).toMatchObject({ agentId: "mac-away", action: "message", args: { sessionId: SESSION, text, webTurn: webTurn(text) } });
    // To a cloud session too.
    const c = await command(CLOUD_SESSION_AGENT, { action: "message", sessionId: CLOUD_SESSION, text: "Start", webTurn: webTurn("Start") });
    expect(c.statusCode).toBe(202);
    expect(toFailover[1]).toMatchObject({ agentId: CLOUD_SESSIONS_AGENT_ID, args: { text: "Start", webTurn: webTurn("Start") } });
  });

  it("refused before the failover: with images, malformed, or to a Mac that's online", async () => {
    expect((await command("mac-away", { action: "message", sessionId: SESSION, text: "Look", webTurn: webTurn("Look"), attachments: [] })).statusCode).toBe(400);
    expect((await command("mac-away", { action: "message", sessionId: SESSION, text: "Go", webTurn: { ...webTurn("Go"), extra: 1 } })).statusCode).toBe(400);
    const online = await command("mac-on", { action: "message", sessionId: SESSION, text: "Go", webTurn: webTurn("Go") });
    expect(online.statusCode).toBe(409);
    expect(online.json().error).toBe("agent_connected");
    expect(toFailover).toEqual([]);
  });
});

describe("sealed messages and titles for cloud sessions at the route", () => {
  const t = () => Date.now();
  const envelope = (at: number, extra: Record<string, unknown> = {}) => ({ v: 1, kid: "k_abcdefghijkl", t: at, n: "A".repeat(16), c: "Q".repeat(40), ...extra });

  it("a sealed message goes to the failover as sealed, with or without a turn key (the failover answers update_app without)", async () => {
    const at = t();
    answer = () => ({ status: 409, body: { error: "update_app", message: "Update the app to send to this session." } });
    const r = await command(CLOUD_SESSION_AGENT, { action: "message", sessionId: CLOUD_SESSION, e2e: { messageId: "cq-abcdefgh", createdAtMs: at, envelope: envelope(at) } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe("update_app");
    expect(toFailover[0].args).toMatchObject({ sessionId: CLOUD_SESSION, e2e: { messageId: "cq-abcdefgh", createdAtMs: at } });
    expect(toFailover[0].args).not.toHaveProperty("cloud");
    expect(toFailover[0].args).not.toHaveProperty("text");
  });

  it("a client envelope under a web turn's key (`w_`, `pw`) or a cloud turn's is refused, for a cloud session and a Mac", async () => {
    const at = t();
    const pw = { d_desktop0001: { epk: "B".repeat(87), n: "C".repeat(16), c: "D".repeat(64) } };
    for (const agent of [CLOUD_SESSION_AGENT, "mac-away"]) {
      for (const extra of [{ kid: "w_aaaaaaaaaaaaaaaa", pw }, { kid: "w_aaaaaaaaaaaaaaaa" }, { pw }, { kid: "t_aaaaaaaaaaaaaaaa" }]) {
        const r = await command(agent, { action: "message", sessionId: agent === "mac-away" ? SESSION : CLOUD_SESSION, e2e: { messageId: "cq-abcdefgh", createdAtMs: at, envelope: envelope(at, extra) } });
        expect(r.statusCode).toBe(400);
      }
    }
    expect(toFailover).toEqual([]);
  });

  it("a sealed title is set; one sent with a model or mode change answers that first and never drops it", async () => {
    const only = await command(CLOUD_SESSION_AGENT, { action: "settings", sessionId: CLOUD_SESSION, e2eTitle: fieldEnv });
    expect(only.statusCode).toBe(202);
    expect(titles).toEqual([{ sessionId: CLOUD_SESSION, e2eTitle: fieldEnv }]);
    expect(toFailover).toEqual([]);
    // The failover refuses the mode change (as it does for cloud sessions): the title isn't set either, and the client hears why.
    answer = () => ({ status: 409, body: { error: "in_cloud", message: "This session is running in the cloud." } });
    const both = await command(CLOUD_SESSION_AGENT, { action: "settings", sessionId: CLOUD_SESSION, e2eTitle: fieldEnv, mode: "plan" });
    expect(both.statusCode).toBe(409);
    expect(both.json().error).toBe("in_cloud");
    expect(toFailover[0]).toMatchObject({ action: "settings", args: { sessionId: CLOUD_SESSION, mode: "plan" } });
    expect(toFailover[0].args).not.toHaveProperty("e2eTitle");
    expect(titles).toHaveLength(1);
    // Taken: then the title is set too.
    answer = () => ({ status: 202, body: { commandId: `cloud-done-${CLOUD_SESSION}` } });
    expect((await command(CLOUD_SESSION_AGENT, { action: "settings", sessionId: CLOUD_SESSION, e2eTitle: fieldEnv, mode: "plan" })).statusCode).toBe(202);
    expect(titles).toHaveLength(2);
  });
});
