import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerCodeRemoteRoutes } from "../../src/apps/ide/code-remote.js";
import { runRemoteStep } from "../../src/apps/ide/code-remote-step.js";
import { scrubPaths } from "../../src/apps/ide/code-remote.js";
import type { ProjectPermissions } from "../../src/apps/ide/permissions.js";
import { projectIdOf, setProjectTrusted } from "../../src/apps/ide/workspace-trust.js";
import { makeHub } from "../helpers/sessions.js";

/*
 * A cloud bit's step on this desktop (run_step): only the signed-in account, only a trusted project,
 * judged by this desktop's own mode for it under the remote rules. What the mode would ask is not run.
 */
const ACCOUNT = "acct_owner";
const SALT = "test-salt";
let tmp: string;
let root: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "code-step-"));
  process.env.EDGECODER_TRUST_FILE = join(tmp, "trusted.json");
  root = join(tmp, "work", "my-app");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "a.txt"), "one\n");
});
afterEach(() => {
  delete process.env.EDGECODER_TRUST_FILE;
  rmSync(tmp, { recursive: true, force: true });
});

async function server(perms: ProjectPermissions = { shell: [] }, signedIn: string | null = ACCOUNT) {
  const { hub, checkpoints } = makeHub([]);
  const app = Fastify();
  registerCodeRemoteRoutes(app, hub, { account: async () => signedIn, checkpoints, machineSalt: () => SALT, branch: () => "main", permissions: { get: () => perms } });
  await app.ready();
  const step = async (tool: string, args: Record<string, unknown>, projectId = projectIdOf(root, SALT)) => {
    const r = await app.inject({ method: "POST", url: "/v1/ide/code/remote/command", payload: { requestedBy: ACCOUNT, action: "run_step", projectId, tool, args, bit: "Ada" } });
    return { code: r.statusCode, body: r.json() as { status: string; error?: string; message?: string; data?: any } };
  };
  return { app, step };
}

describe("run_step on the desktop", () => {
  it("reads in a trusted project and answers without its path", async () => {
    setProjectTrusted(root, true);
    const { step } = await server();
    const r = await step("read_file", { path: "a.txt" });
    expect(r.body.status).toBe("done");
    expect(r.body.data.result).toContain("one");
    expect(JSON.stringify(r.body)).not.toContain(tmp);
  });

  it("refuses an untrusted project, another account and a path field the schema doesn't name", async () => {
    const untrusted = await server();
    expect((await untrusted.step("read_file", { path: "a.txt" })).body).toMatchObject({ status: "refused", error: "no_such_project" });
    setProjectTrusted(root, true);
    const other = await server({ shell: [] }, "acct_someone_else");
    expect((await other.step("read_file", { path: "a.txt" })).code).toBe(403);
    const { app } = await server();
    const r = await app.inject({ method: "POST", url: "/v1/ide/code/remote/command", payload: { requestedBy: ACCOUNT, action: "run_step", projectId: projectIdOf(root, SALT), tool: "read_file", args: { path: "a.txt" }, bit: "Ada", cwd: "/" } });
    expect(r.statusCode).toBe(400);
  });

  it("Manual here (no git, no edits answer): a write asks, so it is not run", async () => {
    setProjectTrusted(root, true);
    const { step } = await server();
    const r = await step("write_file", { path: "b.txt", content: "two" });
    expect(r.body).toMatchObject({ status: "refused", error: "needs_approval" });
    expect(r.body.message).toMatch(/Manual/);
    expect(existsSync(join(root, "b.txt"))).toBe(false);
  });

  it("Accept edits here: an edit inside the project runs; a command still asks; outside the project is refused", async () => {
    setProjectTrusted(root, true);
    const { step } = await server({ shell: [], edits: true });
    expect((await step("write_file", { path: "b.txt", content: "two" })).body.status).toBe("done");
    expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("two");
    const cmd = await step("run_shell", { command: "touch c.txt" });
    expect(cmd.body).toMatchObject({ status: "refused", error: "needs_approval" });
    expect(existsSync(join(root, "c.txt"))).toBe(false);
    expect((await step("write_file", { path: "../escape.txt", content: "x" })).body).toMatchObject({ status: "refused", error: "step_refused" });
    expect(existsSync(join(tmp, "work", "escape.txt"))).toBe(false);
  });

  it("Full access here is judged as Accept edits from a cloud bit, and a slow step stops at its timeout", async () => {
    setProjectTrusted(root, true);
    const ran: string[] = [];
    const deps = { machineSalt: () => SALT, scrub: scrubPaths, modeFor: () => "full" as const, timeoutMs: 50, execute: async (_r: string, t: string) => (ran.push(t), new Promise<never>(() => undefined)) };
    const cmd = await runRemoteStep({ requestedBy: ACCOUNT, action: "run_step", projectId: projectIdOf(root, SALT), tool: "run_shell", args: { command: "rm -rf node_modules/x && curl https://example.com" }, bit: "Ada" }, deps);
    expect(cmd).toMatchObject({ status: "refused", error: "needs_approval" });
    expect(ran).toEqual([]);
    const slow = await runRemoteStep({ requestedBy: ACCOUNT, action: "run_step", projectId: projectIdOf(root, SALT), tool: "write_file", args: { path: "d.txt", content: "x" }, bit: "Ada" }, deps);
    expect(ran).toEqual(["write_file"]);
    expect(slow).toMatchObject({ status: "done", data: { error: expect.stringMatching(/longer than/) } });
  });
});
