import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forgetFreshness, prepareTurnCheckout, settleGitWork, turnsIn } from "../../src/apps/ide/checkout-freshness.js";
import { recordSessionCheckpoint, SESSION_REF_PREFIX } from "../../src/apps/ide/session-checkpoints.js";
import type { ClientRef, SessionEvent } from "../../src/apps/ide/sessions.js";
import Fastify from "fastify";
import { registerCodeRemoteRoutes } from "../../src/apps/ide/code-remote.js";
import { setProjectTrusted } from "../../src/apps/ide/workspace-trust.js";
import { makeHub } from "../helpers/sessions.js";

// A session's turns on a real (temp) git checkout with a local bare "origin": the hub's checkout
// hooks wired as the provider wires them.
const TERM: ClientRef = { clientId: "term-1", kind: "terminal", label: "Terminal" };
let dir: string;
let origin: string;
let work: string;
let other: string;
const run = (cwd: string, ...a: string[]) =>
  execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
const head = (cwd: string) => run(cwd, "rev-parse", "HEAD").trim();

function pushCommits(n: number) {
  for (let i = 0; i < n; i++) {
    writeFileSync(join(other, "remote.txt"), `change ${i}\n`);
    run(other, "add", ".");
    run(other, "commit", "-qm", `remote ${i}`);
  }
  run(other, "push", "-q", "origin", "main");
}

const checkout = (autoUpdate = true) => ({
  before: (s: { projectRoot: string }) => prepareTurnCheckout(s.projectRoot, { autoUpdate, otherTurns: turnsIn(s.projectRoot) > 1, maxAgeMs: 0 }),
  after: (s: { projectRoot: string; id: string }, turnId: string) => recordSessionCheckpoint(s.projectRoot, s.id, turnId),
});

/** Everything the model was sent (system prompt included). */
const sent = (req: unknown) => JSON.stringify(req);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sess-checkout-"));
  origin = join(dir, "origin.git");
  work = join(dir, "work");
  other = join(dir, "other");
  run(dir, "init", "-q", "--bare", "-b", "main", origin);
  run(dir, "clone", "-q", origin, work);
  run(work, "config", "core.autocrlf", "false");
  writeFileSync(join(work, "a.txt"), "one\n");
  run(work, "add", ".");
  run(work, "commit", "-qm", "init");
  run(work, "push", "-q", "-u", "origin", "main");
  run(dir, "clone", "-q", origin, other);
  forgetFreshness(work);
});
afterEach(async () => {
  // Snapshot peeks may have started git in the background: let it finish before the folder goes.
  await settleGitWork();
  forgetFreshness(work);
  rmSync(dir, { recursive: true, force: true });
});

describe("a session's checkout before each message", () => {
  it("fast-forwards a clean checkout that is behind, notes it in the transcript, and tells the model", async () => {
    pushCommits(2);
    const { hub, model } = makeHub([{ content: "Looked.", toolCalls: [] }], { checkout: checkout() });
    const s = hub.create({ projectRoot: work, client: TERM });
    const events: SessionEvent[] = [];
    hub.subscribe(s.id, TERM, 0, (e) => events.push(e));
    hub.send(s.id, "what's in remote.txt?", TERM);
    await hub.idle(s.id);
    expect(head(work)).toBe(head(other));
    const t = hub.snapshot(s.id).session.transcript;
    expect(t.map((x) => [x.role, x.content])).toEqual([["user", "what's in remote.txt?"], ["note", "Updated to origin/main (2 new commits)"], ["assistant", "Looked."]]);
    expect(sent(model.requests[0])).toMatch(/fast-forwarded to origin\/main just before this message \(2 new commits\)/);
    expect(events.some((e) => e.type === "agent" && (e.event as { type: string }).type === "checkout")).toBe(true);
  });

  it("leaves an unsafe checkout alone and tells the model to say it's behind first", async () => {
    pushCommits(3);
    writeFileSync(join(work, "a.txt"), "uncommitted\n");
    const before = head(work);
    const { hub, model } = makeHub([{ content: "This checkout is 3 commits behind origin/main.", toolCalls: [] }], { checkout: checkout() });
    const s = hub.create({ projectRoot: work, client: TERM });
    hub.send(s.id, "fix the bug", TERM);
    await hub.idle(s.id);
    expect(head(work)).toBe(before);
    expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("uncommitted\n");
    const prompt = sent(model.requests[0]);
    expect(prompt).toMatch(/is 3 commits behind origin\/main and was NOT updated, because there are uncommitted changes/);
    expect(prompt).toMatch(/Start your reply by telling the user/);
    expect(hub.snapshot(s.id).session.transcript.some((x) => x.role === "note")).toBe(false);
  });

  it("checks again before every new message, not only the first", async () => {
    const { hub, model } = makeHub([{ content: "One.", toolCalls: [] }, { content: "Two.", toolCalls: [] }], { checkout: checkout() });
    const s = hub.create({ projectRoot: work, client: TERM });
    hub.send(s.id, "first", TERM);
    await hub.idle(s.id);
    expect(sent(model.requests[0])).toMatch(/Checkout: main is up to date with origin\/main/);
    pushCommits(1);
    hub.send(s.id, "second", TERM);
    await hub.idle(s.id);
    expect(head(work)).toBe(head(other));
    expect(sent(model.requests[1])).toMatch(/fast-forwarded to origin\/main just before this message \(1 new commit\)/);
  });

  it("with the setting off, doesn't update but still tells the model", async () => {
    pushCommits(1);
    const before = head(work);
    const { hub, model } = makeHub([{ content: "Ok.", toolCalls: [] }], { checkout: checkout(false) });
    const s = hub.create({ projectRoot: work, client: TERM });
    hub.send(s.id, "hi", TERM);
    await hub.idle(s.id);
    expect(head(work)).toBe(before);
    expect(sent(model.requests[0])).toMatch(/1 commit behind origin\/main and was NOT updated/);
  });
});

