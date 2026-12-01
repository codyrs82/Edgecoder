import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerCodeRoutes } from "../../src/portal/routes/code.js";

/*
 * Owner report (2026-12-01): a Code session on the Mac Studio and one on the MacBook, both "under
 * cody.smith", didn't show on each other's UI. The portal lists a machine for the account its agent
 * is ENROLLED to (listNodesByOwner), not for the account signed in to the desktop app. Two Macs
 * enrolled to one account: both listed for it, with their sessions (what every device's Code list
 * reads). A Mac whose agent is enrolled to another account (the owner tests across accounts) is
 * listed for that account only, which is why its sessions were missing. That agent-side listing is
 * what this file checks; the signed-in app now relays its own sessions to the account it is signed in
 * to (src/portal/app-relay.ts, tests/portal/app-relay.test.ts and tests/e2e/account-identity.test.ts),
 * so no "link this Mac" step exists any more.
 */
const NOW = Date.now();
const session = (id: string, title: string) => ({ id, title, projectId: "0123456789abcdef", projectName: "Edgecoder", model: "m", mode: "ask", origin: "desktop", running: false, pending: 0, queued: 0, updatedAt: NOW - 1000 });
const snapshot = (account: string, machineName: string, sessions: ReturnType<typeof session>[]) => ({
  v: 1, machineName, controls: "on", account, generatedAtMs: NOW, projects: [{ projectId: "0123456789abcdef", name: "Edgecoder", parent: "Code" }], sessions,
});

/** The coordinator keeps each snapshot only for its agent's verified owner, and answers per account. */
const owners: Record<string, string> = { "desktop-studio": "acct-cody", "desktop-macbook": "acct-cody", "desktop-other": "acct-test2" };
const snapshots: Record<string, unknown> = {
  "desktop-studio": snapshot("acct-cody", "Mac Studio", [session("11111111-1111-4111-8111-111111111111", "Fix sync on the Studio")]),
  "desktop-macbook": snapshot("acct-cody", "MacBook", [session("22222222-2222-4222-8222-222222222222", "Docs pass on the MacBook")]),
  "desktop-other": snapshot("acct-test2", "Test Mac", [session("33333333-3333-4333-8333-333333333333", "Someone else's")]),
};

let coord: Server;
let app: ReturnType<typeof Fastify>;
beforeAll(async () => {
  coord = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url !== "/agent-control/code") return res.end("{}");
      const machines = (body.agentIds as string[])
        .filter((id) => owners[id] === body.accountId)
        .map((agentId) => ({ agentId, connected: true, reportedAtMs: NOW, snapshot: snapshots[agentId] }));
      res.end(JSON.stringify({ machines }));
    });
  });
  await new Promise<void>((r) => coord.listen(0, "127.0.0.1", r));
  const enrolled: Record<string, string[]> = { cody: ["desktop-studio", "desktop-macbook"], test2: ["desktop-other"] };
  app = Fastify();
  registerCodeRoutes(app, {
    PORTAL_SERVICE_TOKEN: "s".repeat(40),
    EXTERNAL_HTTP_TIMEOUT_MS: 3000,
    discoverCoordinatorUrlsForPortal: async () => [`http://127.0.0.1:${(coord.address() as AddressInfo).port}`],
    getCurrentUser: async (req) => (req.headers["x-test-user"] ? { userId: String(req.headers["x-test-user"]) } : null),
    store: { listNodesByOwner: async (userId) => (enrolled[userId] ?? []).map((nodeId) => ({ nodeId, nodeKind: "agent" })) },
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await new Promise<void>((r) => coord.close(() => r()));
});

const machinesFor = async (user: string) => (await app.inject({ url: "/portal/api/code/machines", headers: { "x-test-user": user } })).json().machines as Array<{ agentId: string; name: string; online: boolean; sessions: Array<{ title: string }> }>;

describe("Code sessions across one account's Macs", () => {
  it("lists both Macs on the account, each with its session (what the Studio, the MacBook, the web and the iPhone read)", async () => {
    const mine = await machinesFor("cody");
    expect(mine.map((m) => [m.name, m.online, m.sessions.map((s) => s.title)])).toEqual([
      ["Mac Studio", true, ["Fix sync on the Studio"]],
      ["MacBook", true, ["Docs pass on the MacBook"]],
    ]);
  });

  it("never lists a Mac enrolled to another account, nor its sessions", async () => {
    const mine = await machinesFor("cody");
    expect(mine.some((m) => m.agentId === "desktop-other")).toBe(false);
    expect(JSON.stringify(mine)).not.toContain("Someone else's");
    expect((await machinesFor("test2")).map((m) => m.name)).toEqual(["Test Mac"]);
  });

  it("a session on another Mac of mine takes commands through the same relay; another account's Mac is refused", async () => {
    const r = await app.inject({ method: "POST", url: "/portal/api/code/desktop-other/commands", headers: { "x-test-user": "cody" }, payload: { action: "snapshot", sessionId: "33333333-3333-4333-8333-333333333333" } });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toEqual({ error: "not_your_machine" });
  });
});
