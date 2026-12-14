import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runRemoteBotCommand } from "../../src/apps/ide/bot-remote.js";
import { BotManager, registerBotRoutes } from "../../src/apps/ide/bots.js";
import { checkoutState, cloudBranchWebUrl, dirtyMessage, githubRepoForBit, pendingFromRelease, pullCloudBranch, uncommittedPaths, type CloudPullResult } from "../../src/apps/ide/cloud-branch.js";

// Windows runners spawn git and shells several times slower; these ran past 15 s (tests) / 10 s (hooks) there.
if (process.platform === "win32") vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/*
 * Cloud failover hand-back on the Mac (docs/cloud-workspaces.md): a release that names the cloud's
 * edgecoder/cloud/* branch makes the desktop ask "Continued in the cloud: pull its branch?"; Pull
 * fetches and checks it out only on a clean checkout, never on its own.
 */

const made: string[] = [];
const dir = (p = "cloud-branch-") => {
  const d = mkdtempSync(join(tmpdir(), p));
  made.push(d);
  return d;
};
const managers: BotManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); // Windows: git may still hold a file (EPERM)
});

// Windows runners convert line endings (core.autocrlf), which made a checked-out file look modified.
// Off for every git call here, including the ones pullCloudBranch makes with process.env.
const NO_AUTOCRLF = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.autocrlf", GIT_CONFIG_VALUE_0: "false" };
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(NO_AUTOCRLF)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
const gitEnv = { ...process.env, ...NO_AUTOCRLF, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1", HOME: tmpdir() };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A bare "origin" with main and an edgecoder/cloud/fix branch, and a clean clone of main. */
function repoWithCloudBranch() {
  const origin = dir();
  git(origin, "init", "--bare", "-q", "-b", "main");
  const seed = dir();
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "one");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "-q", "origin", "main");
  git(seed, "checkout", "-q", "-b", "edgecoder/cloud/fix");
  writeFileSync(join(seed, "a.txt"), "fixed in the cloud\n");
  git(seed, "commit", "-q", "-am", "cloud fix");
  git(seed, "push", "-q", "origin", "edgecoder/cloud/fix");
  const parent = dir();
  git(parent, "clone", "-q", origin, "work");
  return { origin, seed, work: join(parent, "work") };
}

describe("the clean-checkout check", () => {
  it("reads every kind of uncommitted change from git status --porcelain", () => {
    expect(uncommittedPaths("")).toEqual([]);
    expect(uncommittedPaths(" M src/a.ts\nM  src/b.ts\n?? notes.md\nR  old.ts -> new.ts\n D gone.ts\n\"\" \n")).toEqual(["src/a.ts", "src/b.ts", "notes.md", "new.ts", "gone.ts"]);
    expect(uncommittedPaths('?? "with space.txt"\n!! ignored.log\n')).toEqual(["with space.txt"]);
  });

  it("says what's uncommitted in one line", () => {
    expect(dirtyMessage(["a.ts"])).toBe("Uncommitted changes in this folder (a.ts). Commit or stash them, then pull, or open the branch on GitHub.");
    expect(dirtyMessage(["a", "b", "c", "d", "e"])).toContain("(a, b, c and 2 more)");
  });

  it("a real checkout: clean, then dirty with a change and an untracked file; not a checkout at all", async () => {
    const { work } = repoWithCloudBranch();
    expect(await checkoutState(work)).toEqual({ git: true, dirty: [] });
    writeFileSync(join(work, "a.txt"), "local edit\n");
    writeFileSync(join(work, "new.txt"), "x\n");
    expect((await checkoutState(work)).dirty.sort()).toEqual(["a.txt", "new.txt"]);
    expect(await checkoutState(dir())).toEqual({ git: false, dirty: [] });
  });
});

