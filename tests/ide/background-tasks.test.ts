import { generateKeyPairSync } from "node:crypto";
import { signCodeStepUp } from "../../src/common/code-step-up-assertion.js";
// Background tasks (src/common/background-tasks.ts): the board, a session's tasks over HTTP and its
// event stream, stopping one command without stopping the turn, and who may stop what.
import Fastify from "fastify";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_FINISHED_TASKS, TaskBoard, taskTitle, tasksEvent } from "../../src/common/background-tasks.js";
import { codeControlRequestSchema } from "../../src/common/code-relay.js";
import { registerCodeRemoteRoutes, setCodeRemoteElevation, type RemoteSessionSnapshot } from "../../src/apps/ide/code-remote.js";
import { isShellRunning, stopShell, trackShell } from "../../src/apps/ide/running-shells.js";
import type { ClientRef, SessionEvent } from "../../src/apps/ide/sessions.js";
import { registerTaskRoutes } from "../../src/apps/ide/task-routes.js";
import { projectIdOf, setProjectTrusted } from "../../src/apps/ide/workspace-trust.js";
import { cloudTurnTask } from "../../src/portal/cloud-workspaces/code-failover.js";
import { makeHub, until } from "../helpers/sessions.js";

const TERM: ClientRef = { clientId: "term-1", kind: "terminal", label: "Terminal" };
const DESK: ClientRef = { clientId: "desk-1", kind: "desktop", label: "EdgeCoder app" };

let tmp: string;
let root: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "bg-tasks-"));
  root = join(tmp, "work", "app");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "a.txt"), "one\n");
});
afterEach(() => {
  delete process.env.EDGECODER_TRUST_FILE;
  rmSync(tmp, { recursive: true, force: true });
});

function clock(start = 1_000) {
  let t = start;
  return { now: () => t, tick: (ms: number) => (t += ms) };
}

