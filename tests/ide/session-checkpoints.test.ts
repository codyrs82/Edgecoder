import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordSessionCheckpoint, restoreSessionCheckpoint, sessionCheckpointStatus, sessionRefKey, SESSION_REF_PREFIX } from "../../src/apps/ide/session-checkpoints.js";

// Real git (index copies, commits, refs). Windows CI and loaded agent VMs with
// global gpgsign/fsmonitor are several times slower than a laptop.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";


let dir: string;
let root: string;
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "session-ckpt-"));
  root = join(dir, "work");
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "core.autocrlf", "false");
  writeFileSync(join(root, "a.txt"), "one\n");
  writeFileSync(join(root, ".gitignore"), "ignored/\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "init");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** What the user's own git state looks like: index, stash list, branch, status. */
function userState() {
  return {
    index: git(root, "ls-files", "-s"),
    stash: git(root, "stash", "list"),
    branch: git(root, "symbolic-ref", "HEAD").trim(),
    head: git(root, "rev-parse", "HEAD").trim(),
    status: git(root, "status", "--porcelain"),
  };
}

describe("session checkpoints", () => {
  it("records each changed turn on a hidden ref without touching the index, stash or branch", async () => {
    writeFileSync(join(root, "a.txt"), "turn one\n");
    writeFileSync(join(root, "new.txt"), "new\n");
    mkdirSync(join(root, "ignored"));
    writeFileSync(join(root, "ignored", "x.txt"), "skip\n");
    git(root, "add", "a.txt"); // the user's own staged change stays staged
    const before = userState();
    const c1 = (await recordSessionCheckpoint(root, "chat-1", "11111111-1111-4111-8111-111111111111"))!;
    expect(c1.ref).toBe(`${SESSION_REF_PREFIX}chat-1/11111111-1111-4111-8111-111111111111`);
    expect(userState()).toEqual(before);
    expect(git(root, "show", `${c1.commit}:new.txt`)).toBe("new\n");
    expect(git(root, "ls-tree", "-r", "--name-only", c1.commit)).not.toMatch(/ignored/);

    // No change since: nothing new is recorded.
    expect(await recordSessionCheckpoint(root, "chat-1", "22222222-2222-4222-8222-222222222222")).toBeNull();
    writeFileSync(join(root, "a.txt"), "turn two\n");
    const c2 = (await recordSessionCheckpoint(root, "chat-1", "33333333-3333-4333-8333-333333333333"))!;
    expect(c2.commit).not.toBe(c1.commit);
    const refs = git(root, "for-each-ref", "--format=%(refname)", `${SESSION_REF_PREFIX}chat-1/`).trim().split("\n");
    expect(refs.sort()).toEqual([c1.ref, c2.ref, `${SESSION_REF_PREFIX}chat-1/latest`].sort());
    expect(git(root, "rev-parse", `${SESSION_REF_PREFIX}chat-1/latest`).trim()).toBe(c2.commit);
    expect(git(root, "stash", "list")).toBe("");
  });

  it("sees an edit made in the same second the index was written (racily clean)", async () => {
    // The worst case, made deterministic: the edit keeps the size and the timestamp the index
    // recorded, and the index was written in that same second.
    const past = new Date("2020-01-01T00:00:00Z");
    writeFileSync(join(root, "a.txt"), "turn one\n");
    utimesSync(join(root, "a.txt"), past, past);
    git(root, "add", "a.txt");
    utimesSync(join(root, ".git", "index"), past, past);
    const c1 = (await recordSessionCheckpoint(root, "racy", "t1"))!;
    writeFileSync(join(root, "a.txt"), "turn two\n");
    utimesSync(join(root, "a.txt"), past, past);
    const c2 = (await recordSessionCheckpoint(root, "racy", "t2"))!;
    expect(c2).not.toBeNull();
    expect(git(root, "show", `${c2.commit}:a.txt`)).toBe("turn two\n");
    expect(c2.commit).not.toBe(c1.commit);
  });

  it("records nothing when the tree matches HEAD or outside git", async () => {
    expect(await recordSessionCheckpoint(root, "s", "t")).toBeNull();
    expect(await recordSessionCheckpoint(dir, "s", "t")).toBeNull();
  });

  it("offers and restores the changes after they are lost, and only the lost files", async () => {
    writeFileSync(join(root, "a.txt"), "agent edit\n");
    writeFileSync(join(root, "added.txt"), "added\n");
    await recordSessionCheckpoint(root, "chat-2", "t1");
    expect((await sessionCheckpointStatus(root, "chat-2"))!.missing).toEqual([]);

    // The work disappears (as when the folder was reset or cloned again).
    git(root, "checkout", "--", "a.txt");
    rmSync(join(root, "added.txt"));
    const st = (await sessionCheckpointStatus(root, "chat-2"))!;
    expect(st.files.sort()).toEqual(["a.txt", "added.txt"]);
    expect(st.missing.sort()).toEqual(["a.txt", "added.txt"]);
    const index = git(root, "ls-files", "-s");

    const r = await restoreSessionCheckpoint(root, "chat-2");
    expect(r.restored.sort()).toEqual(["a.txt", "added.txt"]);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("agent edit\n");
    expect(readFileSync(join(root, "added.txt"), "utf8")).toBe("added\n");
    // The working tree only: the index is as it was.
    expect(git(root, "ls-files", "-s")).toBe(index);
    expect((await sessionCheckpointStatus(root, "chat-2"))!.missing).toEqual([]);
    await expect(restoreSessionCheckpoint(root, "chat-2")).rejects.toThrow(/already here/);
  });

  it("doesn't count work that was committed since as lost", async () => {
    writeFileSync(join(root, "a.txt"), "agent edit\n");
    await recordSessionCheckpoint(root, "chat-3", "t1");
    git(root, "commit", "-qam", "keep it");
    writeFileSync(join(root, "a.txt"), "edited again\n");
    expect((await sessionCheckpointStatus(root, "chat-3"))!.missing).toEqual([]);
  });

  it("refuses without changing anything when the files changed since", async () => {
    writeFileSync(join(root, "a.txt"), "agent edit\n");
    await recordSessionCheckpoint(root, "chat-4", "t1");
    git(root, "checkout", "--", "a.txt");
    writeFileSync(join(root, "a.txt"), "someone else's edit\n");
    await expect(restoreSessionCheckpoint(root, "chat-4")).rejects.toThrow(/nothing was restored.*refs\/edgecoder\/sessions\/chat-4\/latest/);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("someone else's edit\n");
  });

  it("brings the work back from the bundle after the folder is cloned again", async () => {
    const origin = join(dir, "origin.git");
    git(dir, "init", "-q", "--bare", "-b", "main", origin);
    git(root, "remote", "add", "origin", origin);
    git(root, "push", "-q", "-u", "origin", "main");
    const bundles = join(dir, "bundles");
    writeFileSync(join(root, "a.txt"), "agent edit\n");
    await recordSessionCheckpoint(root, "chat-5", "t1", { bundleDir: bundles });
    expect(existsSync(join(bundles, "chat-5.bundle"))).toBe(true);

    rmSync(root, { recursive: true, force: true });
    // As in beforeEach: Windows runners default to core.autocrlf=true, which writes "\r\n" on checkout.
    git(dir, "clone", "-q", "-c", "core.autocrlf=false", origin, root);
    expect(await sessionCheckpointStatus(root, "chat-5")).toBeNull();
    const st = (await sessionCheckpointStatus(root, "chat-5", { bundleDir: bundles }))!;
    expect(st).toMatchObject({ missing: ["a.txt"], fromBundle: true });
    await restoreSessionCheckpoint(root, "chat-5", { bundleDir: bundles });
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("agent edit\n");
  });

  it("keeps ref names safe", () => {
    expect(sessionRefKey("../a b")).toBe("a-b");
    expect(sessionRefKey("")).toBe("session");
  });
});
