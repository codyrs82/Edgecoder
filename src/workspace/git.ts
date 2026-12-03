// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * git in a cloud workspace (docs/cloud-workspaces.md, Phase 2): clone, status, diff, commit, and the
 * push helper, with hooks off and no config from the repository that could run a program.
 *
 * Who runs git: once the checkout belongs to the shell user (`runAs`), every call runs as that
 * user (setpriv, no new privileges, no capabilities), except the one that carries the GitHub token
 * (clone, fetch, ls-remote, push), which stays root so the shell user can't read the token. Before
 * that root call the repository's own config is checked against a short allowlist.
 *
 * Nested repositories: the shell user can make a folder with its own `.git` (and a config naming a
 * filter or fsmonitor program). git must never run inside one: every call ignores submodules, and a
 * commit refuses (and unstages) any new gitlink or nested git directory instead of recording it.
 *
 * The GitHub token comes with each clone or push request, is held only in this process's memory and
 * given to git through a credential helper that reads it from the git child's environment (a root
 * process: the shell user can't read it). It is never written to disk or to .git/config, and the
 * remote URL never contains it.
 *
 * The push helper pushes HEAD only to `refs/heads/edgecoder/cloud/*` and refuses when the commits
 * since the base branch change anything under `.github/`.
 */

import { spawn } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";

export const CLOUD_REF_PREFIX = "refs/heads/edgecoder/cloud/";
const BRANCH_RE = /^edgecoder\/cloud\/[a-z0-9][a-z0-9._-]{0,60}$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const REF_NAME_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._\/-]{1,255}$/;

export interface GitResult {
  code: number;
  out: string;
  err: string;
}

export interface GitOptions {
  /** HTTP(S) proxy for github.com (the egress proxy); unset in tests. */
  proxy?: string;
  /** Run git as this binary (tests). */
  bin?: string;
  /** Allow file:// remotes (tests only). */
  allowFile?: boolean;
  timeoutMs?: number;
  /** Run git as this user (the shell user, who owns the checkout) except for calls with a token. */
  runAs?: { uid: number; gid: number };
  /** setpriv's path (tests). */
  setpriv?: string;
}

/** Config that keeps a repository's own settings from running anything, on every git call. */
export const SAFE_GIT_CONFIG = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "core.sshCommand=false",
  "-c", "protocol.allow=never",
  "-c", "protocol.https.allow=always",
  "-c", "submodule.recurse=false",
  "-c", "diff.ignoreSubmodules=all",
  "-c", "status.submoduleSummary=false",
  "-c", "fetch.recurseSubmodules=false",
  "-c", "push.recurseSubmodules=no",
  "-c", "diff.external=",
  "-c", "core.pager=cat",
  "-c", "core.editor=false",
  "-c", "core.attributesFile=/dev/null",
  "-c", "core.askPass=",
  "-c", "gc.auto=0",
  "-c", "maintenance.auto=false",
  "-c", "push.followTags=false",
  "-c", "commit.gpgSign=false",
  "-c", "user.name=EdgeCoder Cloud",
  "-c", "user.email=edgecoder-cloud@users.noreply.github.com",
];

/** A credential helper that answers with the token from the git child's environment (no file). */
const CREDENTIAL_HELPER = `!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$EDGECODER_GIT_TOKEN"; }; f`;

/** setpriv's arguments that drop to `owner` (the shell user) with no way back. */
export function dropPrivilegeArgv(owner: { uid: number; gid: number }, setpriv = "/usr/bin/setpriv"): string[] {
  return [setpriv, `--reuid=${owner.uid}`, `--regid=${owner.gid}`, "--clear-groups", "--no-new-privs", "--inh-caps=-all", "--bounding-set=-all"];
}

/**
 * The program and arguments for one git call. With a token (the credentialed network step) git
 * runs as root and trusts this one folder only (safe.directory: it belongs to the shell user);
 * otherwise, when `runAs` is set, git runs as the shell user and needs no trust at all.
 */
