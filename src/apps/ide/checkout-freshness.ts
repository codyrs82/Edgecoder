// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Is the project's checkout current? Before each new message in a Code chat or session the agent
 * fetches the branch's remote (at most once a minute per folder, 15 s timeout, offline-safe) and
 * counts how far HEAD is ahead of and behind its base: the branch's upstream, or origin's default
 * branch on that branch, detached or without an upstream (docs/checkout-freshness.md).
 *
 * Behind and safe to move (no uncommitted changes to tracked files, nothing of its own on top, an
 * upstream or the default branch, no other turn working in the folder) and "Keep the checkout
 * current" on (default): it fast-forwards before the model starts (`git merge --ff-only`, never a
 * reset, a stash or a discard) and the reply notes it. Behind and not safe: nothing is touched; the
 * model is told how far behind it is and why, and starts its reply by saying so. Either way the
 * model's context carries one Checkout line, so it never reasons over an old tree unknowingly.
 *
 *   GET  /v1/ide/checkout                      the open project's freshness (fetches when stale)
 *   POST /v1/ide/checkout/update               fast-forward now (refused when it isn't safe)
 *   GET  /v1/ide/checkout/settings             {autoUpdate}
 *   POST /v1/ide/checkout/settings {autoUpdate, projectRoot?}   on or off, for every project or one
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { gitExecEnv, hardenedGitArgs } from "./git-safe.js";
import { defaultPermissionsFile } from "./permissions.js";

/** How long a check (and its fetch) answers for a folder before the next message fetches again. */
export const FRESHNESS_MAX_AGE_MS = 60_000;
export const FETCH_TIMEOUT_MS = 15_000;

export interface Freshness {
  /** The current branch; null when HEAD is detached. */
  branch: string | null;
  /** What HEAD is compared with ("origin/main"); null without a remote branch to compare with. */
  base: string | null;
  /** The branch's upstream ("origin/feature"), when it has one. */
  upstream: string | null;
  /** origin's default branch ("main"), when known. */
  defaultBranch: string | null;
  ahead: number;
  behind: number;
  /** Uncommitted changes to tracked files (untracked files don't count). */
  dirty: boolean;
  /** The fetch ran and succeeded just now (false: the counts use the last fetched remote refs). */
  fetched: boolean;
  fetchError?: string;
  checkedAt: number;
}

export class CheckoutError extends Error {}

function git(root: string, args: string[], timeoutMs = 30_000): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      "git",
      hardenedGitArgs(args, root),
      // No password prompt (and a timeout): offline or unauthorised just fails.
      { cwd: root, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: gitExecEnv({ GIT_TERMINAL_PROMPT: "0" }) },
      (err, stdout, stderr) => (err ? reject(new CheckoutError((stderr || err.message).trim())) : resolvePromise(stdout)),
    );
  });
}

const tryGit = (root: string, args: string[], timeoutMs?: number) => git(root, args, timeoutMs).then((s) => s.trim(), () => null);

const cache = new Map<string, { at: number; fetchedAt: number; p: Promise<Freshness | null>; value?: Freshness | null }>();

/** How old a background check behind peekFreshness may get before another runs. */
export const PEEK_MAX_AGE_MS = 5 * 60_000;

/**
 * The folder's last known freshness, synchronously (for snapshots sent to the phone and web); starts
 * a check in the background when there is none or it is older than PEEK_MAX_AGE_MS.
 */
export function peekFreshness(root: string): Freshness | null {
  if (!inGitWorkTree(root)) return null;
  const c = cache.get(resolve(root));
  if (!c || Date.now() - c.fetchedAt > PEEK_MAX_AGE_MS) void checkFreshness(root, { maxAgeMs: PEEK_MAX_AGE_MS });
  return c?.value ?? null;
}

/**
 * Whether `root` is in a git work tree, without starting git: a `.git` folder or file in it or a
 * folder above. Folders that aren't never start a git process (none is left holding them open).
 */
