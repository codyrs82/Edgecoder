// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The wallet service's address registry: which diversifier index each label (invoice) got, the
 * metadata the seed stored with it (its account and quote), and when each note was first seen.
 * One JSON file on the volume, rewritten atomically (temp file + rename). One machine only.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface RegistryEntry {
  label: string;
  address: string;
  index: number;
  meta: Record<string, unknown>;
  createdAtMs: number;
  /** Note key (txid:index) → first time this service saw it. */
  seen: Record<string, number>;
}

interface RegistryFile {
  v: 1;
  /** Next diversifier index to hand out (never reused, also after a failed derivation). */
  nextIndex: number;
  entries: Record<string, RegistryEntry>;
}

export interface AddressRegistry {
  get(label: string): RegistryEntry | null;
  /** Reserve the next index (persisted before the address is derived). */
  reserveIndex(): number;
  put(entry: RegistryEntry): void;
  markSeen(label: string, keys: Record<string, number>): void;
}

export class FileAddressRegistry implements AddressRegistry {
  private data: RegistryFile;
  private readonly file: string;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "addresses.json");
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as RegistryFile;
      this.data = { v: 1, nextIndex: Number(raw.nextIndex) || 0, entries: raw.entries ?? {} };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      this.data = { v: 1, nextIndex: 0, entries: {} };
    }
  }

  private save(): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  get(label: string): RegistryEntry | null {
    const e = this.data.entries[label];
    return e ? JSON.parse(JSON.stringify(e)) : null;
  }

  reserveIndex(): number {
    const i = this.data.nextIndex;
    this.data.nextIndex = i + 1;
    this.save();
    return i;
  }

  put(entry: RegistryEntry): void {
    this.data.entries[entry.label] = JSON.parse(JSON.stringify(entry));
    this.save();
  }

  markSeen(label: string, keys: Record<string, number>): void {
    const e = this.data.entries[label];
    if (!e) return;
    let changed = false;
    for (const [k, ms] of Object.entries(keys)) {
      if (e.seen[k] === undefined) {
        e.seen[k] = ms;
        changed = true;
      }
    }
    if (changed) this.save();
  }
}

export class MemoryAddressRegistry implements AddressRegistry {
  private nextIndex = 0;
  private readonly entries = new Map<string, RegistryEntry>();
  get(label: string) {
    const e = this.entries.get(label);
    return e ? JSON.parse(JSON.stringify(e)) : null;
  }
  reserveIndex() {
    return this.nextIndex++;
  }
  put(entry: RegistryEntry) {
    this.entries.set(entry.label, JSON.parse(JSON.stringify(entry)));
  }
  markSeen(label: string, keys: Record<string, number>) {
    const e = this.entries.get(label);
    if (!e) return;
    for (const [k, ms] of Object.entries(keys)) if (e.seen[k] === undefined) e.seen[k] = ms;
  }
}
