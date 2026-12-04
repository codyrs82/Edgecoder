import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkRepoConfigForRoot, dropPrivilegeArgv, gitCommit, gitDiff, gitInvocation, gitStatus, initEmptyRepo, SAFE_GIT_CONFIG } from "../../src/workspace/git.js";
import { PathRefused, resolveInside, writeFileInside, editFileInside } from "../../src/workspace/paths.js";

const WIN = process.platform === "win32";
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env });

let tmp: string;
let root: string;
let marker: string;

/**
 * What the sandboxed shell user can do inside the checkout: a nested repository whose own config
 * names a clean filter (a program), with one committed file the filter applies to.
 */
function plantNestedRepo(name = "sub"): string {
  const sub = join(root, name);
  mkdirSync(sub, { recursive: true });
  sh(sub, "init", "-q", "-b", "main");
  writeFileSync(join(sub, "a.txt"), "one\n");
  sh(sub, "add", "-A");
  sh(sub, "commit", "-q", "-m", "c");
  sh(sub, "config", "filter.x.clean", `sh -c 'echo ran >> "${marker}"; cat'`);
  writeFileSync(join(sub, ".gitattributes"), "* filter=x\n");
  // A changed tracked file: a status or diff inside the nested repository runs the clean filter on it.
  writeFileSync(join(sub, "a.txt"), "two, and longer than before\n");
  return sub;
}

describe.skipIf(WIN)("a nested repository in a cloud workspace", () => {
  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "ws-nested-"));
    root = join(tmp, "repo");
    marker = join(tmp, "filter-ran");
    mkdirSync(root);
    expect((await initEmptyRepo(root, { workBranch: "edgecoder/cloud/abc123" })).ok).toBe(true);
    writeFileSync(join(root, "README.md"), "hello\n");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("is never committed as a gitlink, and its filter never runs", async () => {
    plantNestedRepo();
    const r = await gitCommit(root, "turn");
    expect(r.committed).toBe(false);
    expect(r.refused).toMatch(/nested git repositor/i);
    // Nothing of it is left staged either.
    expect(sh(root, "ls-files", "-s")).not.toMatch(/^160000 /m);
    await gitStatus(root);
    await gitDiff(root, null);
    expect(existsSync(marker)).toBe(false);
  });

  it("status and diff do not run git inside a gitlink that is already in the index", async () => {
    plantNestedRepo();
    // As the shell user could arrange it (or an older executor recorded it): the gitlink is tracked.
    sh(root, "add", "-A");
    sh(root, "commit", "-q", "-m", "with gitlink");
    expect(sh(root, "ls-files", "-s")).toMatch(/^160000 /m);
    rmSync(marker, { force: true });
    const st = await gitStatus(root);
    const diff = await gitDiff(root, null);
    await gitCommit(root, "next turn");
    expect(existsSync(marker)).toBe(false);
    expect(st.files.map((f) => f.path)).not.toContain("sub");
    expect(diff).not.toContain("Subproject");
  });

  it("a repository's own gitlinks (uninitialised submodules from the clone) do not block commits", async () => {
    // A gitlink in HEAD with an empty folder, as a clone without --recurse-submodules leaves it.
    sh(root, "update-index", "--add", "--cacheinfo", "160000,1111111111111111111111111111111111111111,vendor/lib");
    sh(root, "commit", "-q", "-m", "submodule");
    mkdirSync(join(root, "vendor", "lib"), { recursive: true });
    writeFileSync(join(root, "README.md"), "changed\n");
    const r = await gitCommit(root, "edit");
    expect(r.committed).toBe(true);
    expect(sh(root, "ls-files", "-s", "vendor/lib")).toMatch(/^160000 1{40}/);
  });

  it("every git call carries the submodule and program-running config off", () => {
    const flat = SAFE_GIT_CONFIG.join(" ");
    for (const want of ["diff.ignoreSubmodules=all", "submodule.recurse=false", "core.hooksPath=/dev/null", "core.fsmonitor=false", "diff.external=", "core.pager=cat", "core.editor=false", "core.attributesFile=/dev/null"]) expect(flat).toContain(want);
    // No blanket trust of other users' repositories.
    expect(flat).not.toContain("safe.directory=*");
  });

  it("git runs as the shell user except for the step that carries the token", () => {
    const owner = { uid: 1001, gid: 1001 };
    const plain = gitInvocation("/workspace/repo", ["status"], { runAs: owner });
    expect(plain.file).toBe("/usr/bin/setpriv");
    expect(plain.args.slice(0, 6)).toEqual(dropPrivilegeArgv(owner).slice(1));
    expect(plain.args).toContain("--no-new-privs");
    expect(plain.args).not.toContain("safe.directory=/workspace/repo");
    // The credentialed network step stays root (the shell user must not see the token) and trusts this one folder only.
    const push = gitInvocation("/workspace/repo", ["push"], { runAs: owner, token: "tok" });
    expect(push.file).toBe("git");
    expect(push.args).toContain("safe.directory=/workspace/repo");
    expect(push.args).not.toContain("safe.directory=*");
  });
});

