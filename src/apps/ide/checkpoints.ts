// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Checkpoints for IDE agent turns: before the agent first writes a file in a turn, its original
 * content (or that it did not exist) is kept, so the user can review what the turn changed and
 * undo it per file or as a whole. The last MAX_TURNS turns are kept in memory; with a folder
 * (the provider's: ~/.edgecoder/checkpoints) each turn is also kept on disk, so review and undo
 * survive an agent restart. On disk: at most MAX_DISK_TURNS turns, MAX_TURN_BYTES each, for
 * MAX_AGE_MS; older or larger ones are removed when the store starts.
 * Shell commands are not tracked: what they change is not known in advance.
 */

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ProjectFs, MAX_EDITOR_FILE_BYTES } from "./project-fs.js";

const MAX_TURNS = 50;
/** Turns kept on disk (newest first). */
export const MAX_DISK_TURNS = 200;
/** A turn's saved originals, at most (a turn past it stays in memory only). */
export const MAX_TURN_BYTES = 8 * 1024 * 1024;
/** How long a turn stays undoable on disk. */
export const MAX_AGE_MS = 14 * 24 * 60 * 60_000;

/** The provider's checkpoints folder (none in tests unless EDGECODER_CHECKPOINTS_DIR says). */
export function defaultCheckpointsDir(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.EDGECODER_CHECKPOINTS_DIR) return env.EDGECODER_CHECKPOINTS_DIR;
  if (env.VITEST) return null;
  return join(homedir(), ".edgecoder", "checkpoints");
}

interface SavedTurn {
  v: 1;
  root: string;
  createdAtMs: number;
  originals: Array<[string, string | null]>;
}

/**
 * A turn's id: a chat or session turn's UUID, or a bot run's id ("run_76eb1886", bots.ts), which is
 * its turn id too (agentBotRunner). The desktop's Changes card asks for either.
 */
export const TURN_ID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|run_[A-Za-z0-9]{1,40})$/i;
export function isTurnId(id: unknown): id is string {
  return typeof id === "string" && TURN_ID_RE.test(id);
}

export interface FileChange {
  path: string;
  /** Content before the turn; null when the file did not exist. */
  before: string | null;
  /** Content on disk now; null when it no longer exists. */
  after: string | null;
}

interface Turn {
  root: string;
  createdAtMs: number;
  /** path -> original content (null: did not exist). Files too large or binary are not tracked. */
  originals: Map<string, string | null>;
}

export class CheckpointStore {
  private readonly turns = new Map<string, Turn>();
  private readonly dir: string | null;
  private readonly now: () => number;

  constructor(opts: { dir?: string | null; now?: () => number } = {}) {
    this.dir = opts.dir ?? null;
    this.now = opts.now ?? Date.now;
    this.prune();
  }

  begin(turnId: string, projectRoot: string): void {
    this.turns.set(turnId, { root: projectRoot, createdAtMs: this.now(), originals: new Map() });
    while (this.turns.size > MAX_TURNS) {
      const oldest = this.turns.keys().next().value;
      if (oldest === undefined) break;
      this.turns.delete(oldest);
    }
  }

  private file(turnId: string): string | null {
    return this.dir && isTurnId(turnId) ? join(this.dir, `${turnId}.json`) : null;
  }

  /** The turn in memory, else the one saved on disk (after a restart), while it's young enough. */
  private turn(turnId: string): Turn | undefined {
    const mem = this.turns.get(turnId);
    if (mem) return mem;
    const f = this.file(turnId);
    if (!f || !existsSync(f)) return undefined;
    try {
      const saved = JSON.parse(readFileSync(f, "utf8")) as SavedTurn;
      if (saved.v !== 1 || typeof saved.root !== "string" || !Array.isArray(saved.originals)) return undefined;
      if (this.now() - saved.createdAtMs > MAX_AGE_MS) return undefined;
      const originals = new Map<string, string | null>();
      for (const [p, c] of saved.originals) if (typeof p === "string" && (typeof c === "string" || c === null)) originals.set(p, c);
      return { root: saved.root, createdAtMs: saved.createdAtMs, originals };
    } catch {
      return undefined; // a damaged file is as good as none
    }
  }

