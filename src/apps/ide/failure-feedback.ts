// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The Code engine's side of failure digests (docs/failure-digest.md): the digest builder for a
 * project (source lines read from the project only), and the two switches.
 *
 *   EDGECODER_FIX_RERUN=0          no automatic re-run after a fix (digests are still shown)
 *   EDGECODER_FIX_SMALL_MODEL=1    in Auto model selection, a fix step goes to the worker model first
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { buildFailureDigest, type FailureDigest } from "../../common/failure-digest.js";
import { isSecretPath } from "./permission-policy.js";
import { isWithin, protectedToolPath, realPathEscape } from "./tool-executor.js";

/** Source files bigger than this aren't read for context. */
const MAX_SOURCE_BYTES = 2_000_000;

/**
 * A project file's text for a digest's context, or null: never outside the project (also through a
 * symlink), never the git directory or tooling files, never a credentials file.
 */
export function readProjectSource(root: string, file: string): string | null {
  if (!root || !file || isAbsolute(file) || protectedToolPath(file) !== null || isSecretPath(file)) return null;
  const abs = resolve(root, file);
  if (!isWithin(root, abs) || realPathEscape(root, abs) !== null) return null;
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size > MAX_SOURCE_BYTES) return null;
    const buf = readFileSync(abs);
    return buf.subarray(0, 8_000).includes(0) ? null : buf.toString("utf8");
  } catch {
    return null;
  }
}

/** ToolRunnerDeps.failureDigest for a project. */
export function projectFailureDigest(root: string): (command: string, output: string, exitCode: number, timedOut: boolean) => FailureDigest | null {
  return (command, output, exitCode, timedOut) => buildFailureDigest({ command, output, exitCode, timedOut, root, read: (file) => readProjectSource(root, file) });
}

/** The automatic re-run after a fix (on unless EDGECODER_FIX_RERUN=0). */
export function fixRerunEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.EDGECODER_FIX_RERUN !== "0";
}

/** The fix step on the worker model in Auto model selection (off unless EDGECODER_FIX_SMALL_MODEL=1). */
export function fixSmallModelEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.EDGECODER_FIX_SMALL_MODEL === "1";
}