export function gitInvocation(cwd: string, args: string[], opts: GitOptions & { token?: string } = {}): { file: string; args: string[] } {
  const cred = opts.token ? ["-c", "credential.helper=", "-c", `credential.helper=${CREDENTIAL_HELPER}`] : ["-c", "credential.helper="];
  const proxy = opts.proxy ? ["-c", `http.proxy=${opts.proxy}`] : [];
  const file = opts.allowFile ? ["-c", "protocol.file.allow=always"] : [];
  const asUser = opts.runAs && !opts.token ? opts.runAs : null;
  let trust: string[] = [];
  if (!asUser && opts.runAs) {
    let real = cwd;
    try {
      real = realpathSync(cwd);
    } catch {
      /* not there (yet) */
    }
    trust = ["-c", `safe.directory=${real}`];
  }
  const gitArgs = [...SAFE_GIT_CONFIG, ...trust, ...cred, ...proxy, ...file, ...args];
  const git = opts.bin ?? "git";
  if (!asUser) return { file: git, args: gitArgs };
  const [setpriv, ...drop] = dropPrivilegeArgv(asUser, opts.setpriv);
  return { file: setpriv, args: [...drop, git, ...gitArgs] };
}

export function runGit(cwd: string, args: string[], opts: GitOptions & { token?: string } = {}): Promise<GitResult> {
  const inv = gitInvocation(cwd, args, opts);
  return new Promise((resolve) => {
    const child = spawn(inv.file, inv.args, {
      cwd,
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: "/nonexistent",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "",
        SSH_ASKPASS: "",
        GIT_NO_REPLACE_OBJECTS: "1",
        LC_ALL: "C",
        ...(opts.token ? { EDGECODER_GIT_TOKEN: opts.token } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? 60_000);
    child.stdout.on("data", (d: Buffer) => {
      if (out.length < 2_000_000) out += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-4_000)));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out, err: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      // A token never appears in what git says, but make sure.
      const scrub = (s: string) => (opts.token ? s.split(opts.token).join("***") : s);
      resolve({ code: code ?? -1, out: scrub(out), err: scrub(err) });
    });
  });
}

/** Repository config keys a root git call may meet (what clone, init and `remote add` write). */
const ROOT_CONFIG_ALLOWED = [
  /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)$/,
  /^remote\.origin\.(url|fetch|promisor|partialclonefilter|tagopt)$/,
  /^branch\.[^=\n]+\.(remote|merge)$/,
  /^extensions\.partialclone$/,
];

/**
 * Before a root git call with the token in a checkout the shell user owns: the repository's own
 * config holds only what clone/init wrote (no url rewrites, proxies, credential helpers, includes
 * or programs), and no file in .git points git at other config or objects.
 */
export async function checkRepoConfigForRoot(dir: string, opts: GitOptions & { remoteBase?: string } = {}): Promise<string | null> {
  const gitDir = join(dir, ".git");
  try {
    if (!lstatSync(gitDir).isDirectory()) return ".git is not a folder";
    if (!lstatSync(join(gitDir, "config")).isFile()) return ".git/config is not a file";
  } catch {
    return "no .git/config";
  }
  for (const f of ["commondir", "config.worktree", "objects/info/alternates", "info/grafts"]) if (existsSync(join(gitDir, f))) return `.git/${f} isn't allowed`;
  // --file reads that one file as data (no repository discovery: cwd is /).
  const r = await runGit("/", ["config", "--file", join(gitDir, "config"), "--no-includes", "--list", "-z"], { bin: opts.bin, timeoutMs: 10_000 });
  if (r.code !== 0) return "unreadable .git/config";
  const base = `${(opts.remoteBase ?? "https://github.com").replace(/\/$/, "")}/`;
  for (const entry of r.out.split("\0").filter(Boolean)) {
    const nl = entry.indexOf("\n");
    const key = (nl < 0 ? entry : entry.slice(0, nl)).toLowerCase();
    const value = nl < 0 ? "" : entry.slice(nl + 1);
    if (!ROOT_CONFIG_ALLOWED.some((re) => re.test(key))) return `.git/config sets ${key.slice(0, 80)}`;
    if (key === "core.bare" && value !== "false") return ".git/config sets core.bare";
    if (key === "remote.origin.url" && !(value.startsWith(base) && validRepo(value.slice(base.length).replace(/\.git$/, "")))) return "origin isn't a GitHub repository";
    if (key === "extensions.partialclone" && value !== "origin") return ".git/config sets extensions.partialclone";
  }
  return null;
}

