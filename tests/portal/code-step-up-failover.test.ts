import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerCodeRoutes } from "../../src/portal/routes/code.js";
import { createCodeStepUpGate, type StepUpAuditEntry } from "../../src/portal/code-step-up.js";
import { sha256Hex } from "../../src/portal/portal-utils.js";
import { testSecurity } from "./fixtures/account-security-memory.js";

/*
 * A3 (security audit 2026-12-03): the step-up a session in Full access needs is checked before the
 * cloud-failover branch, so a message (or approval) for an away Mac's Full-access session can't
 * reach the cloud (or be kept for the Mac) without one; and every message handed to the failover
 * says whether this session had a fresh step-up, so the Mac gets only stepped-up ones later.
 */
const SERVICE = "s".repeat(40);
const ASK = "22222222-2222-4222-8222-222222222222";
const FULL = "44444444-4444-4444-8444-444444444444";
const PROJECT = "0123456789abcdef";

const toCloud: Array<{ action: string; args: Record<string, unknown> }> = [];
const audit: StepUpAuditEntry[] = [];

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
        const session = (id: string, mode: string) => ({ id, title: mode, projectId: PROJECT, projectName: "Edgecoder", branch: "main", model: "m", mode, origin: "desktop", published: true, running: false, pending: 1, queued: 0, messages: 1, cSats: 0, createdAt: 1, updatedAt: 2, remoteModes: true });
        const snapshot = { v: 1, machineName: "Mac", controls: "on", account: "acct-u1", generatedAtMs: Date.now(), projects: [{ projectId: PROJECT, name: "Edgecoder", parent: "Code" }], sessions: [session(ASK, "ask"), session(FULL, "full")] };
        // The Mac is away: the failover answers for it.
        return send(200, { machines: body.agentIds.includes("mac-away") ? [{ agentId: "mac-away", connected: false, reportedAtMs: Date.now() - 60_000, snapshot }] : [] });
      }
      send(404, {});
    });
  });
}

const { security } = testSecurity();
let coord: Server;
let app: ReturnType<typeof Fastify>;
const TOKENS: Record<string, string> = { tokA: "u1", tokB: "u1" };
const command = (token: string, payload: Record<string, unknown>) => app.inject({ method: "POST", url: "/portal/api/code/mac-away/commands", headers: { authorization: `Bearer ${token}` }, payload });

beforeAll(async () => {
  coord = fakeCoordinator();
  await new Promise<void>((r) => coord.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(coord.address() as AddressInfo).port}`;
  app = Fastify();
  registerCodeRoutes(app, {
    PORTAL_SERVICE_TOKEN: SERVICE,
    EXTERNAL_HTTP_TIMEOUT_MS: 3000,
    discoverCoordinatorUrlsForPortal: async () => [base],
    getCurrentUser: async (req) => {
      const userId = TOKENS[String(req.headers.authorization ?? "").replace(/^Bearer /, "")];
      return userId ? { userId } : null;
    },
    store: { listNodesByOwner: async () => [{ nodeId: "mac-away", nodeKind: "agent" }] },
    codeFailover: {
      enabled: true,
      attach() {},
      cloudView: async () => null,
      statuses: async () => new Map(),
      command: async (_u: string, _m: unknown, action: string, args: Record<string, unknown>) => (toCloud.push({ action, args }), { status: 202, body: { commandId: `cloud-msg-${FULL}` } }),
    } as never,
    codeStepUp: createCodeStepUpGate({ security, store: { listPasskeysByUserId: async () => [{ credentialId: "c" }] }, audit: async (e) => void audit.push(e) }),
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await new Promise<void>((r) => coord.close(() => r()));
});
beforeEach(() => {
  toCloud.length = 0;
  audit.length = 0;
});

describe("A3: step-up before the cloud failover", () => {
  it("a message or approval for an away Mac's Full-access session needs the step-up; nothing reaches the failover without one", async () => {
    const msg = await command("tokA", { action: "message", sessionId: FULL, text: "rm -rf build" });
    expect(msg.statusCode).toBe(403);
    expect(msg.json()).toMatchObject({ error: "step_up_required", scope: "mac_command" });
    const approve = await command("tokA", { action: "approve", sessionId: FULL, callId: "c1", approved: true });
    expect(approve.statusCode).toBe(403);
    expect(toCloud).toEqual([]);
  });

  it("with a fresh step-up the message goes to the failover marked as stepped up", async () => {
    await security.grantStepUp("u1", sha256Hex("tokA"), "passkey");
    const msg = await command("tokA", { action: "message", sessionId: FULL, text: "run the tests" });
    expect(msg.statusCode).toBe(202);
    expect(toCloud).toHaveLength(1);
    expect(toCloud[0]).toMatchObject({ action: "message", args: { sessionId: FULL, text: "run the tests", stepUp: true } });
  });

  it("a limited-mode session takes messages without one; each says whether this session had a step-up (no audit noise)", async () => {
    const plain = await command("tokB", { action: "message", sessionId: ASK, text: "hello" });
    expect(plain.statusCode).toBe(202);
    const stepped = await command("tokA", { action: "message", sessionId: ASK, text: "hello again" });
    expect(stepped.statusCode).toBe(202);
    expect(toCloud.map((c) => c.args.stepUp)).toEqual([false, true]);
    expect(audit).toEqual([]);
  });

  it("a sealed message (end-to-end encrypted session) for an away Mac's Full-access session needs the step-up too", async () => {
    const t = Date.now();
    const envelope = { v: 1, kid: "k_abcdefghijkl", t, n: "A".repeat(16), c: "Q".repeat(40) };
    const r = await command("tokB", { action: "message", sessionId: FULL, e2e: { messageId: "cq-abcdefgh", createdAtMs: t, envelope } });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe("step_up_required");
    expect(toCloud).toEqual([]);
    const ask = await command("tokB", { action: "message", sessionId: ASK, e2e: { messageId: "cq-abcdefgi", createdAtMs: t, envelope } });
    expect(ask.statusCode).toBe(202);
  });

  it("a client can't claim a step-up itself (its stepUp field is dropped)", async () => {
    const r = await command("tokB", { action: "message", sessionId: ASK, text: "hi", stepUp: true });
    expect(r.statusCode).toBe(202);
    expect(toCloud.map((c) => c.args.stepUp)).toEqual([false]);
  });
});
