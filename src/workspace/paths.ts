// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Paths inside a cloud workspace's checkout (docs/cloud-workspaces.md, Phase 2). Every file tool
 * names a path relative to the checkout; it must stay inside it after symlinks are followed, and
 * may never touch `.git/` (hooks there would run during a commit) or, for writes, `.github/` (a
 * pushed branch must not change CI that runs with repository secrets).
 *
 * Node builtins only: the workspace image ships dist/workspace without node_modules.
 */

import { existsSync, realpathSync } from "node:fs";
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
  if (firstSegment(relNorm) === ".git") throw new PathRefused(".git is off limits; use the git tools");
  if (opts.write && isGithubPath(relNorm)) throw new PathRefused("changes to .github/ aren't allowed in the cloud");
  const real = realOfNearest(abs);
  if (!isInside(realRoot, real)) throw new PathRefused("path leads outside the repository (symlink)");
  const realRel = relative(realRoot, real);
  if (firstSegment(realRel) === ".git") throw new PathRefused(".git is off limits; use the git tools");
  if (opts.write && isGithubPath(realRel)) throw new PathRefused("changes to .github/ aren't allowed in the cloud");
  return abs;
}

/** A repository-relative path for display (forward slashes). */
export function displayPath(root: string, abs: string): string {
  return relative(realpathSync(root), abs).split(sep).join("/") || ".";
}
