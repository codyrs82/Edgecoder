// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Hand-back after cloud failover (docs/cloud-workspaces.md): when a bit continued in the cloud and
 * the cloud pushed an `edgecoder/cloud/*` branch, the desktop asks "Continued in the cloud: pull its
 * branch?". Pull fetches that branch and checks it out in the bit's folder, only when the checkout
 * is clean; otherwise it says what's uncommitted (and the desktop offers "Open on GitHub"). Nothing
 * here runs on its own: only the owner's Pull at this computer.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CLOUD_BRANCH_PREFIX, cloudBranchSchema } from "../../common/bot-relay.js";
import { gitExecEnv, hardenedGitArgs } from "./git-safe.js";
import { ghCredentialConfig } from "./git-setup.js";

/** What the cloud left for this bit: shown until Pull or Not now. */
export interface PendingCloudBranch {
  branch: string;
  /** The pull request the cloud opened on it, if any. */
  url?: string;
  number?: number;
  title?: string;
  /** The failover it came from, and when the Mac took it back. */
  epoch: number;
  atMs: number;
}

export type CloudPullResult =
  | { ok: true; branch: string; message: string }
  | { ok: false; reason: "not_git" | "dirty" | "fetch_failed" | "checkout_failed"; message: string; dirty?: string[] };

/** The paths with uncommitted changes in `git status --porcelain=v1` output (untracked files count: they could be overwritten). */
export function uncommittedPaths(porcelain: string): string[] {
  const out: string[] = [];
  for (const line of porcelain.split("\n")) {
    if (line.length < 4 || line.startsWith("!!")) continue;
    // "XY path" or "XY old -> new" (renames): the path that's there now.
    const rest = line.slice(3);
    const arrow = rest.indexOf(" -> ");
    let path = arrow >= 0 ? rest.slice(arrow + 4) : rest;
    if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
    if (path) out.push(path);
  }
  return out;
}

/** The one line that says why Pull didn't run on a dirty checkout. */
export function dirtyMessage(paths: string[]): string {
  const shown = paths.slice(0, 3).join(", ");
  const more = paths.length > 3 ? ` and ${paths.length - 3} more` : "";
  return `Uncommitted changes in this folder (${shown}${more}). Commit or stash them, then pull, or open the branch on GitHub.`;
}