export function inGitWorkTree(root: string): boolean {
  let dir = resolve(root);
  for (let i = 0; i < 64; i++) {
    if (existsSync(join(dir, ".git"))) return true;
    const up = dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
  return false;
}

// Git work started in the background (snapshot peeks): settleGitWork waits for it (shutdown, tests).
const inFlight = new Set<Promise<unknown>>();

/** Run `p` as tracked background git work. */
export function trackGitWork<T>(p: Promise<T>): Promise<T> {
  inFlight.add(p);
  const done = () => inFlight.delete(p);
  p.then(done, done);
  return p;
}

/** Wait until no background git work (fetches, checkpoint checks) is running. */
export async function settleGitWork(): Promise<void> {
  while (inFlight.size) await Promise.allSettled([...inFlight]);
}

/** Forget a folder's last check (after an update, a pull or a branch switch). */
export function forgetFreshness(root: string): void {
  cache.delete(resolve(root));
}

/** The last check of a folder, without running one (null: none yet). */
export async function lastFreshness(root: string): Promise<Freshness | null> {
  const c = cache.get(resolve(root));
  return c ? c.p.catch(() => null) : null;
}

/**
 * The folder's freshness (null outside git or before the first commit). A check younger than
 * `maxAgeMs` answers from the cache; `fetch: false` counts against the remote refs already here.
 */
export function checkFreshness(root: string, opts: { maxAgeMs?: number; fetch?: boolean; timeoutMs?: number } = {}): Promise<Freshness | null> {
  const key = resolve(root);
  const maxAge = opts.maxAgeMs ?? FRESHNESS_MAX_AGE_MS;
  const wantFetch = opts.fetch !== false;
  const now = Date.now();
  const c = cache.get(key);
  if (c && now - c.at < maxAge && (!wantFetch || now - c.fetchedAt < maxAge)) return c.p;
  if (!inGitWorkTree(key)) return Promise.resolve(null);
  const p = trackGitWork(compute(key, wantFetch, opts.timeoutMs ?? FETCH_TIMEOUT_MS).catch(() => null));
  const entry: { at: number; fetchedAt: number; p: Promise<Freshness | null>; value?: Freshness | null } = { at: now, fetchedAt: wantFetch ? now : (c?.fetchedAt ?? 0), p, ...(c && "value" in c ? { value: c.value } : {}) };
  cache.set(key, entry);
  void p.then((v) => {
    entry.value = v;
  });
  return p;
}

async function compute(root: string, wantFetch: boolean, timeoutMs: number): Promise<Freshness | null> {
  if ((await tryGit(root, ["rev-parse", "--is-inside-work-tree"])) !== "true") return null;
  if (!(await tryGit(root, ["rev-parse", "--verify", "-q", "HEAD"]))) return null;
  const head = await tryGit(root, ["symbolic-ref", "-q", "--short", "HEAD"]);
  const branch = head || null;
  const remotes = ((await tryGit(root, ["remote"])) ?? "").split("\n").map((r) => r.trim()).filter(Boolean);
  const branchRemote = branch ? await tryGit(root, ["config", "--get", `branch.${branch}.remote`]) : null;
  const remote = branchRemote && branchRemote !== "." ? branchRemote : remotes.includes("origin") ? "origin" : (remotes[0] ?? null);

  let fetched = false;
  let fetchError: string | undefined;
  if (wantFetch && remote && remotes.includes(remote)) {
    try {
      await git(root, ["fetch", "--quiet", "--no-tags", "--", remote], timeoutMs);
      fetched = true;
    } catch (err) {
      fetchError = (err as Error).message.split("\n")[0].slice(0, 200) || "fetch failed";
    }
  }

  const upstream = branch ? await tryGit(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]) : null;
  let defaultBranch: string | null = null;
  if (remote) {
    const sym = await tryGit(root, ["symbolic-ref", "-q", "--short", `refs/remotes/${remote}/HEAD`]);
    if (sym?.startsWith(`${remote}/`)) defaultBranch = sym.slice(remote.length + 1);
    else
      for (const b of ["main", "master"])
        if (await tryGit(root, ["rev-parse", "--verify", "-q", `refs/remotes/${remote}/${b}`])) {
          defaultBranch = b;
          break;
        }
  }
  const base = upstream || (remote && defaultBranch ? `${remote}/${defaultBranch}` : null);
  let ahead = 0;
  let behind = 0;
  if (base) {
    const counts = await tryGit(root, ["rev-list", "--left-right", "--count", `HEAD...${base}`]);
    const m = counts ? /^(\d+)\s+(\d+)$/.exec(counts) : null;
    if (m) {
      ahead = Number(m[1]);
      behind = Number(m[2]);
    }
  }
  const dirty = ((await tryGit(root, ["status", "--porcelain", "--untracked-files=no"])) ?? "").length > 0;
  return { branch, base, upstream: upstream || null, defaultBranch, ahead, behind, dirty, fetched, ...(fetchError ? { fetchError } : {}), checkedAt: Date.now() };
}

