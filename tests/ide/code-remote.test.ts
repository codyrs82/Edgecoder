import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { MAX_APPROVABLE_COMMAND_BYTES, answerStart, phoneClient, registerCodeRemoteRoutes, setCodeRemoteElevation, type RemoteSessionSnapshot } from "../../src/apps/ide/code-remote.js";
import { signCodeStepUp } from "../../src/common/code-step-up-assertion.js";
import { listTrustedProjects, loadOrCreateMachineSalt, projectIdOf, setProjectTrusted, trustedRootForId } from "../../src/apps/ide/workspace-trust.js";
import { makeHub, until, type Reply } from "../helpers/sessions.js";

/*
 * Coding sessions from the phone, the Mac's side: only the signed-in account, only trusted folders
 * (by an opaque id, never a path), strict commands, and remote turns that ask before anything that
 * isn't read-only and never learn an "always" answer.
 */
const ACCOUNT = "acct_owner";
const SALT = "test-salt";
let tmp: string;
let root: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "code-remote-"));
  process.env.EDGECODER_TRUST_FILE = join(tmp, "trusted.json");
  root = join(tmp, "work", "my-app");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "a.txt"), "one\n");
});
afterEach(() => {
  delete process.env.EDGECODER_TRUST_FILE;
  rmSync(tmp, { recursive: true, force: true });
});

// The owner allowed Auto and Full access from the web here, and the portal stepped up every command
// these tests send (tests/ide/code-remote-elevation.test.ts checks the refusals).
const PORTAL_KEY = generateKeyPairSync("ed25519");
async function server(replies: Reply[] = [], signedIn: string | null = ACCOUNT) {
  const { hub, checkpoints } = makeHub(replies);
  const app = Fastify();
  setCodeRemoteElevation({ remoteElevation: () => true, keys: () => [PORTAL_KEY.publicKey] });
  registerCodeRemoteRoutes(app, hub, { account: async () => signedIn, checkpoints, machineSalt: () => SALT, branch: () => "main" });
  await app.ready();
  const command = async (body: Record<string, unknown>) => {
    const by = typeof body.requestedBy === "string" ? body.requestedBy : ACCOUNT;
    const stepUp = (body.action === "message" || body.action === "settings") && typeof body.sessionId === "string" && !("stepUp" in body)
      ? { stepUp: signCodeStepUp(PORTAL_KEY.privateKey, { accountId: by, sessionId: body.sessionId, action: body.action, args: body }) }
      : {};
    const r = await app.inject({ method: "POST", url: "/v1/ide/code/remote/command", payload: { requestedBy: ACCOUNT, ...body, ...stepUp } });
    return { code: r.statusCode, body: r.json() as { status: string; error?: string; data?: any } };
  };
  return { hub, app, command };
}

describe("trusted projects", () => {
  it("lists only trusted folders that still exist, by a salted id and folder names", () => {
    const gone = join(tmp, "work", "gone");
    mkdirSync(gone);
    setProjectTrusted(root, true);
    setProjectTrusted(gone, true);
    rmSync(gone, { recursive: true });
    const list = listTrustedProjects(SALT, () => "main");
    expect(list).toEqual([{ projectId: projectIdOf(root, SALT), name: "my-app", parent: "work", branch: "main" }]);
    expect(list[0].projectId).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(list)).not.toContain(tmp);
    // A different machine salt gives a different id; a symlink spelling gives the same one.
    expect(projectIdOf(root, "other")).not.toBe(list[0].projectId);
    const link = join(tmp, "link");
    symlinkSync(root, link);
    expect(projectIdOf(link, SALT)).toBe(list[0].projectId);
    expect(trustedRootForId(list[0].projectId, SALT)).toBeTruthy();
    expect(trustedRootForId(projectIdOf(root, "other"), SALT)).toBeNull();
  });

  it("keeps one random machine salt per computer", () => {
    const file = join(tmp, "edgecoder", "machine-salt");
    const a = loadOrCreateMachineSalt(file);
    expect(a.length).toBeGreaterThan(20);
    expect(loadOrCreateMachineSalt(file)).toBe(a);
  });
});

describe("account check", () => {
  it("refuses a command or snapshot from an account that isn't signed in on this Mac", async () => {
    const { app, command } = await server();
    expect((await command({ requestedBy: "acct_other", action: "projects" })).code).toBe(403);
    expect((await app.inject({ method: "GET", url: "/v1/ide/code/remote/snapshot?account=acct_other" })).statusCode).toBe(403);
    const signedOut = await server([], null);
    expect((await signedOut.command({ action: "projects" })).code).toBe(403);
    expect((await command({ action: "projects" })).code).toBe(200);
  });
});

