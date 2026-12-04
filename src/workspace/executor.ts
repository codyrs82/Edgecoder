// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The cloud workspace's tool executor (docs/cloud-workspaces.md, Phase 2): a small HTTP API the
 * portal calls over Fly's proxy, one workspace (one account, one Code session) per machine. No agent
 * loop and no model keys here: the portal runs the loop and sends one tool call at a time.
 *
 *   GET  /health                       no auth (Fly's check)
 *   POST /v1/clone        { repo, branch, workBranch, token }
 *   POST /v1/init         { workBranch }            a session with no repository: an empty git repo, no remote
 *   POST /v1/git/remote   { repo }                  attach a GitHub repository to an /v1/init workspace (once)
 *   POST /v1/read         { path, offset?, limit? }
 *   POST /v1/list         { path?, depth? }
 *   POST /v1/search       { pattern, path?, glob?, maxResults? }
 *   POST /v1/write        { path, content }
 *   POST /v1/edit         { path, oldText, newText, replaceAll? }
 *   POST /v1/git/status   {}
 *   POST /v1/git/diff     { path? }
 *   POST /v1/git/commit   { message }
 *   POST /v1/git/push     { token }             the push helper: edgecoder/cloud/* only
 *
 * Every /v1 call needs `Authorization: Bearer <secret>`; the machine knows only the secret's SHA-256
 * (WORKSPACE_TOKEN_SHA256), so the Fly machine config never holds the secret. Paths are relative to
 * the checkout and can't leave it, touch .git/ or write .github/ (paths.ts). Logs carry the route
 * and the workspace id, never file contents or tokens.
 *
 * Node builtins only (the image ships dist/workspace without node_modules).
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, fchownSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { cloneRepo, gitCommit, gitDiff, gitStatus, initEmptyRepo, pushCloudBranch, setOrigin, validCloudBranch, validRepo, type GitOptions } from "./git.js";
import { shellNetwork } from "./packages.js";
import { displayPath, editFileInside, NotAFile, PathRefused, readFileInside, resolveInside, writeFileInside } from "./paths.js";

export const MAX_BODY_BYTES = 4 * 1024 * 1024;
export const MAX_READ_BYTES = 512 * 1024;
export const MAX_WRITE_BYTES = 2 * 1024 * 1024;

export interface ShellRunner {
  run(input: { command: string; timeoutMs: number; network: "none" | "packages" }): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>;
}

export interface ExecutorOptions {
  /** Where the checkout lives (it is created by /v1/clone or /v1/init). */
  root: string;
  /** SHA-256 (hex) of the bearer secret. */
  tokenSha256: string;
  workspaceId?: string;
  git?: GitOptions & { remoteBase?: string };
  /** uid/gid that owns the checkout (the shell user); unset: leave ownership alone. */
  owner?: { uid: number; gid: number };
  /** Phase 2b: the sandboxed shell. Unset: /v1/shell answers 404. */
  shell?: ShellRunner | null;
  log?: (o: Record<string, unknown>) => void;
}

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

function bearerOk(header: unknown, sha256Hex: string): boolean {
  if (typeof header !== "string" || !/^Bearer [A-Za-z0-9_-]{20,200}$/.test(header)) return false;
  const want = Buffer.from(sha256Hex, "hex");
  const got = createHash("sha256").update(header.slice(7)).digest();
  return want.length === got.length && timingSafeEqual(want, got);
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, "too_large", "request too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(v && typeof v === "object" && !Array.isArray(v) ? v : {});
      } catch {
        reject(new HttpError(400, "bad_json", "body must be JSON"));
      }
    });
    req.on("error", reject);
  });
}

const str = (v: unknown, name: string, max = 100_000): string => {
  if (typeof v !== "string" || v.length > max) throw new HttpError(400, "bad_request", `${name} must be a string`);
  return v;
};
const optInt = (v: unknown, d: number, min: number, max: number): number => (typeof v === "number" && Number.isInteger(v) ? Math.max(min, Math.min(max, v)) : d);

