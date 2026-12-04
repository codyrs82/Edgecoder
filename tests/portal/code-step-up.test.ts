import { generateKeyPairSync } from "node:crypto";
import { NonceOnce, verifyCodeStepUp } from "../../src/common/code-step-up-assertion.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerCodeRoutes } from "../../src/portal/routes/code.js";
import { asksFullAccess, CODE_CONTROL_STEP_UP_TTL_MS, createCodeStepUpGate, macCodeCommandNeedsStepUp, STEP_UP_CLIENT_HEADER, type StepUpAuditEntry } from "../../src/portal/code-step-up.js";
import { sha256Hex } from "../../src/portal/portal-utils.js";
import { testSecurity } from "./fixtures/account-security-memory.js";

/*
 * EC-01: Full access and commands that drive a Mac need a fresh step-up made in this same portal
 * session (server clock, about 5 minutes); reads, limited modes and cloud runs don't.
 */
const SERVICE = "s".repeat(40);
const SESSION = "22222222-2222-4222-8222-222222222222";
/** A session on the Mac that is already in Full access. */
const FULL = "44444444-4444-4444-8444-444444444444";
const PROJECT = "0123456789abcdef";
const CLOUD_SESSION = "33333333-3333-4333-8333-333333333333";

const sent: Array<{ agentId: string; body: any }> = [];
const cloudSent: Array<{ action: string; args: any }> = [];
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
        const snapshot = {
          v: 1, machineName: "Mac", controls: "on", account: "acct-u1", generatedAtMs: Date.now(), projects: [{ projectId: PROJECT, name: "Edgecoder", parent: "Code" }],
          sessions: [{ id: SESSION, title: "Work", projectId: PROJECT, projectName: "Edgecoder", branch: "main", model: "m", mode: "ask", origin: "desktop", published: true, running: false, pending: 1, queued: 0, messages: 1, cSats: 0, createdAt: 1, updatedAt: 2, remoteModes: true },
            { id: FULL, title: "Full", projectId: PROJECT, projectName: "Edgecoder", branch: "main", model: "m", mode: "full", origin: "desktop", published: true, running: false, pending: 1, queued: 0, messages: 1, cSats: 0, createdAt: 1, updatedAt: 2, remoteModes: true, stepUpAssertion: true }],
        };
        return send(200, { machines: body.agentIds.includes("mac-1") ? [{ agentId: "mac-1", connected: true, reportedAtMs: Date.now(), snapshot }] : [] });
      }
      const m = /^\/agent-control\/agents\/([^/]+)\/code-commands$/.exec(req.url ?? "");
      if (m) {
        sent.push({ agentId: m[1], body });
        return send(200, { ok: true, commandId: "cmd-12345678" });
      }
      send(404, {});
    });
  });
}

const { security, clock } = testSecurity();
let coord: Server;
let app: ReturnType<typeof Fastify>;
/** Two sessions (two devices) of the same account, and another account. */
const TOKENS: Record<string, string> = { tokA: "u1", tokB: "u1", tokOther: "u2" };
const as = (token: string) => ({ authorization: `Bearer ${token}` });
const command = (token: string, agentId: string, payload: Record<string, unknown>) => app.inject({ method: "POST", url: `/portal/api/code/${agentId}/commands`, headers: as(token), payload });

