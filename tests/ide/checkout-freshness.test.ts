import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  autoUpdateEnabled, checkFreshness, CheckoutError, enterTurn, fastForward, forgetFreshness, inGitWorkTree, peekFreshness, prepareTurnCheckout, setAutoUpdate, settleGitWork, turnsIn, updateBlocker,
} from "../../src/apps/ide/checkout-freshness.js";

// Real git (fetch, clones, commits). Windows CI and loaded agent VMs with
// global gpgsign/fsmonitor are several times slower than a laptop.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";


// Every repository here is a temp folder: a bare "origin", the checkout under test, and a second
// clone that pushes new commits so the checkout falls behind.
let dir: string;
let origin: string;
let work: string;
let other: string;
const run = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
const head = (cwd: string) => run(cwd, "rev-parse", "HEAD").trim();

function pushCommits(n: number, file = "remote.txt") {
  for (let i = 0; i < n; i++) {
    writeFileSync(join(other, file), `change ${i} ${Math.random()}\n`);
    run(other, "add", ".");
    run(other, "commit", "-qm", `remote ${i}`);
  }
  run(other, "push", "-q", "origin", "main");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "freshness-"));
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
  await settleGitWork();
  forgetFreshness(work);
  rmSync(dir, { recursive: true, force: true });
});