describe("create", () => {
  it("refuses unknown and no-longer-trusted projects, path fields and Full access", async () => {
    setProjectTrusted(root, true);
    const { command, hub } = await server();
    const projects = (await command({ action: "projects" })).body.data.projects as Array<{ projectId: string }>;
    const id = projects[0].projectId;
    expect((await command({ action: "create", projectId: "0123456789abcdef" })).body).toMatchObject({ status: "refused", error: "no_such_project" });
    // A raw path is never accepted, under any name.
    for (const extra of [{ projectRoot: root }, { path: root }]) {
      const r = await command({ action: "create", projectId: id, ...extra });
      expect(r.code).toBe(400);
      expect(r.body.error).toBe("invalid_request");
    }
    // Full access is turned on in a session (with a confirm), never when one is created.
    expect((await command({ action: "create", projectId: id, mode: "full" })).body).toMatchObject({ status: "refused", error: "full_after_create" });
    // Untrusted after the phone listed it.
    setProjectTrusted(root, false);
    expect((await command({ action: "create", projectId: id })).body).toMatchObject({ status: "refused", error: "no_such_project" });
    expect(hub.list()).toEqual([]);
  });

  it("creates a published session owned by the account, noted as started from iPhone", async () => {
    setProjectTrusted(root, true);
    const { command, hub } = await server();
    const r = await command({ action: "create", projectId: projectIdOf(root, SALT), title: "Fix it", mode: "plan" });
    expect(r.body.status).toBe("done");
    const s = hub.peek(r.body.data.sessionId)!;
    expect(s).toMatchObject({ ownerAccount: ACCOUNT, published: true, origin: "remote", mode: "plan", title: "Fix it" });
    expect(s.transcript.map((t) => t.content)).toEqual(["Started from iPhone"]);
    // Full access needs the explicit confirm.
    expect((await command({ action: "settings", sessionId: s.id, mode: "full" })).body).toMatchObject({ status: "refused", error: "confirm_full" });
    expect((await command({ action: "create", projectId: projectIdOf(root, SALT), mode: "full" })).body).toMatchObject({ status: "refused", error: "full_after_create" });
    expect(hub.peek(s.id)!.mode).toBe("plan");
    expect(hub.list()).toHaveLength(1);
  });

  it("with no projectId: starts now in a new git scratch folder of its own, listed for the phone", async () => {
    process.env.EDGECODER_PROJECTS_DIR = join(tmp, "projects");
    try {
      const { command, hub } = await server();
      const r = await command({ action: "create", title: "Try something" });
      expect(r.body.status).toBe("done");
      expect(r.body.data.scratch).toBe(true);
      const s = hub.peek(r.body.data.sessionId)!;
      expect(s.projectRoot.startsWith(join(tmp, "projects", "Scratch") + sep)).toBe(true);
      expect(existsSync(join(s.projectRoot, ".git"))).toBe(true);
      expect(s).toMatchObject({ ownerAccount: ACCOUNT, published: true, title: "Try something" });
      expect(r.body.data.projectId).toBe(projectIdOf(s.projectRoot, SALT));
      // A second one gets its own folder; Full access still waits for the session.
      const r2 = await command({ action: "create" });
      expect(hub.peek(r2.body.data.sessionId)!.projectRoot).not.toBe(s.projectRoot);
      expect((await command({ action: "create", mode: "full" })).body).toMatchObject({ status: "refused", error: "full_after_create" });
      const projects = (await command({ action: "projects" })).body.data.projects as Array<{ projectId: string; parent: string }>;
      expect(projects.map((p) => p.projectId)).toContain(r.body.data.projectId);
      expect(JSON.stringify(projects)).not.toContain(tmp);
    } finally {
      delete process.env.EDGECODER_PROJECTS_DIR;
    }
  });
});