describe("TaskBoard", () => {
  it("a command: running from its call, finished or failed by its exit code, with its turn", () => {
    const c = clock();
    const b = new TaskBoard(c.now);
    expect(b.apply({ type: "agent", turnId: "turn-1", event: { type: "tool_call", id: "tc_1", tool: "run_shell", args: { command: "npm   test\n -- --watch" }, requires_approval: false } })).toBe(true);
    expect(b.list()).toEqual([{ id: "tc_1", kind: "shell", title: "npm test -- --watch", startedAt: 1_000, state: "running", stop: "task", turnId: "turn-1" }]);
    expect(b.running()).toBe(1);
    c.tick(5_000);
    expect(b.apply({ type: "agent", turnId: "turn-1", event: { type: "shell_output", id: "tc_1", stdout: "", stderr: "x", exit_code: 1 } })).toBe(true);
    expect(b.get("tc_1")).toMatchObject({ state: "failed", endedAt: 6_000 });
    // The tool_result after it changes nothing.
    expect(b.apply({ type: "tool_result", id: "tc_1", result: "{}" })).toBe(false);
    // Read tools are not tasks; text deltas change nothing.
    expect(b.apply({ type: "tool_call", id: "tc_2", tool: "read_file", args: { path: "a" }, requires_approval: false })).toBe(false);
    expect(b.apply({ type: "text", content: "hi" })).toBe(false);
  });

  it("a call that asks becomes a task only when approved", () => {
    const b = new TaskBoard();
    expect(b.apply({ type: "tool_call", id: "tc_1", tool: "run_shell", args: { command: "rm x" }, requires_approval: true })).toBe(false);
    expect(b.list()).toEqual([]);
    expect(b.apply({ type: "approval", id: "tc_1", approved: true })).toBe(true);
    expect(b.get("tc_1")?.state).toBe("running");
    b.apply({ type: "tool_call", id: "tc_2", tool: "run_shell", args: { command: "rm y" }, requires_approval: true });
    expect(b.apply({ type: "approval", id: "tc_2", approved: false })).toBe(false);
    expect(b.get("tc_2")).toBeUndefined();
  });

  it("web calls: stop is the reply's, cost from the running total; the turn's end ends them", () => {
    const b = new TaskBoard();
    b.apply({ type: "tool_call", id: "tc_w", tool: "web_search", args: { query: "svelte 5 runes" }, requires_approval: false });
    b.apply({ type: "tool_call", id: "tc_p", tool: "read_page", args: { url: "https://example.com/docs/a?x=1" }, requires_approval: false });
    expect(b.get("tc_w")).toMatchObject({ kind: "web", title: "Search: svelte 5 runes", stop: "turn" });
    expect(b.get("tc_p")?.title).toBe("Read example.com/docs/a");
    expect(b.apply({ type: "web", searches: 1, pages: 1, cSats: 0.4, addedCSats: 0.4, sources: [] })).toBe(true);
    expect(b.get("tc_p")?.cSats).toBe(0.4);
    expect(b.apply({ type: "turn_end", stopped: true })).toBe(true);
    expect(b.list().map((t) => t.state)).toEqual(["cancelled", "cancelled"]);
  });

  it("queued messages until they start or are removed", () => {
    const b = new TaskBoard();
    b.apply({ type: "queued", entry: { id: "q1", text: "and then fix the tests", by: "desktop", at: 50 } });
    b.apply({ type: "queued", entry: { id: "q2", text: "second", by: "desktop", at: 60 } });
    expect(b.list()).toMatchObject([{ id: "q1", kind: "queued", title: "and then fix the tests", startedAt: 50, stop: "task" }, { id: "q2" }]);
    expect(b.apply({ type: "unqueued", id: "q1" })).toBe(true);
    expect(b.apply({ type: "unqueued", ids: ["q2"] })).toBe(true);
    expect(b.list()).toEqual([]);
  });

  it("helpers: state, cost and a transcript of their steps; stopped ones read cancelled", () => {
    const c = clock();
    const b = new TaskBoard(c.now);
    b.apply({ type: "tentacle_started", tentacle: { id: "t1234567", task: "Write tests for parseFileRef", status: "queued", createdAt: 900, cSats: 0 } });
    expect(b.get("t1234567")).toMatchObject({ kind: "agent", title: "Write tests for parseFileRef", state: "running", startedAt: 900, transcript: true, stop: "task", cSats: 0 });
    expect(b.apply({ type: "tentacle_progress", id: "t1234567", status: "running", progress: "edit_file src/a.ts", cSats: 1.2 })).toBe(true);
    b.apply({ type: "tentacle_usage", id: "t1234567", cSats: 1.6, line: "t1234567 · qwen3-coder:30b · 1.6 cSats" });
    expect(b.get("t1234567")?.cSats).toBe(1.6);
    c.tick(1_000);
    b.apply({ type: "tentacle_finished", tentacle: { id: "t1234567", task: "Write tests for parseFileRef", status: "passed", createdAt: 900, finishedAt: 2_000, cSats: 1.6, result: { summary: "3 tests added" } } });
    expect(b.get("t1234567")).toMatchObject({ state: "finished", endedAt: 2_000 });
    expect(b.get("t1234567")?.stop).toBeUndefined();
    expect(b.log("t1234567").map((l) => l.text)).toEqual([
      "Started: Write tests for parseFileRef",
      "edit_file src/a.ts",
      "t1234567 · qwen3-coder:30b · 1.6 cSats",
      "Finished (passed): 3 tests added",
    ]);
    b.apply({ type: "tentacle_started", tentacle: { id: "t7654321", task: "x", status: "running", createdAt: 1 } });
    b.apply({ type: "tentacle_finished", tentacle: { id: "t7654321", task: "x", status: "error", createdAt: 1 } });
    expect(b.get("t7654321")?.state).toBe("failed");
  });

  it("a stopped command ends cancelled whatever its exit code; finished tasks are capped, running ones kept", () => {
    const b = new TaskBoard();
    b.apply({ type: "tool_call", id: "tc_s", tool: "run_shell", args: { command: "sleep 100" }, requires_approval: false });
    b.markStopped("tc_s");
    b.apply({ type: "shell_output", id: "tc_s", stdout: "", stderr: "", exit_code: 143 });
    expect(b.get("tc_s")?.state).toBe("cancelled");
    b.apply({ type: "tool_call", id: "tc_keep", tool: "run_shell", args: { command: "sleep 100" }, requires_approval: false });
    for (let i = 0; i < MAX_FINISHED_TASKS + 5; i++) {
      b.apply({ type: "tool_call", id: `tc_${i}`, tool: "run_shell", args: { command: "true" }, requires_approval: false });
      b.apply({ type: "shell_output", id: `tc_${i}`, stdout: "", stderr: "", exit_code: 0 });
    }
    expect(b.list().filter((t) => t.state !== "running")).toHaveLength(MAX_FINISHED_TASKS);
    expect(b.get("tc_keep")?.state).toBe("running");
    // Clearing the transcript drops finished tasks only.
    b.apply({ type: "cleared" });
    expect(b.list().map((t) => t.id)).toEqual(["tc_keep"]);
    expect(tasksEvent(b, 5)).toMatchObject({ type: "tasks", now: 5, tasks: [{ id: "tc_keep" }] });
  });

  it("titles are one short line", () => {
    expect(taskTitle("a\n\n  b")).toBe("a b");
    expect(taskTitle("x".repeat(500))).toHaveLength(160);
  });
});

