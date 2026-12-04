import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerCodeRemoteRoutes, setCodeRemoteElevation } from "../../src/apps/ide/code-remote.js";
import { projectIdOf, setProjectTrusted } from "../../src/apps/ide/workspace-trust.js";
import { agentSettingsReader } from "../../src/apps/ide/agent-settings-file.js";
import { CODE_STEP_UP_DOMAIN, NonceOnce, signCodeStepUp, verifyCodeStepUp } from "../../src/common/code-step-up-assertion.js";
import { signPortalAction } from "../../src/security/portal-action.js";
import { makeHub } from "../helpers/sessions.js";

/*
 * Security audit 2026-12-03, A2 and A5: the Mac checks for itself what the web and iPhone may raise.
 *   - Auto and Full access from the web/iPhone need the owner's on-Mac switch (off by default).
 *   - Switching to Full access and every message to a session in Full access also need the
 *     portal's signed step-up assertion for that account, session and message.
 *   - Messages in the limited modes need neither (nothing should wait on the desktop).
 */
const ACCOUNT = "acct_owner";
const SALT = "salt";
const PORTAL = generateKeyPairSync("ed25519");
const OTHER = generateKeyPairSync("ed25519");
let tmp: string;
let root: string;
let elevationOn = false;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "code-elev-"));
  process.env.EDGECODER_TRUST_FILE = join(tmp, "trusted.json");
  root = join(tmp, "work", "app");
  mkdirSync(root, { recursive: true });
  setProjectTrusted(root, true);
  elevationOn = false;
  setCodeRemoteElevation({ remoteElevation: () => elevationOn, keys: () => [PORTAL.publicKey] });
});
afterEach(() => {
  delete process.env.EDGECODER_TRUST_FILE;
  rmSync(tmp, { recursive: true, force: true });
});

async function server() {
  const { hub, checkpoints } = makeHub([{ content: "ok", toolCalls: [] }, { content: "ok", toolCalls: [] }, { content: "ok", toolCalls: [] }]);
  const app = Fastify();
  registerCodeRemoteRoutes(app, hub, { account: async () => ACCOUNT, checkpoints, machineSalt: () => SALT, branch: () => "main" });
  await app.ready();
  const command = async (body: Record<string, unknown>) => (await app.inject({ method: "POST", url: "/v1/ide/code/remote/command", payload: { requestedBy: ACCOUNT, ...body } })).json() as { status: string; error?: string; data?: any };
  const id = (await command({ action: "create", projectId: projectIdOf(root, SALT) })).data.sessionId as string;
  return { hub, command, id };
}
const sign = (sessionId: string, action: "message" | "settings", args: Record<string, unknown>, key = PORTAL.privateKey, accountId = ACCOUNT) => signCodeStepUp(key, { accountId, sessionId, action, args });

describe("A5: the on-Mac switch for Auto and Full access from the web and iPhone", () => {
  it("off by default: no switch to Auto or Full, no new session in Auto; limited-mode messages still run", async () => {
    const { command, id, hub } = await server();
    expect(await command({ action: "settings", sessionId: id, mode: "auto" })).toMatchObject({ status: "refused", error: "remote_elevation_off" });
    expect(await command({ action: "settings", sessionId: id, mode: "full", confirmFull: true, stepUp: sign(id, "settings", { mode: "full" }) })).toMatchObject({ status: "refused", error: "remote_elevation_off" });
    expect(await command({ action: "create", projectId: projectIdOf(root, SALT), mode: "auto" })).toMatchObject({ status: "refused", error: "remote_elevation_off" });
    expect(hub.peek(id)!.mode).toBe("ask");
    expect(await command({ action: "settings", sessionId: id, mode: "auto-edits" })).toMatchObject({ status: "done" });
    expect(await command({ action: "message", sessionId: id, text: "hi" })).toMatchObject({ status: "done" });
  });

  it("a session put in Full access on the Mac takes no message from the web while the switch is off", async () => {
    const { command, id, hub } = await server();
    hub.update(id, { mode: "full" }, { clientId: "d", kind: "desktop" }, { confirmFull: true });
    expect(await command({ action: "message", sessionId: id, text: "go", stepUp: sign(id, "message", { text: "go" }) })).toMatchObject({ status: "refused", error: "remote_elevation_off" });
  });

  it("on: Auto needs nothing more; the session summary says what this Mac checks", async () => {
    elevationOn = true;
    const { command, id } = await server();
    expect(await command({ action: "settings", sessionId: id, mode: "auto" })).toMatchObject({ status: "done", data: { session: { mode: "auto", stepUpAssertion: true, remoteElevation: true } } });
  });

  it("reads the switch and the relay choice from agent-settings.json (relay honoured only once chosen)", () => {
    const f = join(tmp, "agent-settings.json");
    let t = 0;
    const r = () => agentSettingsReader(f, () => (t += 2000));
    expect(r().remoteElevation()).toBe(false);
    expect(r().codeControls()).toBe("on");
    writeFileSync(f, JSON.stringify({ bleEnabled: true, codeRelay: "off" }));
    expect(r().codeControls()).toBe("on");
    writeFileSync(f, JSON.stringify({ codeRelay: "view", codeRelaySet: true, remoteElevation: true }));
    expect(r().codeControls()).toBe("view");
    expect(r().remoteElevation()).toBe(true);
    writeFileSync(f, "{broken");
    expect(r().remoteElevation()).toBe(false);
  });
});