export function validRepo(repo: unknown): repo is string {
  return typeof repo === "string" && REPO_RE.test(repo);
}

export function validCloudBranch(branch: unknown): branch is string {
  return typeof branch === "string" && BRANCH_RE.test(branch) && !branch.includes("..");
}

export function validRefName(name: unknown): name is string {
  return typeof name === "string" && REF_NAME_RE.test(name) && !name.endsWith(".lock") && !name.endsWith("/");
}

const lastLine = (s: string) => s.trim().split("\n").pop()?.slice(0, 300) ?? "";

/**
 * Clone `repo` at `branch` (or the default branch) into `dir` and make the cloud's work branch
 * there. The base commit is remembered as refs/edgecoder/base for the .github/ check.
 */
export async function cloneRepo(dir: string, input: { repo: string; branch: string | null; workBranch: string; token: string }, opts: GitOptions & { remoteBase?: string } = {}): Promise<{ ok: true; head: string } | { ok: false; message: string }> {
  if (!validRepo(input.repo)) return { ok: false, message: "not a GitHub repository" };
  if (!validCloudBranch(input.workBranch)) return { ok: false, message: "not a cloud branch" };
  if (input.branch !== null && !validRefName(input.branch)) return { ok: false, message: "not a branch name" };
  const url = `${(opts.remoteBase ?? "https://github.com").replace(/\/$/, "")}/${input.repo}.git`;
  const parent = dir.replace(/\/[^/]+\/?$/, "") || "/";
  const name = dir.slice(parent.length).replace(/^\//, "");
  const branchArgs = input.branch ? ["--branch", input.branch] : [];
  const c = await runGit(parent, ["clone", "--single-branch", "--no-tags", "--filter=blob:none", ...branchArgs, "--", url, name], { ...opts, token: input.token, timeoutMs: 300_000 });
  if (c.code !== 0) return { ok: false, message: `clone failed: ${lastLine(c.err)}` };
  const steps = [
    ["update-ref", "refs/edgecoder/base", "HEAD"],
    ["checkout", "-B", input.workBranch],
  ];
  // The cloud's branch may already exist from an earlier failover: continue on it.
  const remote = await runGit(dir, ["ls-remote", "--heads", "origin", `${CLOUD_REF_PREFIX}${input.workBranch.slice("edgecoder/cloud/".length)}`], { ...opts, token: input.token });
  for (const args of steps) {
    const r = await runGit(dir, args, opts);
    if (r.code !== 0) return { ok: false, message: `git ${args[0]} failed: ${lastLine(r.err)}` };
  }
  if (remote.code === 0 && remote.out.trim()) {
    const f = await runGit(dir, ["fetch", "--no-tags", "origin", `+refs/heads/${input.workBranch}:refs/remotes/origin/${input.workBranch}`], { ...opts, token: input.token });
    if (f.code === 0) await runGit(dir, ["reset", "--hard", `refs/remotes/origin/${input.workBranch}`], opts);
  }
  const head = await runGit(dir, ["rev-parse", "HEAD"], opts);
  return { ok: true, head: head.out.trim() };
}

/**
 * A session with no repository yet: an empty git repository in `dir` on the cloud's work branch,
 * with one empty commit as the base (refs/edgecoder/base, for the .github/ check). No remote, so
 * nothing can be pushed until a repository is attached (setOrigin).
 */
export async function initEmptyRepo(dir: string, input: { workBranch: string }, opts: GitOptions = {}): Promise<{ ok: true; head: string } | { ok: false; message: string }> {
  if (!validCloudBranch(input.workBranch)) return { ok: false, message: "not a cloud branch" };
  const steps = [
    ["init", "-q", "-b", input.workBranch, "--", dir],
    ["-C", dir, "commit", "--allow-empty", "--no-verify", "-q", "-m", "Start of the session"],
    ["-C", dir, "update-ref", "refs/edgecoder/base", "HEAD"],
  ];
  for (const args of steps) {
    const r = await runGit("/", args, opts);
    if (r.code !== 0) return { ok: false, message: `git ${args[0] === "-C" ? args[2] : args[0]} failed: ${lastLine(r.err)}` };
  }
  const head = await runGit(dir, ["rev-parse", "HEAD"], opts);
  return { ok: true, head: head.out.trim() };
}

/** The repository's GitHub origin as owner/repo, or null when it has none. */
export async function originRepo(dir: string, opts: GitOptions & { remoteBase?: string } = {}): Promise<string | null> {
  const r = await runGit(dir, ["remote", "get-url", "origin"], opts);
  if (r.code !== 0) return null;
  const base = `${(opts.remoteBase ?? "https://github.com").replace(/\/$/, "")}/`;
  const url = r.out.trim();
  if (!url.startsWith(base)) return null;
  const repo = url.slice(base.length).replace(/\.git$/, "");
  return validRepo(repo) ? repo : null;
}

/** Attach a GitHub repository to a session that started with none (its origin; never replaced). */
export async function setOrigin(dir: string, repo: string, opts: GitOptions & { remoteBase?: string } = {}): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!validRepo(repo)) return { ok: false, message: "not a GitHub repository" };
  const current = await runGit(dir, ["remote", "get-url", "origin"], opts);
  if (current.code === 0) return (await originRepo(dir, opts)) === repo ? { ok: true } : { ok: false, message: "this session already has a repository" };
  const url = `${(opts.remoteBase ?? "https://github.com").replace(/\/$/, "")}/${repo}.git`;
  const r = await runGit(dir, ["remote", "add", "origin", url], opts);
  return r.code === 0 ? { ok: true } : { ok: false, message: `git remote failed: ${lastLine(r.err)}` };
}