const plural = (n: number, one: string) => `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;

/** Why the checkout can't be fast-forwarded to its base now; null when it can (or is current). */
export function updateBlocker(f: Freshness, opts: { otherTurns?: boolean } = {}): string | null {
  if (!f.base || f.behind === 0) return null;
  if (!f.branch) return "HEAD is detached (no branch is checked out)";
  if (f.ahead > 0) return `${f.branch} has ${plural(f.ahead, "commit")} that ${f.ahead === 1 ? "isn't" : "aren't"} on ${f.base} (the branches have diverged)`;
  if (f.dirty) return "there are uncommitted changes";
  if (!f.upstream && f.branch !== f.defaultBranch) return `${f.branch} has no upstream branch`;
  if (opts.otherTurns) return "another chat is working in this folder right now";
  return null;
}

/**
 * Fast-forward the checkout to its base: only `git merge --ff-only`, after checking again that it's
 * safe. Throws CheckoutError with a plain reason otherwise; never discards anything.
 */
export async function fastForward(root: string, opts: { otherTurns?: boolean } = {}): Promise<{ base: string; commits: number }> {
  forgetFreshness(root);
  const f = await checkFreshness(root, { fetch: false, maxAgeMs: 0 });
  if (!f) throw new CheckoutError("This folder isn't a git repository with commits.");
  if (!f.base) throw new CheckoutError("There's no remote branch to update from.");
  if (f.behind === 0) return { base: f.base, commits: 0 };
  const why = updateBlocker(f, opts);
  if (why) throw new CheckoutError(`Not updated: ${why}. Nothing was changed.`);
  try {
    await git(root, ["merge", "--ff-only", "--quiet", f.base], 120_000);
  } catch (err) {
    throw new CheckoutError(`Not updated: ${(err as Error).message.split("\n")[0]}. Nothing was changed.`);
  } finally {
    forgetFreshness(root);
  }
  return { base: f.base, commits: f.behind };
}

// --- Turns running per folder (an update never moves files under another chat's turn) ------------

const activeTurns = new Map<string, number>();

/** A turn starts working in `root`; call the returned function when it ends. */
export function enterTurn(root: string): () => void {
  const key = resolve(root);
  activeTurns.set(key, (activeTurns.get(key) ?? 0) + 1);
  let left = false;
  return () => {
    if (left) return;
    left = true;
    const n = (activeTurns.get(key) ?? 1) - 1;
    if (n <= 0) activeTurns.delete(key);
    else activeTurns.set(key, n);
  };
}

/** Turns working in `root` now. */
export function turnsIn(root: string): number {
  return activeTurns.get(resolve(root)) ?? 0;
}

// --- Before a turn --------------------------------------------------------------------------------

export interface TurnCheckout {
  /** One "Checkout:" paragraph for the model's context; empty outside git. */
  note: string;
  /** A short line for the transcript when the checkout was updated ("Updated to origin/main (421 new commits)"). */
  updated?: { base: string; commits: number; line: string };
  /** Behind and left alone: how far, and why. */
  behind?: { base: string; commits: number; reason: string };
}

/**
 * Before a new message: check the checkout (cached for a minute), fast-forward it when it's behind,
 * safe and `autoUpdate` is on, and say what the model needs to know. Never throws.
 */
export async function prepareTurnCheckout(root: string, opts: { autoUpdate: boolean; otherTurns?: boolean | (() => boolean); maxAgeMs?: number }): Promise<TurnCheckout> {
  // Asked again right before moving anything (another turn may have started during the fetch).
  const others = () => (typeof opts.otherTurns === "function" ? opts.otherTurns() : !!opts.otherTurns);
  try {
    const f = await checkFreshness(root, { maxAgeMs: opts.maxAgeMs });
    if (!f) return { note: "" };
    if (!f.base) return { note: "" };
    const offline = f.fetchError ? ` (couldn't fetch just now: ${f.fetchError}; counts are from the last fetch)` : "";
    if (f.behind === 0) {
      // The same words every turn while nothing needs saying: the note is in the system prompt, so a
      // "fetched just now" or a count of local commits that moved with each commit changed the start
      // of the prompt every turn, and no host could reuse the cached conversation
      // (docs/prompt-cache-affinity.md). The model sees its own commits in the conversation.
      return { note: `Checkout: ${f.branch ?? "detached HEAD"} is up to date with ${f.base}${f.fetched ? "" : offline}.` };
    }
    const why = updateBlocker(f, { otherTurns: others() }) ?? (opts.autoUpdate ? null : "\"Keep the checkout current\" is off");
    if (!why) {
      try {
        const r = await fastForward(root, { otherTurns: others() });
        const line = `Updated to ${r.base} (${plural(r.commits, "new commit")})`;
        return { note: `Checkout: ${f.branch} was fast-forwarded to ${r.base} just before this message (${plural(r.commits, "new commit")}). The files are current; anything you remember from earlier in this chat about the code may be out of date, so read again.`, updated: { ...r, line } };
      } catch (err) {
        return notUpdated(f, (err as Error).message.replace(/^Not updated: /, "").replace(/\. Nothing was changed\.$/, ""), offline);
      }
    }
    return notUpdated(f, why, offline);
  } catch {
    return { note: "" };
  }
}

