// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Paths inside a cloud workspace's checkout (docs/cloud-workspaces.md, Phase 2). Every file tool
 * names a path relative to the checkout; it must stay inside it after symlinks are followed, and
 * may never touch a `.git` folder at any depth (hooks or a nested repository's config there would
 * run programs during git calls) or, for writes, `.github/` (a pushed branch must not change CI
 * that runs with repository secrets).
 *
 * The executor runs as root, so a write or an edit never follows a symlink in any part of the path
 * (the shell user could swap a folder for a link between the check and the write): each folder is
 * opened with O_NOFOLLOW from the one before it (on Linux through /proc/self/fd, i.e. openat), and
 * new folders and files are handed to the caller as open descriptors to chown, never as paths.
 *
 * Node builtins only: the workspace image ships dist/workspace without node_modules.
 */

import { closeSync, constants, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";

export class PathRefused extends Error {
  constructor(message: string) {
    super(message);
  }
}

const isInside = (root: string, p: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/** The first path segment ("" for the root itself). */
function firstSegment(rel: string): string {
  return rel.split(/[\\/]/).filter(Boolean)[0] ?? "";
}

/** True when any segment of `rel` is `.git`, any case (a nested repository's git directory too). */
export function hasGitSegment(rel: string): boolean {
  return rel.split(/[\\/]/).some((s) => s.toLowerCase() === ".git");
}

/** Not a regular file (a folder, a device, a pipe). */
export class NotAFile extends Error {
  constructor(message = "not a file") {
    super(message);
  }
}

/** True for `.github` and anything under it, any case (GitHub matches it case-insensitively on some systems). */
export function isGithubPath(rel: string): boolean {
  return firstSegment(normalize(rel)).toLowerCase() === ".github";
}

/** The nearest part of `p` that exists, resolved through symlinks. */
function realOfNearest(p: string): string {
  let cur = p;
  for (;;) {
    if (existsSync(cur)) return realpathSync(cur);
    const up = dirname(cur);
    if (up === cur) return cur;
    cur = up;
  }
}

/**
 * The absolute path for `rel` inside `root`, or a PathRefused. `write` also refuses `.github/`.
 * Resolves symlinks on the existing part of the path, so a link out of the checkout is refused.
 */
export function resolveInside(root: string, rel: unknown, opts: { write?: boolean } = {}): string {
  if (typeof rel !== "string") throw new PathRefused("path must be a string");
  if (rel.includes("\0")) throw new PathRefused("path contains a NUL byte");
  if (rel.length > 4_096) throw new PathRefused("path is too long");
  if (isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) throw new PathRefused("use a path relative to the repository");
  const realRoot = realpathSync(root);
  const abs = normalize(join(realRoot, rel || "."));
  if (!isInside(realRoot, abs)) throw new PathRefused("path is outside the repository");
  const relNorm = relative(realRoot, abs);
  if (hasGitSegment(relNorm)) throw new PathRefused(".git is off limits; use the git tools");
  if (opts.write && isGithubPath(relNorm)) throw new PathRefused("changes to .github/ aren't allowed in the cloud");
  const real = realOfNearest(abs);
  if (!isInside(realRoot, real)) throw new PathRefused("path leads outside the repository (symlink)");
  const realRel = relative(realRoot, real);
  if (hasGitSegment(realRel)) throw new PathRefused(".git is off limits; use the git tools");
  if (opts.write && isGithubPath(realRel)) throw new PathRefused("changes to .github/ aren't allowed in the cloud");
  return abs;
}

/** A repository-relative path for display (forward slashes). */
export function displayPath(root: string, abs: string): string {
  return relative(realpathSync(root), abs).split(sep).join("/") || ".";
}

const O_DIRECTORY = constants.O_DIRECTORY ?? 0;
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;
/** Linux: open a name relative to a folder descriptor (openat) through /proc/self/fd. */
const PROC_FD = process.platform === "linux" && existsSync("/proc/self/fd");

const refuseLink = (e: unknown, rel: string): never => {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === "ELOOP" || code === "ENOTDIR" || code === "EMLINK") throw new PathRefused(`${rel || "path"} goes through a symlink; the file tools don't follow links when writing`);
  throw e;
};

/**
 * Open the folder that holds `abs` (inside `root`), one segment at a time without following a link
 * in any of them, creating missing folders when `create`. Returns the folder's descriptor and a
 * path that names it (the descriptor's /proc path on Linux).
 */
function openParentNoFollow(root: string, abs: string, create: boolean, onCreate?: (fd: number) => void): { fd: number; at: (name: string) => string; name: string; rel: string } {
  const realRoot = realpathSync(root);
  // `abs` may be spelled from `root` or from its real path (resolveInside returns the latter).
  const given = relative(root, abs);
  const rel = given && !given.startsWith("..") && !isAbsolute(given) ? given : relative(realRoot, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new PathRefused("path is outside the repository");
  if (hasGitSegment(rel)) throw new PathRefused(".git is off limits; use the git tools");
  const parts = rel.split(sep).filter(Boolean);
  const name = parts.pop() as string;
  let fd = openSync(realRoot, constants.O_RDONLY | O_DIRECTORY);
  let curPath = realRoot;
  const at = (dirFd: number, dirPath: string, n: string) => (PROC_FD ? `/proc/self/fd/${dirFd}/${n}` : join(dirPath, n));
  try {
    for (const part of parts) {
      const p = at(fd, curPath, part);
      let next: number;
      try {
        next = openSync(p, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== "ENOENT" || !create) refuseLink(e, part);
        mkdirSync(p);
        try {
          next = openSync(p, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
        } catch (e2) {
          refuseLink(e2, part);
          throw e2;
        }
        onCreate?.(next);
      }
      closeSync(fd);
      fd = next;
      curPath = join(curPath, part);
    }
  } catch (e) {
    closeSync(fd);
    throw e;
  }
  const dirFd = fd;
  const dirPath = curPath;
  return { fd, at: (n) => at(dirFd, dirPath, n), name, rel };
}

/** Open the file itself: no link, no pipe or device (O_NONBLOCK keeps a FIFO from blocking), one link only. */
function openFileNoFollow(path: string, flags: number, rel: string): number {
  let fd: number;
  try {
    fd = openSync(path, flags | O_NOFOLLOW | O_NONBLOCK, 0o644);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "EISDIR" || (e as NodeJS.ErrnoException)?.code === "ENXIO") throw new NotAFile();
    return refuseLink(e, rel);
  }
  const st = fstatSync(fd);
  if (!st.isFile()) {
    closeSync(fd);
    throw new NotAFile();
  }
  if (st.nlink > 1) {
    closeSync(fd);
    throw new PathRefused("the file has other hard links; the file tools don't write those");
  }
  return fd;
}

function writeAll(fd: number, data: string | Buffer): void {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  ftruncateSync(fd, 0);
  let off = 0;
  while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off, off);
}

/**
 * Write `content` to `abs` (inside `root`, checked by resolveInside first) without following a
 * symlink anywhere on the way; missing folders are created. `onCreate` gets each new folder's and
 * the new file's descriptor (to chown it to the shell user).
 */
export function writeFileInside(root: string, abs: string, content: string, onCreate?: (fd: number) => void): { created: boolean } {
  const dir = openParentNoFollow(root, abs, true, onCreate);
  try {
    let created = false;
    let fd: number;
    try {
      fd = openSync(dir.at(dir.name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, 0o644);
      created = true;
      onCreate?.(fd);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") throw e;
      fd = openFileNoFollow(dir.at(dir.name), constants.O_WRONLY, dir.rel);
    }
    try {
      writeAll(fd, content);
    } finally {
      closeSync(fd);
    }
    return { created };
  } finally {
    closeSync(dir.fd);
  }
}

/** Read, change and write back an existing file (inside `root`) without following a symlink anywhere on the way. */
export function editFileInside(root: string, abs: string, change: (text: string) => string): { content: string } {
  const dir = openParentNoFollow(root, abs, false);
  try {
    const fd = openFileNoFollow(dir.at(dir.name), constants.O_RDWR, dir.rel);
    try {
      const next = change(readFileSync(fd, "utf8"));
      writeAll(fd, next);
      return { content: next };
    } finally {
      closeSync(fd);
    }
  } finally {
    closeSync(dir.fd);
  }
}

/**
 * Read a file (inside `root`): symlinks inside the checkout are followed, but the file is opened
 * along its real path with no link in any part, so a link swapped in after the check can't make
 * root read a file outside the checkout.
 */
export function readFileInside(root: string, abs: string): Buffer {
  const realRoot = realpathSync(root);
  const real = realpathSync(abs);
  if (!isInside(realRoot, real) || real === realRoot) throw new PathRefused("path leads outside the repository (symlink)");
  const dir = openParentNoFollow(realRoot, real, false);
  try {
    const fd = openFileNoFollow(dir.at(dir.name), constants.O_RDONLY, dir.rel);
    try {
      return readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } finally {
    closeSync(dir.fd);
  }
}
