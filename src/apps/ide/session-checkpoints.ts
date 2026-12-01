// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Session checkpoints in git: after each turn that changed files, the whole working tree (tracked
 * and untracked, .gitignore respected) is recorded as a commit on a hidden ref,
 * refs/edgecoder/sessions/<session>/<turn> (and …/latest), built from a temporary copy of the index.
 * The user's index, working tree, branch and stash list are never touched, and nothing is pushed.
 * Outside the repository a small bundle of the latest checkpoint (only what the remotes don't
 * have) is kept in ~/.edgecoder/session-checkpoints, so the work survives the folder being deleted
 * and cloned again (docs/checkout-freshness.md).
 *
 * When the working tree no longer has a session's changes (reset, re-cloned, discarded), the
 * session offers "Restore session changes": the latest checkpoint's diff for just those files is
 * applied to the working tree with `git apply`, all or nothing; if it doesn't apply cleanly nothing
 * changes and the ref is named so it can be picked up by hand.
 */

import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { inGitWorkTree, trackGitWork } from "./checkout-freshness.js";
import { gitExecEnv, hardenedGitArgs } from "./git-safe.js";

export const SESSION_REF_PREFIX = "refs/edgecoder/sessions/";
/** Turn refs kept per session (latest always). */
export const MAX_TURN_REFS = 50;
/** A bundle past this is not kept (the ref in the repository still is). */
export const MAX_BUNDLE_BYTES = 50 * 1024 * 1024;
/** Files a checkpoint's restore check looks at, at most. */
const MAX_PATHS = 2000;

const IDENT = { GIT_AUTHOR_NAME: "EdgeCoder", GIT_AUTHOR_EMAIL: "checkpoints@edgecoder.local", GIT_COMMITTER_NAME: "EdgeCoder", GIT_COMMITTER_EMAIL: "checkpoints@edgecoder.local" };

export class SessionCheckpointError extends Error {}

/** Where bundles are kept (none in tests unless EDGECODER_SESSION_CHECKPOINTS_DIR says). */
export function defaultSessionCheckpointsDir(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.EDGECODER_SESSION_CHECKPOINTS_DIR) return env.EDGECODER_SESSION_CHECKPOINTS_DIR;
  if (env.VITEST) return null;
  return join(homedir(), ".edgecoder", "session-checkpoints");
}

/** A session or chat id as a ref path component (letters, digits, - and _). */
export function sessionRefKey(id: string): string {
  const k = id.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+/, "").slice(0, 80);
  return k || "session";
}