/** The turn's `checkout` event for the clients: updated, or behind and left alone; null otherwise. */
export function checkoutEvent(c: TurnCheckout): { type: "checkout"; message: string; updated?: boolean; behind?: number; base?: string } | null {
  if (c.updated) return { type: "checkout", message: c.updated.line, updated: true, base: c.updated.base };
  if (c.behind) return { type: "checkout", message: `${plural(c.behind.commits, "commit")} behind ${c.behind.base}: not updated, because ${c.behind.reason}`, behind: c.behind.commits, base: c.behind.base };
  return null;
}

/** Whether a turn's events wrote files or ran commands (then it gets a session checkpoint). */
export function turnMayHaveChanged(events: ReadonlyArray<{ type: string; tool?: unknown }>, changed: readonly string[]): boolean {
  return changed.length > 0 || events.some((e) => e.type === "tool_call" && (e.tool === "run_shell" || e.tool === "write_file" || e.tool === "edit_file"));
}

function notUpdated(f: Freshness, reason: string, offline: string): TurnCheckout {
  const n = plural(f.behind, "commit");
  const where = f.branch ? `branch ${f.branch}` : "detached HEAD";
  return {
    note:
      `Checkout: this checkout (${where}) is ${n} behind ${f.base}${offline} and was NOT updated, because ${reason}. ` +
      `The files you read here may be out of date. Start your reply by telling the user, in one sentence, that the checkout is ${n} behind ${f.base} and what you will do about it: ` +
      `pull with \`git pull --ff-only\` once that is safe, or work from ${f.base} on a new branch in a separate worktree (\`git worktree add ../<dir> ${f.base} -b <branch>\`), or ask them. ` +
      `Don't conclude work is missing or describe the code from this checkout without saying it is behind. Never use git stash.`,
    behind: { base: f.base!, commits: f.behind, reason },
  };
}

// --- Settings: "Keep the checkout current" (default on) -------------------------------------------