describe("running commands", () => {
  it("stop only what is registered, once", () => {
    let n = 0;
    const untrack = trackShell("tc_reg", () => n++);
    expect(isShellRunning("tc_reg")).toBe(true);
    expect(stopShell("tc_reg")).toBe(true);
    expect(stopShell("tc_reg")).toBe(false);
    expect(n).toBe(1);
    untrack();
    expect(stopShell("tc_nope")).toBe(false);
  });
});

/** A session whose turn runs `sleep 30` (Full access: no approval), then answers. */
function sleeping() {
  return makeHub([
    { content: "", toolCalls: [{ name: "run_shell", arguments: { command: "sleep 30" } }] },
    { content: "It was stopped.", toolCalls: [] },
  ]);
}

describe("a session's tasks", () => {
  it("live on the event stream, listed over HTTP, and a command stops alone while the turn goes on", async () => {
    const { hub } = sleeping();
    const app = Fastify();
    registerTaskRoutes(app, hub, { chat: () => null, stopChatTask: () => false });
    const s = hub.create({ projectRoot: root, client: TERM, mode: "full" });
    const events: SessionEvent[] = [];
    hub.subscribe(s.id, DESK, 0, (e) => events.push(e));
    hub.send(s.id, "wait a bit", TERM);
    await until(() => hub.tasks(s.id).some((t) => t.kind === "shell" && t.state === "running"), 5000, "the command to run");
    const live = events.filter((e) => e.type === "tasks").at(-1) as unknown as { tasks: Array<{ kind: string; title: string; state: string }>; now: number };
    expect(live.tasks).toEqual([expect.objectContaining({ kind: "shell", title: "sleep 30", state: "running", stop: "task" })]);
    expect(typeof live.now).toBe("number");
    expect(hub.snapshot(s.id).tasks).toHaveLength(1);

    const list = await app.inject({ method: "GET", url: `/v1/ide/sessions/${s.id}/tasks` });
    expect(list.statusCode).toBe(200);
    const [task] = list.json().tasks as Array<{ id: string }>;
    const one = await app.inject({ method: "GET", url: `/v1/ide/sessions/${s.id}/tasks/${task.id}` });
    expect(one.json()).toMatchObject({ task: { id: task.id }, log: [] });

    const started = Date.now();
    const stop = await app.inject({ method: "POST", url: `/v1/ide/sessions/${s.id}/tasks/${task.id}/stop`, payload: { clientId: "desk-1", kind: "desktop" } });
    expect(stop.json()).toMatchObject({ stopped: true });
    await hub.idle(s.id);
    expect(Date.now() - started).toBeLessThan(10_000);
    // The turn went on: the model got the output with the note, and answered.
    const transcript = hub.peek(s.id)!.transcript;
    expect(transcript.at(-1)?.content).toBe("It was stopped.");
    const out = transcript.flatMap((t) => t.events ?? []).find((e) => e.type === "shell_output") as { stderr: string } | undefined;
    expect(out?.stderr).toContain("The user stopped this command.");
    expect(hub.tasks(s.id)).toEqual([expect.objectContaining({ id: task.id, state: "cancelled" })]);
    // Stopping it again stops nothing.
    expect((await app.inject({ method: "POST", url: `/v1/ide/sessions/${s.id}/tasks/${task.id}/stop`, payload: { clientId: "desk-1" } })).json()).toMatchObject({ stopped: false });
    await app.close();
  }, 20_000);

  it("unknown tasks and sessions are 404; a bad task id is 400; a queued message is removed by its stop", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { hub } = makeHub([async () => (await gate, { content: "one", toolCalls: [] }), { content: "two", toolCalls: [] }]);
    const app = Fastify();
    registerTaskRoutes(app, hub, { chat: () => null, stopChatTask: () => false });
    const s = hub.create({ projectRoot: root, client: TERM });
    expect((await app.inject({ method: "GET", url: `/v1/ide/sessions/${s.id}/tasks/tc_nope` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/v1/ide/sessions/6f1c2f9e-8d1b-4c1a-9a43-2b1a3c4d5e6f/tasks" })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/v1/ide/sessions/${s.id}/tasks/..%2Fx/stop`, payload: { clientId: "a" } })).statusCode).toBe(400);
    hub.send(s.id, "first", TERM);
    const q = hub.send(s.id, "second", DESK).queued!;
    expect(hub.tasks(s.id)).toEqual([expect.objectContaining({ id: q.id, kind: "queued", title: "second" })]);
    const r = await app.inject({ method: "POST", url: `/v1/ide/sessions/${s.id}/tasks/${q.id}/stop`, payload: { clientId: "desk-1" } });
    expect(r.json()).toMatchObject({ stopped: true });
    expect(hub.snapshot(s.id).queue).toEqual([]);
    expect(hub.tasks(s.id)).toEqual([]);
    release();
    await hub.idle(s.id);
    await app.close();
  });

  it("a desktop chat's board by its id (no hub session)", async () => {
    const { hub } = makeHub([]);
    const chatId = "6f1c2f9e-8d1b-4c1a-9a43-2b1a3c4d5e6f";
    const board = new TaskBoard();
    board.apply({ type: "tool_call", id: "tc_c", tool: "web_search", args: { query: "q" }, requires_approval: false });
    const stopped: string[] = [];
    const app = Fastify();
    registerTaskRoutes(app, hub, { chat: (id) => (id === chatId ? board : null), stopChatTask: (_id, t) => (stopped.push(t.id), true) });
    expect((await app.inject({ method: "GET", url: `/v1/ide/sessions/${chatId}/tasks` })).json().tasks).toHaveLength(1);
    expect((await app.inject({ method: "POST", url: `/v1/ide/sessions/${chatId}/tasks/tc_c/stop`, payload: { clientId: "desk-1" } })).json()).toMatchObject({ stopped: true });
    expect(stopped).toEqual(["tc_c"]);
    expect((await app.inject({ method: "POST", url: `/v1/ide/sessions/${chatId}/tasks/tc_x/stop`, payload: { clientId: "desk-1" } })).statusCode).toBe(404);
    await app.close();
  });
});

describe("from the phone and the web (code relay)", () => {
  const ACCOUNT = "acct_owner";
  const SALT = "test-salt";

  it("the snapshot lists tasks without paths; stop_task stops one; another account's session isn't there", async () => {
    process.env.EDGECODER_TRUST_FILE = join(tmp, "trusted.json");
    setProjectTrusted(root, true);
    const { hub, checkpoints } = makeHub([
      { content: "", toolCalls: [{ name: "run_shell", arguments: { command: `sleep 30 && cat ${root}/a.txt` } }] },
      { content: "ok", toolCalls: [] },
    ]);
    const app = Fastify();
    registerCodeRemoteRoutes(app, hub, { account: async () => ACCOUNT, checkpoints, machineSalt: () => SALT, branch: () => "main" });
    // The owner allowed Full access from the web on this Mac, and the portal stepped up (A2, A5).
    const portal = generateKeyPairSync("ed25519");
    setCodeRemoteElevation({ remoteElevation: () => true, keys: () => [portal.publicKey] });
    const command = async (body: Record<string, unknown>) => {
      const stepUp = (body.action === "message" || body.action === "settings") && typeof body.sessionId === "string" ? { stepUp: signCodeStepUp(portal.privateKey, { accountId: ACCOUNT, sessionId: body.sessionId, action: body.action, args: body }) } : {};
      return (await app.inject({ method: "POST", url: "/v1/ide/code/remote/command", payload: { requestedBy: ACCOUNT, ...body, ...stepUp } })).json() as { status: string; error?: string; data?: any };
    };
    const id = (await command({ action: "create", projectId: projectIdOf(root, SALT) })).data.sessionId as string;
    // Full access needs the owner's confirm; the phone's own session is the owner's.
    expect((await command({ action: "settings", sessionId: id, mode: "full", confirmFull: true })).status).toBe("done");
    await command({ action: "message", sessionId: id, text: "go" });
    await until(() => hub.tasks(id).some((t) => t.state === "running"), 5000, "the command");
    const snap = (await command({ action: "snapshot", sessionId: id })).data as RemoteSessionSnapshot;
    expect(snap.session).toMatchObject({ tasks: true, runningTasks: 1 });
    expect(snap.tasks).toEqual([expect.objectContaining({ kind: "shell", title: "sleep 30 && cat <project>/a.txt", state: "running" })]);
    expect(JSON.stringify(snap)).not.toContain(tmp);

    const DESK2: ClientRef = { clientId: "d1", kind: "desktop" };
    const other = hub.create({ projectRoot: root, client: DESK2, ownerAccount: "acct_other" });
    hub.publish(other.id, true, DESK2);
    expect(await command({ action: "stop_task", sessionId: other.id, taskId: snap.tasks![0].id })).toMatchObject({ status: "refused", error: "no_such_session" });
    // A path or any field the action doesn't name is refused.
    expect((await app.inject({ method: "POST", url: "/v1/ide/code/remote/command", payload: { requestedBy: ACCOUNT, action: "stop_task", sessionId: id, taskId: "tc_x", path: "/etc" } })).statusCode).toBe(400);
    // Another account signed in on this Mac: nothing.
    expect((await app.inject({ method: "POST", url: "/v1/ide/code/remote/command", payload: { requestedBy: "acct_other", action: "stop_task", sessionId: id, taskId: "tc_x" } })).statusCode).toBe(403);

    const r = await command({ action: "stop_task", sessionId: id, taskId: snap.tasks![0].id });
    expect(r).toMatchObject({ status: "done", data: { stopped: true } });
    await hub.idle(id);
    expect(hub.tasks(id)[0].state).toBe("cancelled");
    await app.close();
  }, 20_000);

  it("the relay's schema takes stop_task with a task id only", () => {
    const sessionId = "6f1c2f9e-8d1b-4c1a-9a43-2b1a3c4d5e6f";
    expect(codeControlRequestSchema.safeParse({ action: "stop_task", args: { sessionId, taskId: "t1234567" } }).success).toBe(true);
    expect(codeControlRequestSchema.safeParse({ action: "stop_task", args: { sessionId, taskId: "../x" } }).success).toBe(false);
    expect(codeControlRequestSchema.safeParse({ action: "stop_task", args: { sessionId, taskId: "t1", cwd: "/" } }).success).toBe(false);
  });

  it("a cloud turn is a Cloud task stopped with the turn", () => {
    expect(cloudTurnTask({ id: "turn-1", startedAtMs: 5, activity: "running npm test" }, false)).toEqual({ id: "turn-1", kind: "cloud", title: "Cloud workspace: running npm test", startedAt: 5, state: "running", stop: "turn" });
    expect(cloudTurnTask({ id: "turn-1", startedAtMs: 5 }, true).stop).toBeUndefined();
  });
});
