// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Runs a read-only command line (permissions.ts isReadOnlyCommand: reads joined by `|`, `;`, `&&`,
 * `||`) without a shell (2026-12 agent takeover review, H1). The classifier's verdict is about the
 * words it saw; `/bin/sh -c` would re-read them (expansions, PATH lookups through shell functions)
 * and start git with the repository's own command-running config. Here each part is started as the
 * argv the classifier judged, git with hardenedGitArgs (the repository's diff/textconv/pager
 * commands made inert, --no-ext-diff), and `$?` is the only substitution (the last exit status).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { hardenedGitArgs, hardenedGitEnv } from "./git-safe.js";
import { splitCommand } from "./permissions.js";
import { isCommandLookup } from "./read-only-commands.js";

export interface PipelineOutcome {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  stopped: boolean;
}

/** `command -v name` without a shell: the program's path on PATH, or exit 1. */
function commandLookup(argv: string[], env: NodeJS.ProcessEnv): { out: string; code: number } {
  const verbose = argv[1] === "-V";
  let out = "";
  let code = 0;
  for (const name of argv.slice(2)) {
    const hit = (env.PATH ?? "").split(delimiter).filter((d) => d.startsWith("/")).map((d) => join(d, name)).find((p) => {
      try {
        accessSync(p, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
    if (hit) out += verbose ? `${name} is ${hit}\n` : `${hit}\n`;
    else code = 1;
  }
  return { out, code };
}

/**
 * Runs `command` (which must pass isReadOnlyCommand) in `root`. `register` receives a stop function
 * (the background tasks sheet's stop); it is called once and returns an unregister function.
 */
export function runReadPipeline(command: string, root: string, env: NodeJS.ProcessEnv, timeoutMs: number, register?: (stop: () => void) => () => void): Promise<PipelineOutcome> {
  const parts = splitCommand(command.trim());
  if (!parts) return Promise.resolve({ stdout: "", stderr: "unreadable command", exitCode: 2, timedOut: false, stopped: false });
  // Pipelines, each with the operator that follows it.
  const groups: Array<{ segs: string[]; op: string }> = [];
  let cur: string[] = [];
  for (const p of parts) {
    cur.push(p.text);
    if (p.op !== "|") {
      groups.push({ segs: cur, op: p.op });
      cur = [];
    }
  }
  if (cur.length) groups.push({ segs: cur, op: "" });

  const runEnv = hardenedGitEnv(env);
  const live = new Set<ChildProcess>();
  let timedOut = false;
  let stopped = false;
  const killAll = (sig: NodeJS.Signals) => {
    for (const p of live) p.kill(sig);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killAll("SIGKILL");
  }, timeoutMs);
  const unregister = register?.(() => {
    stopped = true;
    killAll("SIGTERM");
    setTimeout(() => killAll("SIGKILL"), 3_000).unref?.();
  }) ?? (() => {});

  let stdout = "";
  let stderr = "";

  const runGroup = (segs: string[], status: number): Promise<number> =>
    new Promise((resolveGroup) => {
      const argvs: string[][] = [];
      for (const s of segs) {
        // The parts were checked by isReadOnlyCommand: `$?` (outside single quotes) is the only `$`.
        const words = parseWords(s.replace(/\$\?/g, String(status)));
        if (!words) {
          stderr += `could not read: ${s}\n`;
          resolveGroup(2);
          return;
        }
        argvs.push(words);
      }
      const procs: Array<ChildProcess | { code: number }> = [];
      let prevOut: NodeJS.ReadableStream | null = null;
      let pending = argvs.length;
      const codes: number[] = new Array(argvs.length).fill(0);
      const done = (k: number, code: number) => {
        codes[k] = code;
        if (--pending === 0) resolveGroup(codes[codes.length - 1]);
      };
      argvs.forEach((argv, k) => {
        const last = k === argvs.length - 1;
        if (isCommandLookup(argv)) {
          const r = commandLookup(argv, runEnv);
          if (last) stdout += r.out;
          procs.push({ code: r.code });
          prevOut?.resume();
          prevOut = null;
          done(k, r.code);
          return;
        }
        let file = argv[0];
        let args = argv.slice(1);
        if (file === "git") {
          try {
            args = hardenedGitArgs(args, root);
          } catch (e) {
            stderr += `${(e as Error).message}\n`;
            procs.push({ code: 1 });
            prevOut?.resume();
            prevOut = null;
            done(k, 1);
            return;
          }
        }
        let proc: ChildProcess;
        try {
          proc = spawn(file, args, { cwd: root, shell: false, env: runEnv, stdio: [prevOut ? "pipe" : "ignore", "pipe", "pipe"] });
        } catch (e) {
          stderr += `${file}: ${(e as Error).message}\n`;
          procs.push({ code: 127 });
          prevOut?.resume();
          prevOut = null;
          done(k, 127);
          return;
        }
        live.add(proc);
        procs.push(proc);
        if (prevOut && proc.stdin) {
          proc.stdin.on("error", () => {});
          prevOut.pipe(proc.stdin);
          // Like SIGPIPE: when a reader (`head`) ends, the writer before it stops writing.
          const upstream = prevOut as NodeJS.ReadableStream & { destroy?: () => void };
          proc.on("exit", () => upstream.destroy?.());
        }
        proc.stderr?.on("data", (c: Buffer) => {
          stderr += c.toString("utf-8");
        });
        if (last) {
          proc.stdout?.on("data", (c: Buffer) => {
            stdout += c.toString("utf-8");
          });
          prevOut = null;
        } else prevOut = proc.stdout;
        let finished = false;
        const end = (code: number) => {
          if (finished) return;
          finished = true;
          live.delete(proc);
          done(k, code);
        };
        proc.on("error", (e) => {
          stderr += `${file}: ${e.message}\n`;
          end(127);
        });
        proc.on("close", (code, signal) => end(code ?? (signal ? 128 + 9 : 1)));
      });
    });

  return (async () => {
    let status = 0;
    let prevOp = "";
    for (const g of groups) {
      if (timedOut || stopped) break;
      const skip = (prevOp === "&&" && status !== 0) || (prevOp === "||" && status === 0);
      prevOp = g.op;
      if (skip) continue;
      status = await runGroup(g.segs, status);
    }
    clearTimeout(timer);
    unregister();
    return { stdout, stderr, exitCode: timedOut ? 137 : stopped ? 143 : status, timedOut, stopped };
  })();
}

/** Words of one part, quotes removed (the same reading as tool-executor parseArgv); null on an unterminated quote. */
function parseWords(segment: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let has = false;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (quote) return null;
  if (has || cur) out.push(cur);
  return out;
}