describe("what the phone sees", () => {
  it("only the account's own phone-started or published sessions in trusted folders, with no paths", async () => {
    setProjectTrusted(root, true);
    const { app, command, hub } = await server([
      { content: "", toolCalls: [{ name: "read_file", arguments: { path: join(root, "a.txt") } }] },
      { content: `Looked at ${root}/a.txt and ${homedir()}/notes.`, toolCalls: [] },
    ]);
    const DESK = { clientId: "d1", kind: "desktop" as const };
    const mine = (await command({ action: "create", projectId: projectIdOf(root, SALT) })).body.data.sessionId as string;
    hub.create({ projectRoot: root, client: DESK, ownerAccount: ACCOUNT }); // not published: stays on the Mac
    const other = hub.create({ projectRoot: root, client: DESK, ownerAccount: "acct_other" });
    hub.publish(other.id, true, DESK);
    expect((await command({ action: "message", sessionId: mine, text: "look" })).body.status).toBe("done");
    await hub.idle(mine);
    const snap = (await app.inject({ method: "GET", url: `/v1/ide/code/remote/snapshot?account=${ACCOUNT}` })).json();
    expect(snap.sessions.map((s: { id: string }) => s.id)).toEqual([mine]);
    expect(snap.projects).toHaveLength(1);
    const one = (await command({ action: "snapshot", sessionId: mine })).body.data as RemoteSessionSnapshot;
    expect(one.tail.at(-1)?.content).toBe("Looked at <project>/a.txt and ~/notes.");
    // The step detail keeps the platform separator (Windows: <project>\a.txt).
    expect(one.tail.at(-1)?.steps?.[0]).toMatchObject({ tool: "read_file", detail: expect.stringMatching(/^<project>[\\/]a\.txt$/) });
    for (const text of [JSON.stringify(snap), JSON.stringify(one), JSON.stringify((await command({ action: "messages", sessionId: mine })).body)]) {
      expect(text).not.toContain(tmp);
      expect(text).not.toContain(homedir());
    }
    expect((await command({ action: "snapshot", sessionId: other.id })).body).toMatchObject({ status: "refused", error: "no_such_session" });
    // Untrusting the folder hides its sessions.
    setProjectTrusted(root, false);
    expect((await command({ action: "snapshot", sessionId: mine })).body).toMatchObject({ status: "refused", error: "no_such_session" });
  });
});

describe("what the phone sees: notes between steps", () => {
  it("says where the final answer starts, after the notes before each tool call", async () => {
    setProjectTrusted(root, true);
    const { command, hub } = await server([
      { content: `Let me read ${root}/a.txt:`, toolCalls: [{ name: "read_file", arguments: { path: join(root, "a.txt") } }] },
      { content: "It says one.", toolCalls: [] },
    ]);
    const id = (await command({ action: "create", projectId: projectIdOf(root, SALT) })).body.data.sessionId as string;
    await command({ action: "message", sessionId: id, text: "look" });
    await hub.idle(id);
    const last = ((await command({ action: "snapshot", sessionId: id })).body.data as RemoteSessionSnapshot).tail.at(-1)!;
    expect(last.content).toMatch(/^Let me read <project>\/a.txt:\s+It says one.$/);
    expect(last.content.slice(last.answerAt).trim()).toBe("It says one.");
    expect(last.content.slice(0, last.answerAt).trim()).toBe("Let me read <project>/a.txt:");
  });

  it("no tool calls: no answerAt (the whole reply is the answer)", () => {
    expect(answerStart([{ type: "text", content: "Hi" }])).toBeUndefined();
    expect(answerStart([{ type: "text", content: "ab" }, { type: "tool_call" }, { type: "text", content: "c" }, { type: "tool_call" }, { type: "text", content: "de" }])).toBe(3);
  });
});