export function checkoutSettingsFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(defaultPermissionsFile(env)), "checkout.json");
}

interface CheckoutSettings {
  autoUpdate: boolean;
  /** Per-project overrides (absolute folder → on/off). */
  projects: Record<string, boolean>;
}

function readSettings(file: string): CheckoutSettings {
  try {
    if (!existsSync(file) || statSync(file).size > 1024 * 1024) return { autoUpdate: true, projects: {} };
    const raw = JSON.parse(readFileSync(file, "utf8")) as { autoUpdate?: unknown; projects?: unknown };
    const projects: Record<string, boolean> = {};
    if (raw.projects && typeof raw.projects === "object")
      for (const [k, v] of Object.entries(raw.projects as Record<string, unknown>)) if (typeof v === "boolean") projects[k] = v;
    return { autoUpdate: raw.autoUpdate !== false, projects };
  } catch {
    return { autoUpdate: true, projects: {} };
  }
}

/** Whether checkouts in `root` (or in general, without one) are fast-forwarded before each message. */
export function autoUpdateEnabled(root?: string | null, file: string = checkoutSettingsFile()): boolean {
  const s = readSettings(file);
  if (root) {
    const v = s.projects[resolve(root)];
    if (typeof v === "boolean") return v;
  }
  return s.autoUpdate;
}

/** Turn it on or off for every project (no root: also clears per-project overrides) or for one. */
export function setAutoUpdate(enabled: boolean, root?: string | null, file: string = checkoutSettingsFile()): void {
  const s = readSettings(file);
  if (root) s.projects[resolve(root)] = enabled;
  else {
    s.autoUpdate = enabled;
    s.projects = {};
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
}

// --- Routes ---------------------------------------------------------------------------------------

export function registerCheckoutRoutes(app: FastifyInstance, deps: { root: () => string | null; otherTurns: (root: string) => boolean }): void {
  const view = async (root: string, maxAgeMs?: number) => {
    const f = await checkFreshness(root, { maxAgeMs });
    if (!f) return { git: false as const };
    const blocker = updateBlocker(f, { otherTurns: deps.otherTurns(root) });
    return { git: true as const, ...f, blocker, autoUpdate: autoUpdateEnabled(root) };
  };
  app.get("/v1/ide/checkout", async (req, reply) => {
    const root = deps.root();
    if (!root) return reply.code(409).send({ error: "no_project", message: "Open a project folder first" });
    const q = z.object({ refresh: z.enum(["1", "true"]).optional() }).safeParse(req.query ?? {});
    return view(root, q.success && q.data.refresh ? 0 : undefined);
  });
  app.post("/v1/ide/checkout/update", async (_req, reply) => {
    const root = deps.root();
    if (!root) return reply.code(409).send({ error: "no_project", message: "Open a project folder first" });
    try {
      // Fetch first (cached for a minute), then move only if it's still safe.
      await checkFreshness(root);
      const r = await fastForward(root, { otherTurns: deps.otherTurns(root) });
      return { ...r, state: await view(root) };
    } catch (err) {
      if (err instanceof CheckoutError) return reply.code(409).send({ error: "not_updated", message: err.message });
      throw err;
    }
  });
  app.get("/v1/ide/checkout/settings", async () => {
    const root = deps.root();
    return { autoUpdate: autoUpdateEnabled(null), ...(root ? { project: autoUpdateEnabled(root) } : {}) };
  });
  app.post("/v1/ide/checkout/settings", async (req, reply) => {
    const b = z.object({ autoUpdate: z.boolean(), project: z.boolean().optional() }).strict().safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "invalid", message: "autoUpdate must be true or false" });
    const root = b.data.project ? deps.root() : null;
    if (b.data.project && !root) return reply.code(409).send({ error: "no_project", message: "Open a project folder first" });
    setAutoUpdate(b.data.autoUpdate, root);
    return { autoUpdate: autoUpdateEnabled(null), ...(deps.root() ? { project: autoUpdateEnabled(deps.root()) } : {}) };
  });
}