export interface StatusFile {
  path: string;
  status: string;
}

export async function gitStatus(dir: string, opts: GitOptions = {}): Promise<{ branch: string | null; files: StatusFile[]; commits: number }> {
  const [b, s, n] = await Promise.all([
    runGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"], opts),
    runGit(dir, ["status", "--porcelain=v1", "-uall", "--no-renames", "--ignore-submodules=all"], opts),
    runGit(dir, ["rev-list", "--count", "refs/edgecoder/base..HEAD"], opts),
  ]);
  const files = s.out
    .split("\n")
    .filter((l) => l.length > 3)
    .map((l) => ({ status: l.slice(0, 2).trim(), path: l.slice(3).replace(/^"|"$/g, "") }))
    .slice(0, 1_000);
  return { branch: b.code === 0 ? b.out.trim() : null, files, commits: Number(n.out.trim()) || 0 };
}

export async function gitDiff(dir: string, path: string | null, opts: GitOptions = {}): Promise<string> {
  const r = await runGit(dir, ["diff", "HEAD", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--", ...(path ? [path] : [])], opts);
  return r.out.length > 200_000 ? `${r.out.slice(0, 200_000)}\n… (diff cut at 200000 characters)` : r.out;
}

/** Paths under .github/ among `files`. */
export function githubPaths(files: string[]): string[] {
  return files.filter((f) => f.replace(/^"|"$/g, "").split("/")[0].toLowerCase() === ".github");
}

/** gitlinks (mode 160000) by path, from `git ls-files -s -z` or `git ls-tree -r -z` output. */
function gitlinks(out: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const e of out.split("\0")) {
    const tab = e.indexOf("\t");
    if (tab < 0 || !e.startsWith("160000 ")) continue;
    const meta = e.slice(0, tab).split(" ");
    m.set(e.slice(tab + 1), meta.find((x) => /^[0-9a-f]{40,64}$/.test(x)) ?? "");
  }
  return m;
}

const NESTED_REFUSED = (paths: string[]) => `nested git repositories aren't committed in the cloud (${paths.slice(0, 3).join(", ")}); remove their .git folder or copy the files in`;

/**
 * Stage everything and commit; refuses when a change touches .github/ or when the checkout holds a
 * nested git repository (a new gitlink, or a .git inside a submodule folder). Existing gitlinks
 * from the clone (uninitialised submodules) are left as they are.
 */
export async function gitCommit(dir: string, message: string, opts: GitOptions = {}): Promise<{ committed: boolean; sha?: string; refused?: string }> {
  const st = await gitStatus(dir, opts);
  if (!st.files.length) return { committed: false };
  const gh = githubPaths(st.files.map((f) => f.path));
  if (gh.length) return { committed: false, refused: `changes to .github/ aren't allowed in the cloud (${gh.slice(0, 3).join(", ")})` };
  // Before `git add` touches them: an untracked nested repository shows as one entry ending in "/",
  // and a tracked gitlink's folder must not have become a repository.
  const [others, staged0] = await Promise.all([runGit(dir, ["ls-files", "--others", "--exclude-standard", "-z"], opts), runGit(dir, ["ls-files", "-s", "-z"], opts)]);
  const nested = others.out.split("\0").filter((p) => p.endsWith("/"));
  for (const p of gitlinks(staged0.out).keys()) if (existsSync(join(dir, p, ".git"))) nested.push(p);
  if (nested.length) return { committed: false, refused: NESTED_REFUSED(nested) };
  const add = await runGit(dir, ["add", "-A", "--", "."], opts);
  if (add.code !== 0) return { committed: false, refused: `git add failed: ${lastLine(add.err)}` };
  // After: the index holds exactly HEAD's gitlinks; anything else is unstaged and refused.
  const [staged, head] = await Promise.all([runGit(dir, ["ls-files", "-s", "-z"], opts), runGit(dir, ["ls-tree", "-r", "-z", "HEAD"], opts)]);
  if (staged.code !== 0 || head.code !== 0) return { committed: false, refused: "git ls-files failed" };
  const want = gitlinks(head.out);
  const got = gitlinks(staged.out);
  const bad = [...got].filter(([p, sha]) => want.get(p) !== sha).map(([p]) => p);
  if (bad.length) {
    await runGit(dir, ["reset", "-q", "HEAD", "--", ...bad.slice(0, 1_000)], opts);
    return { committed: false, refused: NESTED_REFUSED(bad) };
  }
  const msg = message.replace(/\0/g, "").slice(0, 2_000).trim() || "Changes from EdgeCoder in the cloud";
  const c = await runGit(dir, ["commit", "--no-verify", "-q", "-m", msg], opts);
  if (c.code !== 0) return { committed: false, refused: `git commit failed: ${lastLine(c.err)}` };
  const headSha = await runGit(dir, ["rev-parse", "HEAD"], opts);
  return { committed: true, sha: headSha.out.trim() };
}

/**
 * The push helper: HEAD to `refs/heads/<branch>` on origin, only for an edgecoder/cloud/* branch,
 * only when the commits since the base don't touch .github/. Never forces.
 */
export async function pushCloudBranch(dir: string, input: { branch: string; token: string }, opts: GitOptions & { remoteBase?: string } = {}): Promise<{ ok: true; commits: number } | { ok: false; message: string }> {
  if (!validCloudBranch(input.branch)) return { ok: false, message: "pushes go only to edgecoder/cloud/* branches" };
  const ref = `refs/heads/${input.branch}`;
  if (!ref.startsWith(CLOUD_REF_PREFIX)) return { ok: false, message: "pushes go only to edgecoder/cloud/* branches" };
  const origin = await runGit(dir, ["remote", "get-url", "origin"], opts);
  if (origin.code !== 0) return { ok: false, message: "choose a repo to push" };
  const changed = await runGit(dir, ["diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "refs/edgecoder/base", "HEAD"], opts);
  if (changed.code !== 0) return { ok: false, message: `git diff failed: ${lastLine(changed.err)}` };
  const gh = githubPaths(changed.out.split("\n").filter(Boolean));
  if (gh.length) return { ok: false, message: `changes to .github/ aren't allowed in the cloud (${gh.slice(0, 3).join(", ")})` };
  const count = await runGit(dir, ["rev-list", "--count", "refs/edgecoder/base..HEAD"], opts);
  // The push runs as root with the token: the repository's config must not redirect or wrap it.
  const bad = await checkRepoConfigForRoot(dir, opts);
  if (bad) return { ok: false, message: `push refused: ${bad}` };
  const p = await runGit(dir, ["push", "--no-verify", "--porcelain", "origin", `HEAD:${ref}`], { ...opts, token: input.token, timeoutMs: 120_000 });
  if (p.code !== 0) return { ok: false, message: `push failed: ${lastLine(p.err)}` };
  return { ok: true, commits: Number(count.out.trim()) || 0 };
}