describe("remote turns", () => {
  it("ask for `npm test` even with an always rule, run `ls`, and ignore always on approve", async () => {
    setProjectTrusted(root, true);
    const { command, hub } = await server([
      { content: "", toolCalls: [{ name: "run_shell", arguments: { command: "npm test" } }] },
      { content: "", toolCalls: [{ name: "run_shell", arguments: { command: "ls" } }] },
      { content: "done", toolCalls: [] },
    ]);
    const id = (await command({ action: "create", projectId: projectIdOf(root, SALT), mode: "auto-edits" })).body.data.sessionId as string;
    const s = hub.peek(id)!;
    hub.permissions.addRule(s.projectRoot, "npm test:*");
    root = s.projectRoot;
    // The same call from the Mac runs on the rule; from the phone it asks.
    expect(hub.decide(s, "run_shell", { command: "npm test" }, { clientId: "d", kind: "desktop" }).action).toBe("run");
    expect(hub.decide(s, "run_shell", { command: "npm test" }, phoneClient(ACCOUNT)).action).toBe("ask");
    expect(hub.decide(s, "run_shell", { command: "ls" }, phoneClient(ACCOUNT)).action).toBe("run");
    expect(hub.decide(s, "run_shell", { command: "cat ~/.ssh/config" }, phoneClient(ACCOUNT)).action).toBe("refuse");
    expect(hub.decide(s, "write_file", { path: "../outside.txt", content: "x" }, phoneClient(ACCOUNT)).action).toBe("refuse");
    expect(hub.decide(s, "write_file", { path: "inside.txt", content: "x" }, phoneClient(ACCOUNT)).action).toBe("run");

    await command({ action: "message", sessionId: id, text: "test it" });
    await until(() => hub.snapshot(id).pending.length === 1, 5000, "npm test to ask");
    const snap = (await command({ action: "snapshot", sessionId: id })).body.data as RemoteSessionSnapshot;
    expect(snap.pending[0]).toMatchObject({ tool: "run_shell", command: "npm test", approvable: true });
    const rulesBefore = hub.permissions.get(root).rules;
    // Even if a client asks for "always", the phone's answer covers this call only.
    expect(hub.approve(id, snap.pending[0].callId, true, phoneClient(ACCOUNT), true)).toBe(true);
    await hub.idle(id);
    expect(hub.permissions.get(root).rules).toEqual(rulesBefore);
    expect(hub.peek(id)!.alwaysShell).toEqual([]);
    expect(hub.peek(id)!.mode).toBe("auto-edits");
    // `ls` ran without asking.
    const asked = hub.peek(id)!.transcript.flatMap((t) => t.events ?? []).filter((e) => e.type === "tool_call").map((e) => [(e as { args: { command: string } }).args.command, (e as { requires_approval?: boolean }).requires_approval]);
    expect(asked).toEqual([["npm test", true], ["ls", false]]);
  });

  it("a command too long to check on the phone can only be denied there", async () => {
    setProjectTrusted(root, true);
    const long = `npm run build -- ${"src/a.ts ".repeat(Math.ceil(MAX_APPROVABLE_COMMAND_BYTES / 9) + 2)}`;
    const { command, hub } = await server([{ content: "", toolCalls: [{ name: "run_shell", arguments: { command: long } }] }, { content: "ok", toolCalls: [] }]);
    const id = (await command({ action: "create", projectId: projectIdOf(root, SALT) })).body.data.sessionId as string;
    await command({ action: "message", sessionId: id, text: "go" });
    await until(() => hub.snapshot(id).pending.length === 1, 5000, "the long command to ask");
    const p = ((await command({ action: "snapshot", sessionId: id })).body.data as RemoteSessionSnapshot).pending[0];
    expect(p.approvable).toBe(false);
    expect(Buffer.byteLength(p.command ?? "")).toBeLessThanOrEqual(MAX_APPROVABLE_COMMAND_BYTES);
    expect((await command({ action: "approve", sessionId: id, callId: p.callId, approved: true })).body).toMatchObject({ status: "refused", error: "approve_on_mac" });
    expect(hub.snapshot(id).pending).toHaveLength(1);
    expect((await command({ action: "approve", sessionId: id, callId: p.callId, approved: false })).body.status).toBe("done");
    await hub.idle(id);
  });
});