export function createExecutor(o: ExecutorOptions): Server {
  if (!/^[0-9a-f]{64}$/.test(o.tokenSha256)) throw new Error("WORKSPACE_TOKEN_SHA256 must be 64 hex characters");
  let cloned = existsSync(join(o.root, ".git"));
  let workBranch: string | null = null;
  const log = o.log ?? ((x) => console.log(JSON.stringify(x)));
  const needRepo = () => {
    if (!cloned) throw new HttpError(409, "not_cloned", "the repository isn't cloned or started yet");
  };
  /** chown a new folder or file to the shell user, by descriptor (a path could be swapped for a link). */
  const ownFd = (fd: number) => {
    if (!o.owner) return;
    try {
      fchownSync(fd, o.owner.uid, o.owner.gid);
    } catch {
      /* best effort */
    }
  };
  // git runs as the shell user once the checkout is theirs; only the call carrying the token stays root.
  const userGit = { ...o.git, ...(o.owner ? { runAs: o.owner } : {}) };
  let gitOwned = false;
  /** Older executors committed as root: hand .git to the shell user once before git runs as that user. */
  const ensureGitOwned = async () => {
    if (gitOwned || !o.owner) return;
    await chownTree(join(o.root, ".git"), o.owner);
    gitOwned = true;
  };

  const routes: Record<string, (b: Record<string, unknown>) => Promise<unknown>> = {
    "/v1/clone": async (b) => {
      if (cloned) throw new HttpError(409, "already_cloned", "the repository is already cloned");
      const wb = str(b.workBranch, "workBranch", 100);
      if (!validCloudBranch(wb)) throw new HttpError(400, "bad_request", "workBranch must be edgecoder/cloud/*");
      mkdirSync(dirname(o.root), { recursive: true });
      const r = await cloneRepo(o.root, { repo: str(b.repo, "repo", 200), branch: b.branch === null || b.branch === undefined ? null : str(b.branch, "branch", 255), workBranch: wb, token: str(b.token, "token", 500) }, o.git);
      if (!r.ok) throw new HttpError(502, "clone_failed", r.message);
      cloned = true;
      workBranch = wb;
      if (o.owner) await chownTree(o.root, o.owner);
      gitOwned = true;
      return { head: r.head, branch: wb };
    },
    "/v1/init": async (b) => {
      if (cloned) throw new HttpError(409, "already_cloned", "the repository is already cloned");
      const wb = str(b.workBranch, "workBranch", 100);
      if (!validCloudBranch(wb)) throw new HttpError(400, "bad_request", "workBranch must be edgecoder/cloud/*");
      mkdirSync(o.root, { recursive: true });
      const r = await initEmptyRepo(o.root, { workBranch: wb }, o.git);
      if (!r.ok) throw new HttpError(500, "init_failed", r.message);
      cloned = true;
      workBranch = wb;
      if (o.owner) await chownTree(o.root, o.owner);
      gitOwned = true;
      return { head: r.head, branch: wb };
    },
    "/v1/git/remote": async (b) => {
      needRepo();
      const repo = str(b.repo, "repo", 200);
      if (!validRepo(repo)) throw new HttpError(400, "bad_request", "repo must be owner/repo");
      await ensureGitOwned();
      const r = await setOrigin(o.root, repo, userGit);
      if (!r.ok) throw new HttpError(409, "refused", r.message);
      return { repo };
    },
    "/v1/read": async (b) => {
      needRepo();
      const abs = resolveInside(o.root, b.path);
      const buf = readFileInside(o.root, abs);
      if (buf.subarray(0, 8_000).includes(0)) return { binary: true, size: buf.length };
      const lines = buf.subarray(0, MAX_READ_BYTES).toString("utf8").split("\n");
      const offset = optInt(b.offset, 0, 0, 10_000_000);
      const limit = optInt(b.limit, 2_000, 1, 10_000);
      return { content: lines.slice(offset, offset + limit).join("\n"), totalLines: lines.length, truncated: buf.length > MAX_READ_BYTES || offset + limit < lines.length };
    },
    "/v1/list": async (b) => {
      needRepo();
      const abs = resolveInside(o.root, b.path ?? "");
      const depth = optInt(b.depth, 1, 1, 4);
      const out: Array<{ path: string; type: "file" | "dir" | "link" }> = [];
      const walk = (dir: string, d: number) => {
        for (const e of readdirSync(dir, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
          if (out.length >= 2_000) return;
          if (e.name === ".git" && dir === abs && displayPath(o.root, dir) === ".") continue;
          const p = join(dir, e.name);
          const type = e.isSymbolicLink() ? "link" : e.isDirectory() ? "dir" : "file";
          out.push({ path: displayPath(o.root, p), type });
          if (type === "dir" && d < depth && e.name !== "node_modules") walk(p, d + 1);
        }
      };
      if (!statSync(abs).isDirectory()) throw new HttpError(400, "not_a_dir", "not a folder");
      walk(abs, 1);
      return { entries: out, truncated: out.length >= 2_000 };
    },
    "/v1/search": async (b) => {
      needRepo();
      const pattern = str(b.pattern, "pattern", 1_000);
      const abs = resolveInside(o.root, b.path ?? "");
      const max = optInt(b.maxResults, 200, 1, 1_000);
      const glob = typeof b.glob === "string" && /^[A-Za-z0-9*?.{},\/_-]{1,200}$/.test(b.glob) ? ["--glob", b.glob] : [];
      const r = await run("rg", ["--json", "--max-count", "50", "--max-columns", "400", "--glob", "!.git", ...glob, "-e", pattern, "--", abs], o.root, 30_000);
      const matches: Array<{ path: string; line: number; text: string }> = [];
      for (const l of r.stdout.split("\n")) {
        if (matches.length >= max) break;
        try {
          const j = JSON.parse(l);
          if (j.type === "match") matches.push({ path: displayPath(o.root, j.data.path.text), line: j.data.line_number, text: String(j.data.lines.text ?? "").slice(0, 400).replace(/\n$/, "") });
        } catch {
          /* not a JSON line */
        }
      }
      if (r.exitCode > 1) throw new HttpError(400, "search_failed", r.stderr.trim().split("\n").pop()?.slice(0, 200) || "search failed");
      return { matches, truncated: matches.length >= max };
    },
    "/v1/write": async (b) => {
      needRepo();
      const content = str(b.content, "content", MAX_WRITE_BYTES);
      const abs = resolveInside(o.root, b.path, { write: true });
      // No symlink is followed on the way (the shell user could swap one in after the check above).
      const { created } = writeFileInside(o.root, abs, content, ownFd);
      return { path: displayPath(o.root, abs), bytes: Buffer.byteLength(content), created };
    },
    "/v1/edit": async (b) => {
      needRepo();
      const abs = resolveInside(o.root, b.path, { write: true });
      const oldText = str(b.oldText, "oldText", MAX_WRITE_BYTES);
      const newText = str(b.newText, "newText", MAX_WRITE_BYTES);
      if (!oldText) throw new HttpError(400, "bad_request", "oldText is empty");
      let count = 0;
      editFileInside(o.root, abs, (text) => {
        count = text.split(oldText).length - 1;
        if (count === 0) throw new HttpError(409, "no_match", "oldText isn't in the file");
        if (count > 1 && b.replaceAll !== true) throw new HttpError(409, "ambiguous", `oldText is in the file ${count} times; add context or set replaceAll`);
        const next = b.replaceAll === true ? text.split(oldText).join(newText) : text.replace(oldText, () => newText);
        if (Buffer.byteLength(next) > MAX_WRITE_BYTES) throw new HttpError(413, "too_large", "the file would be too large");
        return next;
      });
      return { path: displayPath(o.root, abs), replaced: b.replaceAll === true ? count : 1 };
    },
    "/v1/git/status": async () => {
      needRepo();
      await ensureGitOwned();
      return gitStatus(o.root, userGit);
    },
    "/v1/git/diff": async (b) => {
      needRepo();
      const path = b.path === undefined || b.path === null || b.path === "" ? null : displayPath(o.root, resolveInside(o.root, b.path));
      await ensureGitOwned();
      return { diff: await gitDiff(o.root, path, userGit) };
    },
    "/v1/git/commit": async (b) => {
      needRepo();
      await ensureGitOwned();
      const r = await gitCommit(o.root, str(b.message ?? "", "message", 2_000), userGit);
      if (r.refused) throw new HttpError(409, "refused", r.refused);
      return r;
    },
    "/v1/git/push": async (b) => {
      needRepo();
      await ensureGitOwned();
      const branch = workBranch ?? (await gitStatus(o.root, userGit)).branch;
      if (!validCloudBranch(branch)) throw new HttpError(409, "refused", "pushes go only to edgecoder/cloud/* branches");
      const r = await pushCloudBranch(o.root, { branch, token: str(b.token, "token", 500) }, userGit);
      if (!r.ok) throw new HttpError(409, "refused", r.message);
      return { pushed: true, branch, commits: r.commits };
    },
    "/v1/shell": async (b) => {
      if (!o.shell) throw new HttpError(404, "not_found", "no shell in this workspace");
      needRepo();
      const command = str(b.command, "command", 16_000);
      const timeoutMs = optInt(b.timeoutMs, 30_000, 1_000, 600_000);
      // Network only for a package install, whatever the request says (packages.ts).
      const network = b.network === "packages" ? shellNetwork(command) : "none";
      return { ...(await o.shell.run({ command, timeoutMs, network })), network };
    },
  };

  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const url = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && url === "/health") return send(200, { ok: true, cloned });
    if (req.method !== "POST" || !routes[url]) return send(404, { error: "not_found" });
    if (!bearerOk(req.headers.authorization, o.tokenSha256)) return send(401, { error: "unauthorized" });
    const started = Date.now();
    readBody(req)
      .then((b) => routes[url](b))
      .then((out) => {
        log({ msg: "workspace_tool", workspace: o.workspaceId, route: url, ok: true, ms: Date.now() - started });
        send(200, out);
      })
      .catch((err: unknown) => {
        const e = err instanceof HttpError ? err : err instanceof PathRefused ? new HttpError(403, "path_refused", err.message) : err instanceof NotAFile ? new HttpError(400, "not_a_file", "not a file") : (err as NodeJS.ErrnoException)?.code === "ENOENT" ? new HttpError(404, "no_file", "no such file or folder") : new HttpError(500, "failed", "the tool failed");
        log({ msg: "workspace_tool", workspace: o.workspaceId, route: url, ok: false, error: e.code, ms: Date.now() - started });
        send(e.status, { error: e.code, message: e.message });
      });
  });
}

async function chownTree(root: string, owner: { uid: number; gid: number }): Promise<void> {
  await run("chown", ["-R", `${owner.uid}:${owner.gid}`, "--", root], "/", 120_000);
}

function run(bin: string, args: string[], cwd: string, timeoutMs: number): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", LC_ALL: "C" }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const t = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < 4_000_000) stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4_000)));
    child.on("error", (e) => {
      clearTimeout(t);
      resolve({ exitCode: 127, stdout, stderr: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(t);
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}