describe("A2: the Mac checks the portal's signed step-up for Full access", () => {
  beforeEach(() => {
    elevationOn = true;
  });

  it("switching to Full access needs a valid assertion for this session and mode", async () => {
    const { command, id, hub } = await server();
    expect(await command({ action: "settings", sessionId: id, mode: "full", confirmFull: true })).toMatchObject({ status: "refused", error: "step_up_required" });
    expect(await command({ action: "settings", sessionId: id, mode: "full", confirmFull: true, stepUp: sign(id, "settings", { mode: "auto" }) })).toMatchObject({ error: "step_up_required" });
    expect(await command({ action: "settings", sessionId: id, mode: "full", confirmFull: true, stepUp: sign(id, "settings", { mode: "full" }, OTHER.privateKey) })).toMatchObject({ error: "step_up_required" });
    expect(await command({ action: "settings", sessionId: id, mode: "full", confirmFull: true, stepUp: sign(id, "settings", { mode: "full" }, PORTAL.privateKey, "acct_other") })).toMatchObject({ error: "step_up_required" });
    expect(hub.peek(id)!.mode).toBe("ask");
    expect(await command({ action: "settings", sessionId: id, mode: "full", confirmFull: true, stepUp: sign(id, "settings", { mode: "full" }) })).toMatchObject({ status: "done", data: { session: { mode: "full" } } });
  });

  it("each message to a Full-access session needs its own assertion, taken once", async () => {
    const { command, id, hub } = await server();
    hub.update(id, { mode: "full" }, { clientId: "d", kind: "desktop" }, { confirmFull: true });
    expect(await command({ action: "message", sessionId: id, text: "go" })).toMatchObject({ status: "refused", error: "step_up_required" });
    const token = sign(id, "message", { text: "go" });
    expect(await command({ action: "message", sessionId: id, text: "something else", stepUp: token })).toMatchObject({ error: "step_up_required" });
    expect(await command({ action: "message", sessionId: id, text: "go", stepUp: token })).toMatchObject({ status: "done" });
    await hub.idle(id);
    expect(await command({ action: "message", sessionId: id, text: "go", stepUp: token })).toMatchObject({ error: "step_up_required" });
  });

  it("assertions: domain-separated from portal actions, expire, and never live longer than 2 minutes", () => {
    const nonces = new NonceOnce();
    const ok = sign("s1", "message", { text: "x" });
    expect(verifyCodeStepUp(ok, { accountId: ACCOUNT, sessionId: "s1", action: "message", args: { text: "x" } }, { keys: [PORTAL.publicKey], nonces })).toMatchObject({ ok: true });
    expect(verifyCodeStepUp(ok, { accountId: ACCOUNT, sessionId: "s2", action: "message", args: { text: "x" } }, { keys: [PORTAL.publicKey], nonces: new NonceOnce() })).toMatchObject({ ok: false, reason: "wrong_session" });
    const later = Date.now() + 3 * 60_000;
    expect(verifyCodeStepUp(sign("s1", "message", { text: "x" }), { accountId: ACCOUNT, sessionId: "s1", action: "message", args: { text: "x" } }, { keys: [PORTAL.publicKey], nonces, nowMs: later })).toMatchObject({ ok: false, reason: "expired" });
    // A portal action assertion (bare JSON) signed with the same key is not a step-up assertion.
    const action = signPortalAction(PORTAL.privateKey, { accountId: ACCOUNT, action: "payout.withdraw", body: { bolt11: "lnbc1" } });
    expect(verifyCodeStepUp(action, { accountId: ACCOUNT, sessionId: "s1", action: "message", args: { text: "x" } }, { keys: [PORTAL.publicKey], nonces })).toMatchObject({ ok: false, reason: "bad_signature" });
    expect(CODE_STEP_UP_DOMAIN).toMatch(/^edgecoder-code-step-up/);
    expect(verifyCodeStepUp(ok, { accountId: ACCOUNT, sessionId: "s1", action: "message", args: { text: "x" } }, { keys: [], nonces: new NonceOnce() })).toMatchObject({ ok: false, reason: "no_key" });
  });
});