describe("the release payload", () => {
  it("takes the newest edgecoder/cloud/* branch and nothing else", () => {
    expect(pendingFromRelease(undefined, 1, 5)).toBeNull();
    expect(pendingFromRelease([{ branch: "main" }, { branch: "bot/x" }], 1, 5)).toBeNull();
    expect(pendingFromRelease([{ branch: "edgecoder/cloud/a" }, { branch: "edgecoder/cloud/b", url: "https://github.com/acme/app/pull/9", number: 9 }], 3, 5)).toEqual({ branch: "edgecoder/cloud/b", url: "https://github.com/acme/app/pull/9", number: 9, epoch: 3, atMs: 5 });
    expect(pendingFromRelease([{ branch: "edgecoder/cloud/../main" }], 1, 5)).toBeNull();
  });

  it("Open on GitHub: the pull request, else the branch on the repository", () => {
    expect(cloudBranchWebUrl({ branch: "edgecoder/cloud/fix", url: "https://github.com/acme/app/pull/9" }, "acme/app")).toBe("https://github.com/acme/app/pull/9");
    expect(cloudBranchWebUrl({ branch: "edgecoder/cloud/fix" }, "acme/app")).toBe("https://github.com/acme/app/tree/edgecoder/cloud/fix");
    expect(cloudBranchWebUrl({ branch: "edgecoder/cloud/fix" }, null)).toBeNull();
    expect(githubRepoForBit("https://github.com/acme/app.git", "/nowhere")).toBe("acme/app");
    const folder = dir();
    mkdirSync(join(folder, ".git"));
    writeFileSync(join(folder, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:acme/site.git\n');
    expect(githubRepoForBit(undefined, folder)).toBe("acme/site");
  });
});

describe("Pull", () => {
  it("fetches the branch and checks it out in a clean checkout", async () => {
    const { work } = repoWithCloudBranch();
    const r = await pullCloudBranch(work, "edgecoder/cloud/fix");
    expect(r).toMatchObject({ ok: true, branch: "edgecoder/cloud/fix" });
    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("edgecoder/cloud/fix");
    expect(git(work, "show", "HEAD:a.txt")).toBe("fixed in the cloud");
  });

  it("fast-forwards a local branch of the same name", async () => {
    const { work, seed } = repoWithCloudBranch();
    expect((await pullCloudBranch(work, "edgecoder/cloud/fix")).ok).toBe(true);
    git(work, "checkout", "-q", "main");
    writeFileSync(join(seed, "b.txt"), "more\n");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "more");
    git(seed, "push", "-q", "origin", "edgecoder/cloud/fix");
    expect((await pullCloudBranch(work, "edgecoder/cloud/fix")).ok).toBe(true);
    expect(git(work, "log", "-1", "--format=%s")).toBe("more");
  });

  it("leaves a dirty checkout alone and says what's uncommitted", async () => {
    const { work } = repoWithCloudBranch();
    writeFileSync(join(work, "a.txt"), "my local edit\n");
    const r = await pullCloudBranch(work, "edgecoder/cloud/fix");
    expect(r).toMatchObject({ ok: false, reason: "dirty", dirty: ["a.txt"] });
    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(git(work, "status", "--porcelain")).toBe("M a.txt");
  });

  it("a branch that isn't there, and a folder that isn't a checkout", async () => {
    const { work } = repoWithCloudBranch();
    expect(await pullCloudBranch(work, "edgecoder/cloud/missing")).toMatchObject({ ok: false, reason: "fetch_failed" });
    expect(await pullCloudBranch(dir(), "edgecoder/cloud/fix")).toMatchObject({ ok: false, reason: "not_git" });
    expect(await pullCloudBranch(work, "main")).toMatchObject({ ok: false });
  });
});

describe("the bit", () => {
  function manager(pull?: (root: string, branch: string) => Promise<CloudPullResult>) {
    const m = new BotManager({ runner: async (ctx) => ctx.sendEvent({ type: "text", content: "ok" }), file: join(dir(), "bots.json"), approvals: new Map(), ...(pull ? { pullCloudBranch: pull } : {}) });
    managers.push(m);
    return m;
  }
  const release = (epoch: number, branches?: unknown[]) => ({ action: "cloud_handback" as const, args: { state: "release" as const, epoch, messages: [{ id: `c${epoch}`, role: "assistant" as const, content: "Opened a PR.", atMs: 1 }], ...(branches ? { branches } : {}) } });

  it("a release with a cloud branch asks; Not now forgets it; a resend of that failover doesn't ask again", () => {
    const m = manager();
    const bot = m.create({ name: "Harry", projectRoot: dir(), enabled: false });
    expect(runRemoteBotCommand(m, bot.id, release(2, [{ branch: "edgecoder/cloud/fix", url: "https://github.com/acme/app/pull/4", number: 4 }]) as never, "on")).toMatchObject({ status: "done" });
    expect(m.get(bot.id).cloudBranch).toMatchObject({ branch: "edgecoder/cloud/fix", number: 4, epoch: 2 });
    expect(m.dismissCloudBranch(bot.id).cloudBranch).toBeUndefined();
    runRemoteBotCommand(m, bot.id, release(2, [{ branch: "edgecoder/cloud/fix" }]) as never, "on");
    expect(m.get(bot.id).cloudBranch).toBeUndefined();
    // No branch, nothing to ask.
    runRemoteBotCommand(m, bot.id, release(3) as never, "on");
    expect(m.get(bot.id).cloudBranch).toBeUndefined();
  });

  it("Pull clears the ask and notes it; a dirty checkout keeps the ask; never pulls on its own", async () => {
    const calls: string[] = [];
    let answer: CloudPullResult = { ok: false, reason: "dirty", dirty: ["a.ts"], message: dirtyMessage(["a.ts"]) };
    const m = manager(async (_root, branch) => {
      calls.push(branch);
      return answer;
    });
    const bot = m.create({ name: "Harry", projectRoot: dir(), enabled: false });
    runRemoteBotCommand(m, bot.id, release(1, [{ branch: "edgecoder/cloud/fix" }]) as never, "on");
    expect(calls).toEqual([]);
    const app = Fastify();
    registerBotRoutes(app, m);
    const first = await app.inject({ method: "POST", url: `/v1/ide/bots/${bot.id}/cloud-branch/pull` });
    expect(first.json()).toMatchObject({ ok: false, reason: "dirty", dirty: ["a.ts"], bot: { cloudBranch: { branch: "edgecoder/cloud/fix" } } });
    answer = { ok: true, branch: "edgecoder/cloud/fix", message: "Pulled edgecoder/cloud/fix: this folder is on that branch now." };
    const second = await app.inject({ method: "POST", url: `/v1/ide/bots/${bot.id}/cloud-branch/pull` });
    expect(second.json()).toMatchObject({ ok: true });
    expect(second.json().bot.cloudBranch).toBeUndefined();
    expect(m.messages(bot.id).at(-1)?.content).toContain("Pulled edgecoder/cloud/fix");
    expect((await app.inject({ method: "POST", url: `/v1/ide/bots/${bot.id}/cloud-branch/pull` })).statusCode).toBe(404);
    expect(calls).toEqual(["edgecoder/cloud/fix", "edgecoder/cloud/fix"]);
    await app.close();
  });
});