describe("the owner's mode and session allowances from the phone and the web", () => {
  async function phoneSession(replies: Reply[] = [], mode = "ask") {
    setProjectTrusted(root, true);
    const srv = await server(replies);
    const id = (await srv.command({ action: "create", projectId: projectIdOf(root, SALT), mode })).body.data.sessionId as string;
    return { ...srv, id };
  }

  it("switches to Auto, and to Full access only with the confirm; each change is noted with who, when and which app", async () => {
    const { command, hub, id } = await phoneSession();
    const sum = (await command({ action: "snapshot", sessionId: id })).body.data.session;
    expect(sum).toMatchObject({ mode: "ask", remoteModes: true });
    expect((await command({ action: "settings", sessionId: id, mode: "auto", via: "web" })).body).toMatchObject({ status: "done", data: { session: { mode: "auto" } } });
    expect((await command({ action: "settings", sessionId: id, mode: "full" })).body).toMatchObject({ status: "refused", error: "confirm_full" });
    expect(hub.peek(id)!.mode).toBe("auto");
    expect((await command({ action: "settings", sessionId: id, mode: "full", confirmFull: true, via: "iphone" })).body).toMatchObject({ status: "done", data: { session: { mode: "full" } } });
    // Setting the same mode again isn't a change (no note).
    await command({ action: "settings", sessionId: id, mode: "full", confirmFull: true });
    const notes = hub.peek(id)!.transcript.filter((t) => t.role === "note").map((t) => t.content);
    expect(notes).toEqual([
      "Started from iPhone",
      expect.stringMatching(new RegExp(`^Mode set to Auto from the web by ${ACCOUNT} at \\d{4}-\\d\\d-\\d\\dT`)),
      expect.stringMatching(new RegExp(`^Mode set to Full access from iPhone by ${ACCOUNT} at `)),
    ]);
    // Only true is a confirm; anything else (or a stray field) is refused by the schema.
    expect((await command({ action: "settings", sessionId: id, mode: "full", confirmFull: false })).code).toBe(400);
    expect((await command({ action: "settings", sessionId: id, mode: "auto", via: "desktop" })).code).toBe(400);
  });

  it("never for another account's session (it isn't even visible), and not for a non-owner remote client", async () => {
    const { command, hub } = await phoneSession();
    const DESK = { clientId: "d1", kind: "desktop" as const };
    const other = hub.create({ projectRoot: root, client: DESK, ownerAccount: "acct_other" });
    hub.publish(other.id, true, DESK);
    expect((await command({ action: "settings", sessionId: other.id, mode: "full", confirmFull: true })).body).toMatchObject({ status: "refused", error: "no_such_session" });
    expect(hub.peek(other.id)!.mode).not.toBe("full");
    // The hub refuses a remote client that isn't the owner, whatever reaches it.
    expect(() => hub.update(other.id, { mode: "full" }, phoneClient(ACCOUNT), { confirmFull: true })).toThrow(/owner/);
    expect(() => hub.update(other.id, { mode: "auto" }, phoneClient(ACCOUNT))).toThrow(/owner/);
  });

  it("the owner's phone turn in Full access runs a command without asking; hard refusals stay refused", async () => {
    const { command, hub, id } = await phoneSession([
      { content: "", toolCalls: [{ name: "run_shell", arguments: { command: "echo hi > hi.txt" } }] },
      { content: "", toolCalls: [{ name: "run_shell", arguments: { command: "sudo rm -rf /" } }] },
      { content: "done", toolCalls: [] },
    ]);
    await command({ action: "settings", sessionId: id, mode: "full", confirmFull: true });
    await command({ action: "message", sessionId: id, text: "go" });
    await hub.idle(id);
    expect(hub.snapshot(id).pending).toEqual([]);
    const results = hub.peek(id)!.transcript.flatMap((t) => t.events ?? []).filter((e) => e.type === "tool_result" || e.type === "shell_output");
    expect(results.some((e) => e.type === "shell_output")).toBe(true);
    expect(results.find((e) => e.type === "tool_result")).toMatchObject({ error: expect.stringContaining("Full access still refuses") });
  });

  it("Allow for this session: approves the call, then the same kind runs without asking; other kinds still ask", async () => {
    const { command, hub, id } = await phoneSession([
      { content: "", toolCalls: [{ name: "run_shell", arguments: { command: "npm test" } }] },
      { content: "", toolCalls: [{ name: "run_shell", arguments: { command: "npm test -- --watch=false" } }] },
      { content: "", toolCalls: [{ name: "run_shell", arguments: { command: "npm run lint" } }] },
      { content: "done", toolCalls: [] },
    ]);
    await command({ action: "message", sessionId: id, text: "test it" });
    await until(() => hub.snapshot(id).pending.length === 1, 5000, "npm test to ask");
    const first = ((await command({ action: "snapshot", sessionId: id })).body.data as RemoteSessionSnapshot).pending[0];
    expect(first).toMatchObject({ command: "npm test", approvable: true, allowSession: "npm test commands" });
    expect((await command({ action: "approve", sessionId: id, callId: first.callId, approved: true, scope: "session", via: "web" })).body.status).toBe("done");
    await until(() => hub.snapshot(id).pending.length === 1, 5000, "npm run lint to ask");
    const snap = (await command({ action: "snapshot", sessionId: id })).body.data as RemoteSessionSnapshot;
    expect(snap.pending[0]).toMatchObject({ command: "npm run lint", allowSession: "npm run lint commands" });
    expect(snap.session.allowances).toEqual(["npm test commands"]);
    await command({ action: "approve", sessionId: id, callId: snap.pending[0].callId, approved: false });
    await hub.idle(id);
    const asked = hub.peek(id)!.transcript.flatMap((t) => t.events ?? []).filter((e) => e.type === "tool_call").map((e) => [(e as { args: { command: string } }).args.command, (e as { requires_approval?: boolean }).requires_approval]);
    expect(asked).toEqual([["npm test", true], ["npm test -- --watch=false", false], ["npm run lint", true]]);
    // Nothing was kept as an "always" rule.
    expect(hub.permissions.get(root).rules ?? []).toEqual([]);
    expect(hub.peek(id)!.alwaysShell).toEqual([]);
  });
});