beforeAll(async () => {
  coord = fakeCoordinator();
  await new Promise<void>((r) => coord.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(coord.address() as AddressInfo).port}`;
  const passkeys = async (userId: string) => (userId === "u1" ? [{ credentialId: "cred-1" }] : []);
  app = Fastify();
  registerCodeRoutes(app, {
    PORTAL_SERVICE_TOKEN: SERVICE,
    EXTERNAL_HTTP_TIMEOUT_MS: 3000,
    discoverCoordinatorUrlsForPortal: async () => [base],
    getCurrentUser: async (req) => {
      const auth = String(req.headers.authorization ?? "");
      const userId = TOKENS[auth.replace(/^Bearer /, "")];
      return userId ? { userId } : null;
    },
    store: { listNodesByOwner: async (userId) => (userId === "u1" ? [{ nodeId: "mac-1", nodeKind: "agent" }] : [{ nodeId: "mac-9", nodeKind: "agent" }]) },
    // The cloud (sessions that belong to no Mac): answers at once.
    codeFailover: {
      enabled: false,
      attach() {},
      cloudView: async () => ({ machine: { agentId: "cloud-workspaces", sessions: [], projects: [] }, runners: new Map() }),
      command: async (_u: string, _m: unknown, action: string, args: unknown) => (cloudSent.push({ action, args }), { status: 202, body: { commandId: "cloud-12345678" } }),
      createCloudSession: async () => ({ status: 201, body: { sessionId: CLOUD_SESSION, agentId: "cloud-workspaces" } }),
    } as never,
    codeStepUp: createCodeStepUpGate({ security, store: { listPasskeysByUserId: passkeys }, audit: async (e) => void audit.push(e) }),
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await new Promise<void>((r) => coord.close(() => r()));
});
beforeEach(() => {
  sent.length = 0;
  cloudSent.length = 0;
  audit.length = 0;
});

describe("EC-01: step-up before Full access and Mac commands", () => {
  it("refuses Full access and a message to a Mac without a step-up (403 step_up_required), and sends nothing", async () => {
    const full = await command("tokA", "mac-1", { action: "settings", sessionId: SESSION, mode: "full", confirmFull: true });
    expect(full.statusCode).toBe(403);
    expect(full.json()).toMatchObject({ error: "step_up_required", scope: "full_access", methods: ["passkey"] });
    const msg = await command("tokA", "mac-1", { action: "message", sessionId: FULL, text: "rm -rf build" });
    expect(msg.statusCode).toBe(403);
    expect(msg.json()).toMatchObject({ error: "step_up_required", scope: "mac_command" });
    const approve = await command("tokA", "mac-1", { action: "approve", sessionId: FULL, callId: "c1", approved: true });
    expect(approve.statusCode).toBe(403);
    expect(sent).toEqual([]);
    // Each refusal is audited: the account, a short session hash, no factor, what was asked.
    expect(audit.map((e) => [e.outcome, e.scope, e.action, e.reason])).toEqual([
      ["blocked", "full_access", "settings", "step_up_missing_or_expired"],
      ["blocked", "mac_command", "message", "step_up_missing_or_expired"],
      ["blocked", "mac_command", "approve", "step_up_missing_or_expired"],
    ]);
    expect(audit[0]).toMatchObject({ userId: "u1", session: sha256Hex("tokA").slice(0, 16), factor: null, agentId: "mac-1", atMs: clock.now });
  });

  it("allows them after a fresh step-up in this session, and audits each elevation with its factor", async () => {
    await security.grantStepUp("u1", sha256Hex("tokA"), "passkey");
    const full = await command("tokA", "mac-1", { action: "settings", sessionId: SESSION, mode: "full", confirmFull: true });
    expect(full.statusCode).toBe(202);
    const msg = await command("tokA", "mac-1", { action: "message", sessionId: FULL, text: "run the tests" });
    expect(msg.statusCode).toBe(202);
    expect(sent.map((s) => s.body.action)).toEqual(["settings", "message"]);
    expect(audit).toEqual([
      { outcome: "elevated", userId: "u1", session: sha256Hex("tokA").slice(0, 16), factor: "passkey", atMs: clock.now, scope: "full_access", action: "settings", agentId: "mac-1" },
      { outcome: "elevated", userId: "u1", session: sha256Hex("tokA").slice(0, 16), factor: "passkey", atMs: clock.now, scope: "mac_command", action: "message", agentId: "mac-1" },
    ]);
    // Nothing secret in the audit: no token, no full session hash.
    expect(JSON.stringify(audit)).not.toContain("tokA");
    expect(JSON.stringify(audit)).not.toContain(sha256Hex("tokA"));
  });

  it("A2: a Mac that checks the step-up itself gets the portal's signed assertion for that message; an older Mac gets none", async () => {
    const pair = generateKeyPairSync("ed25519");
    process.env.PORTAL_ACTION_SIGNING_KEY = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    try {
      await security.grantStepUp("u1", sha256Hex("tokA"), "passkey");
      expect((await command("tokA", "mac-1", { action: "settings", sessionId: SESSION, mode: "full", confirmFull: true })).statusCode).toBe(202);
      expect((await command("tokA", "mac-1", { action: "message", sessionId: FULL, text: "run the tests", stepUp: "forged-by-the-client-xxxxxxxx" })).statusCode).toBe(202);
      const [settings, message] = sent.map((x) => x.body as { args: Record<string, unknown> });
      expect(settings.args.stepUp).toBeUndefined();
      const v = verifyCodeStepUp(message.args.stepUp as string, { accountId: "acct-u1", sessionId: FULL, action: "message", args: { text: "run the tests" } }, { keys: [pair.publicKey], nonces: new NonceOnce() });
      expect(v.ok).toBe(true);
    } finally {
      delete process.env.PORTAL_ACTION_SIGNING_KEY;
    }
  });

  it("doesn't count a step-up made in another session of the same account", async () => {
    await security.grantStepUp("u1", sha256Hex("tokA"), "totp");
    const r = await command("tokB", "mac-1", { action: "message", sessionId: FULL, text: "hi" });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe("step_up_required");
    expect(sent).toEqual([]);
    expect(audit[0]).toMatchObject({ outcome: "blocked", session: sha256Hex("tokB").slice(0, 16) });
  });

  it("refuses an expired step-up (server clock past ~5 minutes), even while the account's longer 2FA step-up lives", async () => {
    await security.grantStepUp("u1", sha256Hex("tokA"), "passkey");
    clock.now += CODE_CONTROL_STEP_UP_TTL_MS + 1;
    try {
      // The payout step-up (10 minutes here) still covers withdrawals; Mac control asks again.
      expect(security.status(await security.load("u1"), 1, sha256Hex("tokA")).stepUpActiveUntilMs).toBeGreaterThan(clock.now);
      const full = await command("tokA", "mac-1", { action: "settings", sessionId: SESSION, mode: "full", confirmFull: true });
      expect(full.statusCode).toBe(403);
      const msg = await command("tokA", "mac-1", { action: "message", sessionId: FULL, text: "hi" });
      expect(msg.statusCode).toBe(403);
      expect(sent).toEqual([]);
      // A new step-up works again.
      await security.grantStepUp("u1", sha256Hex("tokA"), "passkey");
      expect((await command("tokA", "mac-1", { action: "message", sessionId: FULL, text: "hi" })).statusCode).toBe(202);
    } finally {
      clock.now += 60 * 60 * 1000;
    }
  });

  it("an account with no second factor is told to add one", async () => {
    TOKENS.tokNoFactor = "u2";
    const r = await command("tokNoFactor", "mac-9", { action: "settings", sessionId: SESSION, mode: "full", confirmFull: true });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toMatchObject({ error: "step_up_required", methods: [] });
    expect(r.json().message).toMatch(/passkey or an authenticator app/);
    expect(audit[0]).toMatchObject({ outcome: "blocked", reason: "no_second_factor" });
  });

  it("tells an older iPhone build to use the web or desktop, and an iPhone with the step-up sheet to confirm", async () => {
    const ua = { "user-agent": "EdgeCoder/66 CFNetwork/3826 Darwin/25.0.0" };
    const old = await app.inject({ method: "POST", url: "/portal/api/code/mac-1/commands", headers: { ...as("tokA"), ...ua }, payload: { action: "message", sessionId: FULL, text: "hi" } });
    expect(old.statusCode).toBe(403);
    expect(old.json().message).toMatch(/use the web or the desktop app/);
    const fresh = await app.inject({ method: "POST", url: "/portal/api/code/mac-1/commands", headers: { ...as("tokA"), ...ua, [STEP_UP_CLIENT_HEADER]: "1" }, payload: { action: "message", sessionId: FULL, text: "hi" } });
    expect(fresh.statusCode).toBe(403);
    expect(fresh.json()).toMatchObject({ error: "step_up_required", methods: ["passkey"], stepUpSeconds: 300 });
    expect(fresh.json().message).toMatch(/^Confirm it's you/);
    expect(sent).toEqual([]);
  });

  it("A1 strict (CODE_STEP_UP_STRICT, on by default): approving a call and switching to Auto need the step-up in any mode; limited-mode messages don't", async () => {
    for (const payload of [
      { action: "approve", sessionId: SESSION, callId: "c1", approved: true },
      { action: "create", projectId: PROJECT, title: "New", mode: "auto" },
      { action: "settings", sessionId: SESSION, mode: "auto" },
    ]) {
      const r = await command("tokB", "mac-1", payload);
      expect(r.statusCode, JSON.stringify(payload)).toBe(403);
      expect(r.json().error).toBe("step_up_required");
    }
    for (const payload of [
      { action: "message", sessionId: SESSION, text: "run the tests" },
      { action: "approve", sessionId: SESSION, callId: "c1", approved: false },
      { action: "settings", sessionId: SESSION, mode: "auto-edits" },
    ]) {
      expect((await command("tokB", "mac-1", payload)).statusCode, JSON.stringify(payload)).toBe(202);
    }
  });

  it("keeps reads, limited modes, stopping and denials working without a step-up (strict off)", async () => {
    process.env.CODE_STEP_UP_STRICT = "0";
    try {
    for (const payload of [
      // A session in Manual (or Accept edits, Plan, Auto) takes messages and approvals: the Mac still asks before anything risky.
      { action: "message", sessionId: SESSION, text: "run the tests" },
      { action: "approve", sessionId: SESSION, callId: "c1", approved: true },
      { action: "plan", sessionId: SESSION, mode: "auto-edits" },
      { action: "create", projectId: PROJECT, title: "New", mode: "auto" },
      { action: "approve", sessionId: FULL, callId: "c1", approved: false },
      { action: "cancel", sessionId: FULL },
      { action: "sessions" },
      { action: "snapshot", sessionId: SESSION },
      { action: "messages", sessionId: SESSION },
      { action: "settings", sessionId: SESSION, mode: "ask" },
      { action: "settings", sessionId: SESSION, mode: "plan" },
      { action: "settings", sessionId: SESSION, mode: "auto-edits" },
      { action: "settings", sessionId: SESSION, title: "Renamed" },
      { action: "cancel", sessionId: SESSION },
      { action: "approve", sessionId: SESSION, callId: "c1", approved: false },
    ]) {
      const r = await command("tokB", "mac-1", payload);
      expect(r.statusCode, JSON.stringify(payload)).toBe(202);
    }
    } finally {
      delete process.env.CODE_STEP_UP_STRICT;
    }
    expect(audit).toEqual([]);
    const list = await app.inject({ url: "/portal/api/code/machines", headers: as("tokB") });
    expect(list.statusCode).toBe(200);
  });

  it("keeps cloud runs working without a step-up; Full access in the cloud still needs one", async () => {
    const msg = await command("tokB", "cloud-workspaces", { action: "message", sessionId: CLOUD_SESSION, text: "go" });
    expect(msg.statusCode).toBe(202);
    const approve = await command("tokB", "cloud-workspaces", { action: "approve", sessionId: CLOUD_SESSION, callId: "c1", approved: true });
    expect(approve.statusCode).toBe(202);
    const create = await app.inject({ method: "POST", url: "/portal/api/code/cloud/sessions", headers: as("tokB"), payload: { title: "New", mode: "auto" } });
    expect(create.statusCode).toBe(201);
    expect(cloudSent.map((c) => c.action)).toEqual(["message", "approve"]);
    const full = await command("tokB", "cloud-workspaces", { action: "settings", sessionId: CLOUD_SESSION, mode: "full", confirmFull: true });
    expect(full.statusCode).toBe(403);
    const fullCreate = await app.inject({ method: "POST", url: "/portal/api/code/cloud/sessions", headers: as("tokB"), payload: { title: "New", mode: "full" } });
    expect(fullCreate.statusCode).toBe(403);
    expect(cloudSent).toHaveLength(2);
    expect(sent).toEqual([]);
  });
});

describe("which commands need the step-up", () => {
  it("Full access: settings or create with mode full only", () => {
    expect(asksFullAccess("settings", { mode: "full" })).toBe(true);
    expect(asksFullAccess("create", { mode: "full" })).toBe(true);
    for (const mode of ["ask", "auto-edits", "plan", "auto", undefined]) expect(asksFullAccess("settings", { mode })).toBe(false);
  });
  it("Mac code commands: what makes the Mac act, in a session in Full access only", () => {
    for (const a of ["create", "message", "plan", "undo", "update_checkout", "restore_changes"]) expect(macCodeCommandNeedsStepUp(a, {}, "full")).toBe(true);
    expect(macCodeCommandNeedsStepUp("approve", { approved: true }, "full")).toBe(true);
    for (const mode of ["ask", "auto-edits", "plan", "auto", undefined]) {
      expect(macCodeCommandNeedsStepUp("message", {}, mode)).toBe(false);
      expect(macCodeCommandNeedsStepUp("approve", { approved: true }, mode)).toBe(false);
    }
    for (const a of ["projects", "sessions", "snapshot", "changes", "messages", "cancel", "stop_task", "unqueue", "settings"]) expect(macCodeCommandNeedsStepUp(a, {}, "full")).toBe(false);
    expect(macCodeCommandNeedsStepUp("approve", { approved: false }, "full")).toBe(false);
  });
  it("fails closed when account security isn't available", async () => {
    const gate = createCodeStepUpGate({ security: null, store: null });
    const r = await gate.check({ headers: { authorization: "Bearer x" } } as never, { userId: "u1" }, { scope: "mac_command", action: "message" });
    expect(r.ok).toBe(false);
  });
});
