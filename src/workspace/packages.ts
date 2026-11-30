// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Which shell commands in a cloud workspace may use the network (docs/cloud-workspaces.md, Phase
 * 2b): only a package install, through the egress proxy that allows the registries (and GitHub).
 * The portal decides it, and the executor checks it again, so a command can't claim it.
 */

/** One simple command (no shell operators) that is one of the package managers' install verbs. */
export function isPackageInstall(command: string): boolean {
  const c = command.trim();
  if (!c || c.length > 500 || /[;&|`$<>(){}\\\n\r]/.test(c)) return false;
  return /^(npm (ci|install|i|add)|pnpm (install|i|add)|yarn( (install|add))?|pip3? install|python3? -m pip install|uv (pip install|sync|add)|cargo (fetch|build|check|test|add))(\s|$)/.test(c);
}

/** The network a shell command gets: none, or the registries for a package install. */
export function shellNetwork(command: string, asked?: unknown): "none" | "packages" {
  return (asked === undefined || asked === "packages") && isPackageInstall(command) ? "packages" : "none";
}
