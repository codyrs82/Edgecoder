// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The cloud workspace's sandboxed shell (docs/cloud-workspaces.md, Phase 2b). A command runs:
 *
 *   setpriv (as the unprivileged `ws` user, no new privileges, no capabilities)
 *     -> bubblewrap with the Mac's Auto sandbox profile on Linux (src/apps/ide/sandbox.ts bwrapArgs):
 *        / read-only, the checkout and a fresh temp folder writable, .git and tooling files
 *        read-only, /run and /var/run empty, new PID/IPC namespaces, no network; plus .github
 *        read-only (the cloud never changes CI)
 *     -> /bin/bash -c <command>
 *
 * Network: none, except an allowed package install (packages.ts; npm, pnpm, yarn, pip, uv, cargo):
 * then the network namespace is shared, node_modules is writable and the package managers are
 * pointed at the egress proxy on 127.0.0.1, which allows only the registries and GitHub. nftables
 * drops everything else the `ws` user sends (it can't use DNS or reach port 443 itself).
 *
 * The shell user can't read the executor's memory or environment (root), so the GitHub token that
 * clone and push carry is out of its reach. Output is capped; a timeout kills the whole group.
 */

import { spawn } from "node:child_process";
import { chownSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { bwrapArgs } from "../apps/ide/sandbox.js";
import type { ShellRunner } from "./executor.js";

export const SHELL_OUTPUT_CAP = 200_000;

export interface ShellOptions {
  root: string;
  owner: { uid: number; gid: number };
  /** The egress proxy (http://127.0.0.1:3128). */
  proxy: string;
  /** Package installs may use the network through the proxy. */
  packages: boolean;
  home?: string;
  setpriv?: string;
  bwrap?: string;
}

/** Environment for a package install through the proxy (npm, pip, cargo and the rest read these). */
export function proxyEnv(proxy: string): Record<string, string> {
  return {
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    https_proxy: proxy,
    http_proxy: proxy,
    npm_config_proxy: proxy,
    npm_config_https_proxy: proxy,
    PIP_PROXY: proxy,
    CARGO_HTTP_PROXY: proxy,
  };
}

/** Remove `--ro-bind`/`--bind <path> <path>` (and binds under it) from bwrap's arguments. */
export function dropBind(args: string[], path: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "--ro-bind" || args[i] === "--bind") && (args[i + 1] === path || String(args[i + 1]).startsWith(path + "/"))) {
      i += 2;
      continue;
    }
    out.push(args[i]);
  }
  return out;
}

/** The whole argv: setpriv, bwrap and the shell. */
export function shellArgv(o: ShellOptions, command: string, tmp: string, network: "none" | "packages", exists: (p: string) => boolean = existsSync): string[] {
  const packages = network === "packages" && o.packages;
  const home = o.home ?? "/home/ws";
  let sandbox = bwrapArgs({ root: o.root, tmp, home }, exists);
  // A package install writes node_modules (the Mac's profile keeps it read-only) and uses the network (the proxy only).
  if (packages) sandbox = dropBind(sandbox.filter((a) => a !== "--unshare-net"), join(o.root, "node_modules"));
  const env = packages ? Object.entries(proxyEnv(o.proxy)).flatMap(([k, v]) => ["--setenv", k, v]) : [];
  const gh = join(o.root, ".github");
  // bwrapArgs ends with "--": what's added goes before it.
  const cut = sandbox.lastIndexOf("--");
  const bw = [...sandbox.slice(0, cut), ...(exists(gh) ? ["--ro-bind", gh, gh] : []), "--setenv", "HOME", tmp, "--setenv", "XDG_CACHE_HOME", `${tmp}/.cache`, "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin", ...env, "--"];
  return [
    o.setpriv ?? "/usr/bin/setpriv",
    `--reuid=${o.owner.uid}`, `--regid=${o.owner.gid}`, "--clear-groups", "--no-new-privs", "--inh-caps=-all", "--bounding-set=-all",
    o.bwrap ?? "/usr/bin/bwrap", ...bw,
    "/bin/bash", "-c", command,
  ];
}

export function bubblewrapShell(o: ShellOptions): ShellRunner {
  return {
    run({ command, timeoutMs, network }) {
      // The read-only bind needs the folder: an empty .github is harmless (git doesn't track empty folders).
      const gh = join(o.root, ".github");
      if (!existsSync(gh)) mkdirSync(gh);
      const tmp = mkdtempSync(join("/tmp", "ws-"));
      try {
        chownSync(tmp, o.owner.uid, o.owner.gid);
      } catch {
        /* tests run as one user */
      }
      const [file, ...args] = shellArgv(o, command, tmp, network);
      return new Promise((resolve) => {
        const child = spawn(file, args, { cwd: o.root, env: { PATH: "/usr/local/bin:/usr/bin:/bin", LC_ALL: "C.UTF-8" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        const t = setTimeout(() => {
          timedOut = true;
          try {
            if (child.pid) process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }, timeoutMs);
        child.stdout.on("data", (d: Buffer) => {
          if (stdout.length < SHELL_OUTPUT_CAP) stdout += d.toString();
        });
        child.stderr.on("data", (d: Buffer) => {
          if (stderr.length < SHELL_OUTPUT_CAP) stderr += d.toString();
        });
        let settled = false;
        const done = (exitCode: number, extra = "") => {
          if (settled) return;
          settled = true;
          clearTimeout(t);
          rmSync(tmp, { recursive: true, force: true });
          resolve({ exitCode, stdout: stdout.slice(0, SHELL_OUTPUT_CAP), stderr: (stderr + extra).slice(0, SHELL_OUTPUT_CAP), timedOut });
        };
        child.on("error", (e) => done(127, e.message));
        child.on("close", (code) => done(code ?? (timedOut ? 137 : 1)));
      });
    },
  };
}