describe("checkFreshness", () => {
  it("fetches and counts how far the checkout is behind its upstream", async () => {
    pushCommits(3);
    const f = (await checkFreshness(work, { maxAgeMs: 0 }))!;
    expect(f).toMatchObject({ branch: "main", base: "origin/main", upstream: "origin/main", defaultBranch: "main", ahead: 0, behind: 3, dirty: false, fetched: true });
    // Only the remote-tracking ref moved: the working tree and branch are untouched.
    expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("one\n");
  });

  it("answers from its cache within a minute, and is offline-safe", async () => {
    const a = await checkFreshness(work, { maxAgeMs: 60_000 });
    pushCommits(1);
    expect((await checkFreshness(work, { maxAgeMs: 60_000 }))!.behind).toBe(a!.behind);
    rmSync(origin, { recursive: true, force: true });
    const f = (await checkFreshness(work, { maxAgeMs: 0 }))!;
    expect(f.fetched).toBe(false);
    expect(f.fetchError).toBeTruthy();
  });

  it("compares a detached HEAD with origin's default branch", async () => {
    pushCommits(2);
    run(work, "checkout", "-q", "--detach", "HEAD");
    const f = (await checkFreshness(work, { maxAgeMs: 0 }))!;
    expect(f).toMatchObject({ branch: null, base: "origin/main", behind: 2 });
    expect(updateBlocker(f)).toMatch(/detached/);
  });

  it("is null outside git, without starting git (nothing left holding the folder)", async () => {
    const plain = mkdtempSync(join(tmpdir(), "not-git-"));
    try {
      expect(inGitWorkTree(plain)).toBe(false);
      expect(inGitWorkTree(join(work, "sub", "dir"))).toBe(true);
      expect(peekFreshness(plain)).toBeNull();
      expect(await checkFreshness(plain, { maxAgeMs: 0 })).toBeNull();
      expect(await prepareTurnCheckout(plain, { autoUpdate: true, maxAgeMs: 0 })).toEqual({ note: "" });
      await settleGitWork();
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("tracks background checks so they can be awaited", async () => {
    expect(peekFreshness(work)).toBeNull(); // none yet: a check starts in the background
    await settleGitWork();
    expect(peekFreshness(work)).toMatchObject({ branch: "main", base: "origin/main" });
  });
});

describe("fastForward (Update)", () => {
  it("fast-forwards a clean checkout", async () => {
    pushCommits(2);
    await checkFreshness(work, { maxAgeMs: 0 });
    const r = await fastForward(work);
    expect(r).toEqual({ base: "origin/main", commits: 2 });
    expect(head(work)).toBe(head(other));
  });

  it("refuses with uncommitted changes and changes nothing", async () => {
    pushCommits(1);
    await checkFreshness(work, { maxAgeMs: 0 });
    writeFileSync(join(work, "a.txt"), "my edit\n");
    const before = head(work);
    await expect(fastForward(work)).rejects.toThrow(/uncommitted changes/);
    expect(head(work)).toBe(before);
    expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("my edit\n");
  });

  it("refuses when the branch has diverged", async () => {
    pushCommits(1);
    writeFileSync(join(work, "mine.txt"), "mine\n");
    run(work, "add", ".");
    run(work, "commit", "-qm", "local");
    await checkFreshness(work, { maxAgeMs: 0 });
    const before = head(work);
    await expect(fastForward(work)).rejects.toBeInstanceOf(CheckoutError);
    await expect(fastForward(work)).rejects.toThrow(/diverged/);
    expect(head(work)).toBe(before);
  });
});

describe("prepareTurnCheckout (before each message)", () => {
  it("fast-forwards automatically when it's behind and safe, and says so", async () => {
    pushCommits(3);
    const leave = enterTurn(work);
    try {
      const r = await prepareTurnCheckout(work, { autoUpdate: true, otherTurns: turnsIn(work) > 1, maxAgeMs: 0 });
      expect(r.updated).toMatchObject({ base: "origin/main", commits: 3, line: "Updated to origin/main (3 new commits)" });
      expect(r.note).toMatch(/fast-forwarded to origin\/main/);
      expect(head(work)).toBe(head(other));
    } finally {
      leave();
    }
  });

  it("leaves a dirty checkout alone and tells the model to say it's behind", async () => {
    pushCommits(2);
    writeFileSync(join(work, "a.txt"), "uncommitted\n");
    const before = head(work);
    const r = await prepareTurnCheckout(work, { autoUpdate: true, maxAgeMs: 0 });
    expect(r.updated).toBeUndefined();
    expect(r.behind).toEqual({ base: "origin/main", commits: 2, reason: "there are uncommitted changes" });
    expect(r.note).toMatch(/is 2 commits behind origin\/main and was NOT updated, because there are uncommitted changes/);
    expect(r.note).toMatch(/Start your reply by telling the user/);
    expect(r.note).toMatch(/Never use git stash/);
    expect(head(work)).toBe(before);
    expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("uncommitted\n");
  });

  it("doesn't update while another turn works in the folder, or with the setting off", async () => {
    pushCommits(1);
    const before = head(work);
    const busy = await prepareTurnCheckout(work, { autoUpdate: true, otherTurns: true, maxAgeMs: 0 });
    expect(busy.behind?.reason).toMatch(/another chat/);
    const off = await prepareTurnCheckout(work, { autoUpdate: false, maxAgeMs: 0 });
    expect(off.behind?.reason).toMatch(/Keep the checkout current/);
    expect(head(work)).toBe(before);
  });

  it("says it's current when nothing is new, and nothing outside git", async () => {
    expect((await prepareTurnCheckout(work, { autoUpdate: true, maxAgeMs: 0 })).note).toMatch(/^Checkout: main is up to date with origin\/main/);
    expect((await prepareTurnCheckout(dir, { autoUpdate: true, maxAgeMs: 0 })).note).toBe("");
  });

  it("counts turns per folder", () => {
    const a = enterTurn(work);
    const b = enterTurn(work);
    expect(turnsIn(work)).toBe(2);
    a();
    a();
    expect(turnsIn(work)).toBe(1);
    b();
    expect(turnsIn(work)).toBe(0);
  });
});

describe("Keep the checkout current setting", () => {
  it("is on by default, and can be turned off for everything or one project", () => {
    const file = join(dir, "checkout.json");
    expect(autoUpdateEnabled(work, file)).toBe(true);
    setAutoUpdate(false, work, file);
    expect(autoUpdateEnabled(work, file)).toBe(false);
    expect(autoUpdateEnabled(other, file)).toBe(true);
    setAutoUpdate(false, null, file);
    expect(autoUpdateEnabled(other, file)).toBe(false);
    setAutoUpdate(true, null, file);
    expect(autoUpdateEnabled(work, file)).toBe(true);
  });
});