describe("a session's checkpoint after each changed turn", () => {
  it("records the turn's edits on a hidden ref; the user's index and stash list are untouched", async () => {
    const { hub } = makeHub(
      [
        { content: "", toolCalls: [{ name: "write_file", arguments: { path: "b.txt", content: "agent\n" } }] },
        { content: "Wrote b.", toolCalls: [] },
        { content: "Nothing to change.", toolCalls: [] },
      ],
      { checkout: checkout() },
    );
    const s = hub.create({ projectRoot: work, client: TERM, mode: "auto-edits" });
    const index = run(work, "ls-files", "-s");
    hub.send(s.id, "write b", TERM);
    await hub.idle(s.id);
    const refs = () => run(work, "for-each-ref", "--format=%(refname)", `${SESSION_REF_PREFIX}${s.id}/`).trim().split("\n").filter(Boolean);
    expect(refs()).toHaveLength(2); // the turn's ref and latest
    expect(run(work, "show", `${SESSION_REF_PREFIX}${s.id}/latest:b.txt`)).toBe("agent\n");
    expect(run(work, "ls-files", "-s")).toBe(index);
    expect(run(work, "stash", "list")).toBe("");
    // A turn that changed nothing adds no checkpoint.
    hub.send(s.id, "anything else?", TERM);
    await hub.idle(s.id);
    expect(refs()).toHaveLength(2);
  });
});

describe("Update and Restore from the phone or web", () => {
  it("fast-forwards when safe, refuses with a reason when not, and restores lost changes", async () => {
    process.env.EDGECODER_TRUST_FILE = join(dir, "trusted.json");
    try {
      setProjectTrusted(work, true);
      const { hub, checkpoints } = makeHub([], { owner: "acct_owner" });
      const app = Fastify();
      registerCodeRemoteRoutes(app, hub, { account: async () => "acct_owner", checkpoints, machineSalt: () => "salt", branch: () => "main" });
      await app.ready();
      const command = async (body: Record<string, unknown>) =>
        (await app.inject({ method: "POST", url: "/v1/ide/code/remote/command", payload: { requestedBy: "acct_owner", ...body } })).json() as { status: string; error?: string; message?: string; data?: any };
      const s = hub.create({ projectRoot: work, client: { clientId: "p", kind: "remote", accountId: "acct_owner" } });

      pushCommits(2);
      writeFileSync(join(work, "a.txt"), "dirty\n");
      const refused = await command({ action: "update_checkout", sessionId: s.id });
      expect(refused).toMatchObject({ status: "refused", error: "not_updated" });
      expect(refused.message).toMatch(/uncommitted changes/);
      run(work, "checkout", "--", "a.txt");
      const ok = await command({ action: "update_checkout", sessionId: s.id });
      expect(ok).toMatchObject({ status: "done", data: { base: "origin/main", commits: 2 } });
      expect(head(work)).toBe(head(other));
      expect(hub.snapshot(s.id).session.transcript.at(-1)?.content).toBe("Updated to origin/main (2 new commits)");

      writeFileSync(join(work, "a.txt"), "agent work\n");
      await recordSessionCheckpoint(work, s.id, "t1");
      run(work, "checkout", "--", "a.txt");
      const restored = await command({ action: "restore_changes", sessionId: s.id });
      expect(restored).toMatchObject({ status: "done", data: { restored: ["a.txt"] } });
      expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("agent work\n");
      expect(run(work, "stash", "list")).toBe("");
      await app.close();
    } finally {
      delete process.env.EDGECODER_TRUST_FILE;
    }
  }, 40_000);
});