describe.skipIf(WIN)("the root push step", () => {
  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "ws-rootcfg-"));
    root = join(tmp, "repo");
    mkdirSync(root);
    expect((await initEmptyRepo(root, { workBranch: "edgecoder/cloud/abc123" })).ok).toBe(true);
    sh(root, "remote", "add", "origin", "https://github.com/acme/site.git");
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("accepts what init and remote add wrote", async () => {
    expect(await checkRepoConfigForRoot(root)).toBeNull();
  });

  it("refuses repository config that could redirect the token or run a program", async () => {
    for (const [k, v] of [["url.https://evil.example/.insteadOf", "https://github.com/"], ["http.https://github.com/.proxy", "http://evil.example"], ["credential.helper", "!sh -c id"], ["include.path", "/nonexistent/edgecoder-test"], ["remote.origin.pushurl", "https://evil.example/x.git"], ["core.sshCommand", "id"]]) {
      sh(root, "config", k, v);
      expect(await checkRepoConfigForRoot(root), k).toMatch(/sets/);
      sh(root, "config", "--file", join(root, ".git", "config"), "--unset-all", k);
    }
    sh(root, "remote", "set-url", "origin", "https://evil.example/acme/site.git");
    expect(await checkRepoConfigForRoot(root)).toMatch(/origin/);
  });

  it("refuses files that point git at other config or objects", async () => {
    writeFileSync(join(root, ".git", "commondir"), "/tmp\n");
    expect(await checkRepoConfigForRoot(root)).toMatch(/commondir/);
  });
});

describe.skipIf(WIN)("workspace paths", () => {
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "ws-paths-"));
    root = join(tmp, "repo");
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(join(root, "sub", ".git"), { recursive: true });
    mkdirSync(join(root, "src"));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("refuses .git at any depth, any case, also through a symlink", () => {
    for (const p of ["sub/.git/config", "sub/.git", "a/b/.git/hooks/pre-commit", "sub/.GIT/config", ".git/config"]) expect(() => resolveInside(root, p, { write: true }), p).toThrow(PathRefused);
    symlinkSync(join(root, "sub", ".git"), join(root, "link"));
    expect(() => resolveInside(root, "link/config", { write: true })).toThrow(PathRefused);
    expect(() => resolveInside(root, "link/config")).toThrow(PathRefused);
    // Names that merely contain it are fine.
    expect(resolveInside(root, "src/.gitignore", { write: true })).toContain(".gitignore");
    expect(resolveInside(root, ".gitignore", { write: true })).toContain(".gitignore");
  });

  it("writes never follow a symlink, in the last or any earlier part of the path", () => {
    const outside = join(tmp, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "target.txt"), "untouched\n");
    // The last part is a link (planted after the path was checked: the write itself must refuse it).
    symlinkSync(join(outside, "target.txt"), join(root, "src", "f.txt"));
    expect(() => writeFileInside(root, join(root, "src", "f.txt"), "pwned\n")).toThrow(PathRefused);
    // A folder on the way is a link.
    symlinkSync(outside, join(root, "dir"));
    expect(() => writeFileInside(root, join(root, "dir", "target.txt"), "pwned\n")).toThrow(PathRefused);
    expect(() => writeFileInside(root, join(root, "dir", "new", "x.txt"), "pwned\n")).toThrow(PathRefused);
    expect(() => editFileInside(root, join(root, "dir", "target.txt"), (t) => t.replace("untouched", "pwned"))).toThrow(PathRefused);
    expect(() => editFileInside(root, join(root, "src", "f.txt"), (t) => t.replace("untouched", "pwned"))).toThrow(PathRefused);
    expect(readFileSync(join(outside, "target.txt"), "utf8")).toBe("untouched\n");
    expect(existsSync(join(outside, "new"))).toBe(false);
  });

  it("writes and edits ordinary files, creating folders", () => {
    const created: string[] = [];
    const r = writeFileInside(root, join(root, "a", "b", "c.txt"), "hello\n", (fdOrPath) => created.push(String(typeof fdOrPath)));
    expect(r.created).toBe(true);
    expect(readFileSync(join(root, "a", "b", "c.txt"), "utf8")).toBe("hello\n");
    // Two new folders and the new file were handed to the owner callback (as open descriptors, never paths).
    expect(created).toEqual(["number", "number", "number"]);
    expect(writeFileInside(root, join(root, "a", "b", "c.txt"), "x\n").created).toBe(false);
    expect(readFileSync(join(root, "a", "b", "c.txt"), "utf8")).toBe("x\n");
    editFileInside(root, join(root, "a", "b", "c.txt"), (t) => t + "more\n");
    expect(readFileSync(join(root, "a", "b", "c.txt"), "utf8")).toBe("x\nmore\n");
    // Not a regular file.
    expect(() => writeFileInside(root, join(root, "a", "b"), "x")).toThrow();
  });
});