function git(root: string, args: string[], opts: { env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } = {}): Promise<string> {
  return new Promise((res, reject) => {
    const child = execFile(
      "git",
      hardenedGitArgs(args, root),
      { cwd: root, timeout: opts.timeoutMs ?? 60_000, maxBuffer: 64 * 1024 * 1024, env: gitExecEnv({ GIT_TERMINAL_PROMPT: "0", ...opts.env }) },
      (err, stdout, stderr) => (err ? reject(new SessionCheckpointError((stderr || err.message).trim())) : res(stdout)),
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}
const tryGit = (root: string, args: string[]) => git(root, args).then((s) => s.trim(), () => null);

/** The repository's top folder (paths in checkpoints are relative to it); null outside a work tree. */
async function toplevel(root: string): Promise<string | null> {
  // A folder outside git never starts a git process.
  if (!inGitWorkTree(root)) return null;
  if ((await tryGit(root, ["rev-parse", "--is-inside-work-tree"])) !== "true") return null;
  return tryGit(root, ["rev-parse", "--show-toplevel"]);
}

/** The working tree as a tree object, from a temporary copy of the index (the real one is untouched). */
async function worktreeTree(root: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "edgecoder-ckpt-"));
  const tmpIndex = join(dir, "index");
  try {
    const p = (await git(root, ["rev-parse", "--git-path", "index"])).trim();
    const real = isAbsolute(p) ? p : resolve(root, p);
    // The real index's stat cache makes `add -A` fast; without one, start from HEAD.
    if (existsSync(real)) {
      copyFileSync(real, tmpIndex);
      // Keep the index's own time: git rehashes entries changed in the same second as the index was
      // written ("racily clean"), and a fresh copy's newer time would hide such an edit.
      const st = statSync(real);
      utimesSync(tmpIndex, st.atime, st.mtime);
    }
    const env = { GIT_INDEX_FILE: tmpIndex };
    if (!existsSync(real) && (await tryGit(root, ["rev-parse", "--verify", "-q", "HEAD"]))) await git(root, ["read-tree", "HEAD"], { env });
    await git(root, ["add", "-A", "--", "."], { env, timeoutMs: 120_000 });
    return (await git(root, ["write-tree"], { env })).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface RecordedCheckpoint {
  ref: string;
  commit: string;
}

/**
 * Record the working tree for a session's turn. null when there's nothing to record: not a git
 * repository, or the tree is the same as HEAD's or the session's latest checkpoint.
 */
export async function recordSessionCheckpoint(projectRoot: string, sessionId: string, turnId: string, opts: { bundleDir?: string | null; now?: number } = {}): Promise<RecordedCheckpoint | null> {
  const root = await toplevel(projectRoot);
  if (!root) return null;
  const key = sessionRefKey(sessionId);
  const head = await tryGit(root, ["rev-parse", "--verify", "-q", "HEAD"]);
  const tree = await worktreeTree(root);
  if (head && (await tryGit(root, ["rev-parse", `${head}^{tree}`])) === tree) return null;
  const latestRef = `${SESSION_REF_PREFIX}${key}/latest`;
  const latest = await tryGit(root, ["rev-parse", "--verify", "-q", latestRef]);
  if (latest && (await tryGit(root, ["rev-parse", `${latest}^{tree}`])) === tree) return null;
  const when = String(Math.floor((opts.now ?? Date.now()) / 1000));
  const commit = (
    await git(root, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", `EdgeCoder session ${key} · turn ${turnId}`], {
      env: { ...IDENT, GIT_AUTHOR_DATE: `${when} +0000`, GIT_COMMITTER_DATE: `${when} +0000` },
    })
  ).trim();
  const ref = `${SESSION_REF_PREFIX}${key}/${sessionRefKey(turnId)}`;
  await git(root, ["update-ref", "-m", "edgecoder checkpoint", ref, commit]);
  await git(root, ["update-ref", "-m", "edgecoder checkpoint", latestRef, commit]);
  await prune(root, key);
  if (opts.bundleDir) await writeBundle(root, key, opts.bundleDir).catch(() => undefined);
  forgetLostFiles(projectRoot, sessionId);
  return { ref, commit };
}

async function prune(root: string, key: string): Promise<void> {
  const refs = ((await tryGit(root, ["for-each-ref", "--sort=-committerdate", "--format=%(refname)", `${SESSION_REF_PREFIX}${key}/`])) ?? "").split("\n").filter((r) => r && !r.endsWith("/latest"));
  for (const r of refs.slice(MAX_TURN_REFS)) await tryGit(root, ["update-ref", "-d", r]);
}

function bundlePath(dir: string, key: string): string {
  return join(dir, `${key}.bundle`);
}

/** The latest checkpoint as a bundle outside the repository: only objects no remote-tracking ref has. */
async function writeBundle(root: string, key: string, dir: string): Promise<void> {
  const remotes = (await tryGit(root, ["for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes/"])) ?? "";
  // Without remote refs the bundle would be the whole history: the ref in the repository has to do.
  if (!remotes) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const out = bundlePath(dir, key);
  const tmp = `${out}.${process.pid}.tmp`;
  try {
    await git(root, ["bundle", "create", "--quiet", tmp, `${SESSION_REF_PREFIX}${key}/latest`, "--not", "--remotes"], { timeoutMs: 120_000 });
    if (statSync(tmp).size > MAX_BUNDLE_BYTES) rmSync(tmp, { force: true });
    else renameSync(tmp, out);
  } catch {
    rmSync(tmp, { force: true });
  }
}

export interface CheckpointStatus {
  ref: string;
  commit: string;
  at: number;
  /** Files the session changed (relative to where its work started). */
  files: string[];
  /** Of those, the ones whose session version isn't in the working tree or HEAD any more. */
  missing: string[];
  /** The ref came back from the bundle kept outside the repository (the folder was cloned again). */
  fromBundle?: boolean;
}

/** The session's latest checkpoint and which of its files the working tree has lost; null without one. */
export async function sessionCheckpointStatus(projectRoot: string, sessionId: string, opts: { bundleDir?: string | null } = {}): Promise<CheckpointStatus | null> {
  const root = await toplevel(projectRoot);
  if (!root) return null;
  const key = sessionRefKey(sessionId);
  const ref = `${SESSION_REF_PREFIX}${key}/latest`;
  let commit = await tryGit(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
  let fromBundle = false;
  if (!commit && opts.bundleDir && existsSync(bundlePath(opts.bundleDir, key))) {
    // Cloned again: bring the checkpoint back from the bundle (needs the commits it was based on).
    if (await tryGit(root, ["fetch", "--quiet", "--no-tags", bundlePath(opts.bundleDir, key), `+${ref}:${ref}`]) !== null) {
      commit = await tryGit(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
      fromBundle = !!commit;
    }
  }
  if (!commit) return null;
  const at = Number(await tryGit(root, ["log", "-1", "--format=%ct", commit])) * 1000 || 0;
  const parent = await tryGit(root, ["rev-parse", "--verify", "-q", `${commit}^`]);
  const listed = parent
    ? await git(root, ["diff", "--name-only", "--no-renames", "-z", parent, commit])
    : await git(root, ["ls-tree", "-r", "--name-only", "-z", commit]);
  const files = listed.split("\0").filter(Boolean).slice(0, MAX_PATHS);
  const head = await tryGit(root, ["rev-parse", "--verify", "-q", "HEAD"]);
  const missing: string[] = [];
  const want = await blobs(root, commit, files);
  const inHead = head ? await blobs(root, head, files) : new Map<string, string | null>();
  const onDisk = await diskBlobs(root, files);
  for (const f of files) {
    const w = want.get(f) ?? null;
    if (onDisk.get(f) === w) continue;
    if (head && (inHead.get(f) ?? null) === w) continue;
    missing.push(f);
  }
  return { ref, commit, at, files, missing, ...(fromBundle ? { fromBundle } : {}) };
}

/** Each path's blob id in `rev` (null when it isn't there). */
async function blobs(root: string, rev: string, files: string[]): Promise<Map<string, string | null>> {
  const m = new Map<string, string | null>();
  if (!files.length) return m;
  const out = await git(root, ["ls-tree", "-r", "-z", "--full-tree", rev, "--", ...files]).catch(() => "");
  for (const f of files) m.set(f, null);
  for (const rec of out.split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const [, type, id] = rec.slice(0, tab).split(" ");
    if (type === "blob") m.set(rec.slice(tab + 1), id);
  }
  return m;
}

/** Each path's blob id as the working tree has it (git's own clean filters, as `add` would). */
async function diskBlobs(root: string, files: string[]): Promise<Map<string, string | null>> {
  const m = new Map<string, string | null>();
  const present = files.filter((f) => {
    try {
      return statSync(join(root, f)).isFile();
    } catch {
      return false;
    }
  });
  for (const f of files) m.set(f, null);
  if (!present.length) return m;
  const ids = (await git(root, ["hash-object", "--stdin-paths"], { input: present.join("\n") + "\n" })).trim().split("\n");
  present.forEach((f, i) => m.set(f, ids[i] ?? null));
  return m;
}

/**
 * Put the session's lost changes back: the latest checkpoint's diff for the missing files, applied
 * to the working tree (not the index) all or nothing.
 */
export async function restoreSessionCheckpoint(projectRoot: string, sessionId: string, opts: { bundleDir?: string | null } = {}): Promise<{ restored: string[]; ref: string }> {
  const root = await toplevel(projectRoot);
  if (!root) throw new SessionCheckpointError("This folder isn't a git repository.");
  const st = await sessionCheckpointStatus(root, sessionId, opts);
  if (!st) throw new SessionCheckpointError("This session has no saved changes in this folder.");
  if (!st.missing.length) throw new SessionCheckpointError("The session's changes are already here. Nothing to restore.");
  const parent = await tryGit(root, ["rev-parse", "--verify", "-q", `${st.commit}^`]);
  const empty = (await git(root, ["hash-object", "-t", "tree", "--stdin"], { input: "" })).trim();
  const patch = await git(root, ["diff", "--binary", "--no-renames", "--full-index", parent ?? empty, st.commit, "--", ...st.missing.map((f) => `:(literal)${f}`)]);
  if (!patch.trim()) throw new SessionCheckpointError("The session's changes are already here. Nothing to restore.");
  try {
    await git(root, ["apply", "--check", "--whitespace=nowarn", "-"], { input: patch });
    await git(root, ["apply", "--whitespace=nowarn", "-"], { input: patch });
  } catch (err) {
    throw new SessionCheckpointError(
      `Those files changed since, so nothing was restored (${(err as Error).message.split("\n")[0]}). The session's changes are kept at ${st.ref}: see them with \`git diff HEAD ${st.ref}\`.`,
    );
  }
  forgetLostFiles(projectRoot, sessionId);
  return { restored: st.missing, ref: st.ref };
}

const lostCache = new Map<string, { at: number; lost: number }>();
const PEEK_MS = 2 * 60_000;

/**
 * How many of the session's checkpointed files the working tree has lost, from the last check (for
 * snapshots sent to the phone and web); a check runs in the background when it is older than 2 min.
 */
export function peekLostFiles(root: string, sessionId: string, bundleDir: string | null): number {
  const key = `${resolve(root)}\0${sessionRefKey(sessionId)}`;
  if (!inGitWorkTree(root)) return 0;
  const c = lostCache.get(key);
  if (!c || Date.now() - c.at > PEEK_MS) {
    lostCache.set(key, { at: Date.now(), lost: c?.lost ?? 0 });
    void trackGitWork(sessionCheckpointStatus(root, sessionId, { bundleDir })).then(
      (st) => lostCache.set(key, { at: Date.now(), lost: st?.missing.length ?? 0 }),
      () => undefined,
    );
  }
  return c?.lost ?? 0;
}

/** Forget the last check of a session's lost files (after a restore). */
export function forgetLostFiles(root: string, sessionId: string): void {
  lostCache.delete(`${resolve(root)}\0${sessionRefKey(sessionId)}`);
}

// --- Routes: the open project's session checkpoints ------------------------------------------------

const sessionParam = z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/);

/**
 *   GET  /v1/ide/session-checkpoint?session=<chat or session id>    its latest checkpoint and lost files
 *   POST /v1/ide/session-checkpoint/restore {session}               put the lost files back
 */
export function registerSessionCheckpointRoutes(app: FastifyInstance, deps: { root: () => string | null; bundleDir: string | null }): void {
  app.get("/v1/ide/session-checkpoint", async (req, reply) => {
    const root = deps.root();
    if (!root) return reply.code(409).send({ error: "no_project", message: "Open a project folder first" });
    const q = z.object({ session: sessionParam }).safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "invalid", message: "session is required" });
    const st = await sessionCheckpointStatus(root, q.data.session, { bundleDir: deps.bundleDir }).catch(() => null);
    return { checkpoint: st };
  });
  app.post("/v1/ide/session-checkpoint/restore", async (req, reply) => {
    const root = deps.root();
    if (!root) return reply.code(409).send({ error: "no_project", message: "Open a project folder first" });
    const b = z.object({ session: sessionParam }).strict().safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "invalid", message: "session is required" });
    try {
      return await restoreSessionCheckpoint(root, b.data.session, { bundleDir: deps.bundleDir });
    } catch (err) {
      if (err instanceof SessionCheckpointError) return reply.code(409).send({ error: "not_restored", message: err.message });
      throw err;
    }
  });
}
