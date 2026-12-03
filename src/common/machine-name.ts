// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";

/**
 * This computer's name as the apps show it (Machines lists, bits, Code sessions).
 *
 * `os.hostname()` is the kernel host name. On a Mac that is often a leftover a tool or a test set
 * (`scutil --set HostName mac-example.local`) while the name the owner gave the Mac (System
 * Settings → General → Sharing) is its ComputerName. A generated or placeholder host name is
 * replaced by the computer's real name; a name set on purpose (EDGECODER_MACHINE_NAME) always wins.
 */

/** A generated or placeholder label, not a name anyone chose ("mac-example", "localhost", ""). */
export function isPlaceholderMachineName(name: string | null | undefined): boolean {
  const n = (name ?? "").trim().replace(/\.local$/i, "").toLowerCase();
  if (!n) return true;
  if (n.includes("example")) return true;
  return ["localhost", "localhost.localdomain", "unknown", "mac", "computer", "none"].includes(n);
}

/** The computer's own name from the OS: macOS ComputerName (else LocalHostName), else the host name. */
export function computerName(
  platform: NodeJS.Platform = process.platform,
  run: (cmd: string, args: string[]) => string = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] }),
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const clean = (s: string | null | undefined) => (s ?? "").trim() || null;
  if (platform === "darwin") {
    for (const key of ["ComputerName", "LocalHostName"]) {
      try {
        const v = clean(run("scutil", ["--get", key]));
        if (v && !isPlaceholderMachineName(v)) return v;
      } catch {
        /* not set */
      }
    }
    return null;
  }
  if (platform === "win32") return clean(env.COMPUTERNAME);
  try {
    return clean(readFileSync("/etc/hostname", "utf8"));
  } catch {
    return null;
  }
}

/**
 * The name to show: a set label (EDGECODER_MACHINE_NAME) as is; otherwise the host name unless it is
 * a placeholder, then the computer's real name. Pure (inputs passed in) so it is testable.
 */
export function pickMachineName(input: { setName?: string | null; host: string; computer: string | null }): string {
  const set = (input.setName ?? "").trim();
  if (set) return set;
  const host = input.host.trim().replace(/\.local$/i, "");
  if (!isPlaceholderMachineName(host)) return host;
  const computer = (input.computer ?? "").trim();
  return computer && !isPlaceholderMachineName(computer) ? computer : host;
}

let cached: string | undefined;

/** This computer's name (cached for the process): see pickMachineName. */
export function machineName(): string {
  if (cached !== undefined) return cached;
  const host = hostname();
  const set = process.env.EDGECODER_MACHINE_NAME;
  cached = pickMachineName({ setName: set, host, computer: set || !isPlaceholderMachineName(host) ? null : computerName() });
  return cached;
}