  /** Keep the turn's originals on disk (skipped past MAX_TURN_BYTES: it stays in memory only). */
  private save(turnId: string, turn: Turn): void {
    const f = this.file(turnId);
    if (!f || !this.dir) return;
    let bytes = 0;
    for (const c of turn.originals.values()) bytes += c?.length ?? 0;
    try {
      if (bytes > MAX_TURN_BYTES) {
        rmSync(f, { force: true });
        return;
      }
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const body: SavedTurn = { v: 1, root: turn.root, createdAtMs: turn.createdAtMs, originals: [...turn.originals] };
      const tmp = `${f}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 });
      renameSync(tmp, f);
      try {
        chmodSync(f, 0o600);
      } catch {
        // no POSIX modes here (Windows)
      }
    } catch {
      // a full or read-only disk: the turn is still undoable until the agent restarts
    }
  }

  /** Remove saved turns past MAX_AGE_MS, and the oldest past MAX_DISK_TURNS. */
  prune(): void {
    if (!this.dir || !existsSync(this.dir)) return;
    try {
      const files = readdirSync(this.dir)
        .filter((f) => f.endsWith(".json") || f.endsWith(".tmp"))
        .map((f) => {
          const path = join(this.dir!, f);
          try {
            return { f, path, at: statSync(path).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((x): x is { f: string; path: string; at: number } => !!x)
        .sort((a, b) => b.at - a.at);
      let kept = 0;
      for (const x of files) {
        const stale = x.f.endsWith(".tmp") || this.now() - x.at > MAX_AGE_MS || kept >= MAX_DISK_TURNS;
        if (stale) rmSync(x.path, { force: true });
        else kept++;
      }
    } catch {
      // nothing to clean, or not allowed to
    }
  }

  /**
   * Record a file's current content before the turn writes it (first write per file only).
   * Returns the project-relative path tracked, or null when it can't be (outside the project,
   * too large, binary); the write itself is still the executor's decision.
   */
  capture(turnId: string, relPath: string): string | null {
    const turn = this.turns.get(turnId);
    if (!turn) return null;
    const fs = new ProjectFs(turn.root);
    let abs: string;
    try {
      abs = fs.resolve(relPath);
    } catch {
      return null;
    }
    const rel = fs.relativePath(abs);
    if (turn.originals.has(rel)) return rel;
    if (!existsSync(abs)) {
      turn.originals.set(rel, null);
      this.save(turnId, turn);
      return rel;
    }
    try {
      if (statSync(abs).size > MAX_EDITOR_FILE_BYTES) return null;
      turn.originals.set(rel, fs.read(rel).content);
    } catch {
      return null;
    }
    this.save(turnId, turn);
    return rel;
  }

  changes(turnId: string): FileChange[] | null {
    const turn = this.turn(turnId);
    if (!turn) return null;
    const fs = new ProjectFs(turn.root);
    const out: FileChange[] = [];
    for (const [path, before] of turn.originals) {
      let after: string | null = null;
      try {
        after = fs.read(path).content;
      } catch {
        after = null;
      }
      if (after !== before) out.push({ path, before, after });
    }
    return out;
  }

  /** Put files back as they were before the turn (all tracked files, or just `paths`). */
  revert(turnId: string, paths?: string[]): string[] | null {
    const turn = this.turn(turnId);
    if (!turn) return null;
    const fs = new ProjectFs(turn.root);
    const reverted: string[] = [];
    for (const [path, before] of turn.originals) {
      if (paths && !paths.includes(path)) continue;
      if (before === null) {
        try {
          fs.remove(path);
        } catch {
          // already gone
        }
      } else {
        fs.write(path, before);
      }
      reverted.push(path);
    }
    return reverted;
  }
}