/** owner/repo of a bit's repository ("owner/repo" or a github.com URL), else of its folder's GitHub origin; null otherwise. */
export function githubRepoForBit(repository: string | undefined, folder: string): string | null {
  const parse = (v: string) => {
    const s = v.trim();
    if (/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(s)) return s.replace(/\.git$/i, "");
    const m = /github\.com[:/]([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/i.exec(s);
    return m ? `${m[1]}/${m[2]}` : null;
  };
  if (repository) return parse(repository);
  try {
    const text = readFileSync(join(folder, ".git", "config"), "utf8");
    const section = /\[remote "origin"\]([\s\S]*?)(?:\n\s*\[|$)/.exec(text)?.[1] ?? "";
    const url = /^\s*url\s*=\s*(\S+)\s*$/m.exec(section)?.[1] ?? "";
    return url ? parse(url) : null;
  } catch {
    return null;
  }
}

/** Where the branch is on GitHub: its pull request, or the branch on the bit's repository. */
export function cloudBranchWebUrl(pending: Pick<PendingCloudBranch, "branch" | "url">, repo: string | null): string | null {
  if (pending.url && /^https:\/\/github\.com\//.test(pending.url)) return pending.url;
  if (!repo) return null;
  return `https://github.com/${repo}/tree/${pending.branch.split("/").map(encodeURIComponent).join("/")}`;
}

/** The newest valid edgecoder/cloud/* branch of a release, as what the desktop shows; null if none. */
export function pendingFromRelease(branches: unknown, epoch: number, atMs: number): PendingCloudBranch | null {
  if (!Array.isArray(branches)) return null;
  for (let i = branches.length - 1; i >= 0; i--) {
    const p = cloudBranchSchema.safeParse(branches[i]);
    if (p.success && p.data.branch.startsWith(CLOUD_BRANCH_PREFIX)) return { ...p.data, epoch, atMs };
  }
  return null;
}

function git(cwd: string, args: string[], extraConfig: string[] = [], timeoutMs = 30_000): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn("git", hardenedGitArgs([...extraConfig, ...args], cwd), {
      cwd,
      env: gitExecEnv({ GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", GIT_ASKPASS: "", SSH_ASKPASS: "" }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-4_000)));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out, err: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, out, err });
    });
  });
}

/** Whether `root` is a git checkout, and what's uncommitted in it. */
export async function checkoutState(root: string): Promise<{ git: boolean; dirty: string[] }> {
  if (!existsSync(join(root, ".git"))) return { git: false, dirty: [] };
  const r = await git(root, ["status", "--porcelain=v1", "-uall", "--no-renames"], [], 15_000);
  if (r.code !== 0) return { git: false, dirty: [] };
  return { git: true, dirty: uncommittedPaths(r.out) };
}

const lastLine = (s: string) => s.trim().split("\n").pop()?.slice(0, 300) ?? "";

/**
 * Fetch `branch` from origin and check it out in `root`: an existing local branch of that name is
 * fast-forwarded to it; otherwise a new tracking branch is made. Refuses on a dirty checkout.
 */
export async function pullCloudBranch(root: string, branch: string): Promise<CloudPullResult> {
  if (!cloudBranchSchema.shape.branch.safeParse(branch).success) return { ok: false, reason: "fetch_failed", message: "That isn't a cloud branch." };
  const state = await checkoutState(root);
  if (!state.git) return { ok: false, reason: "not_git", message: "This bit's folder isn't a git checkout." };
  if (state.dirty.length) return { ok: false, reason: "dirty", dirty: state.dirty.slice(0, 50), message: dirtyMessage(state.dirty) };
  const origin = (await git(root, ["remote", "get-url", "origin"], [], 10_000)).out.trim();
  const cred = /^https:\/\/github\.com\//i.test(origin) ? ghCredentialConfig() : [];
  const remoteRef = `refs/remotes/origin/${branch}`;
  const fetched = await git(root, ["fetch", "--no-tags", "origin", `+refs/heads/${branch}:${remoteRef}`], cred, 60_000);
  if (fetched.code !== 0) return { ok: false, reason: "fetch_failed", message: `Couldn't fetch ${branch}: ${lastLine(fetched.err) || "git fetch failed"}` };
  const local = await git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], [], 10_000);
  const steps: string[][] = local.code === 0 ? [["checkout", branch, "--"], ["merge", "--ff-only", remoteRef]] : [["checkout", "--track", "-b", branch, `origin/${branch}`]];
  for (const args of steps) {
    const r = await git(root, args);
    if (r.code !== 0) return { ok: false, reason: "checkout_failed", message: `Couldn't check out ${branch}: ${lastLine(r.err) || `git ${args[0]} failed`}` };
  }
  return { ok: true, branch, message: `Pulled ${branch}: this folder is on that branch now.` };
}

// ---- What a Code session's folder has that GitHub doesn't (cloud workspaces, Phase 2) ----

export interface FolderGitInfo {
  /** owner/repo of the folder's GitHub origin, or null. */
  remote: string | null;
  /** Commits on HEAD that aren't on any remote (they can't follow a session to the cloud). */
  ahead: number | null;
  /** Uncommitted changes, untracked files included. */
  dirty: boolean | null;
}

export async function folderGitInfo(root: string): Promise<FolderGitInfo | null> {
  if (!existsSync(join(root, ".git"))) return null;
  const [ahead, status] = await Promise.all([
    git(root, ["rev-list", "--count", "HEAD", "--not", "--remotes"], [], 10_000),
    git(root, ["status", "--porcelain=v1", "-unormal"], [], 10_000),
  ]);
  return {
    remote: githubRepoForBit(undefined, root),
    ahead: ahead.code === 0 && /^\d+$/.test(ahead.out.trim()) ? Number(ahead.out.trim()) : null,
    dirty: status.code === 0 ? status.out.trim().length > 0 : null,
  };
}

/**
 * A cached, never-blocking `folderGitInfo` for the phone's snapshot (read every few seconds): the
 * last answer at once, refreshed in the background at most once a minute per folder.
 */
export function cachedFolderGitInfo(ttlMs = 60_000, read: (root: string) => Promise<FolderGitInfo | null> = folderGitInfo): (root: string) => FolderGitInfo | null {
  const cache = new Map<string, { atMs: number; value: FolderGitInfo | null; busy: boolean }>();
  return (root) => {
    const hit = cache.get(root);
    const now = Date.now();
    if (!hit || (!hit.busy && now - hit.atMs > ttlMs)) {
      const entry = hit ?? { atMs: 0, value: null, busy: false };
      entry.busy = true;
      cache.set(root, entry);
      void read(root)
        .then((v) => Object.assign(entry, { value: v, atMs: Date.now() }))
        .catch(() => Object.assign(entry, { atMs: Date.now() }))
        .finally(() => (entry.busy = false));
      if (cache.size > 500) cache.delete(cache.keys().next().value!);
    }
    return cache.get(root)?.value ?? null;
  };
}
