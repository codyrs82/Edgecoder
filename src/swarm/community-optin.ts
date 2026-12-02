// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Which accounts allow community models (the account setting lives in the portal:
 * GET /internal/community-models/:accountId). A small cache in front of that lookup: a "yes" is
 * kept for a minute, a "no" a few seconds, so turning the setting on works on the next send and
 * turning it off takes effect within a minute. A lookup that fails counts as "no" (fail closed).
 */

export type CommunityOptInFetcher = (accountId: string) => Promise<boolean>;

export interface CommunityOptInOptions {
  /** How long an "allowed" answer is kept (ms). */
  allowedTtlMs?: number;
  /** How long a "not allowed" answer is kept (ms). */
  deniedTtlMs?: number;
  /** Most accounts kept. */
  maxEntries?: number;
}

export class CommunityOptInCache {
  private readonly entries = new Map<string, { allowed: boolean; atMs: number }>();
  private readonly inflight = new Map<string, Promise<boolean>>();
  private readonly allowedTtlMs: number;
  private readonly deniedTtlMs: number;
  private readonly maxEntries: number;

  constructor(private readonly fetcher: CommunityOptInFetcher, opts: CommunityOptInOptions = {}) {
    this.allowedTtlMs = opts.allowedTtlMs ?? 60_000;
    this.deniedTtlMs = opts.deniedTtlMs ?? 3_000;
    this.maxEntries = opts.maxEntries ?? 10_000;
  }

  /** Whether `accountId` allows community models now. */
  async allows(accountId: string, nowMs = Date.now()): Promise<boolean> {
    const hit = this.entries.get(accountId);
    if (hit && nowMs - hit.atMs < (hit.allowed ? this.allowedTtlMs : this.deniedTtlMs)) return hit.allowed;
    let p = this.inflight.get(accountId);
    if (!p) {
      p = this.fetcher(accountId)
        .then((v) => v === true)
        .catch(() => false)
        .finally(() => this.inflight.delete(accountId));
      this.inflight.set(accountId, p);
    }
    const allowed = await p;
    this.set(accountId, allowed, nowMs);
    return allowed;
  }

  /** The portal told us (or a test sets it). */
  set(accountId: string, allowed: boolean, nowMs = Date.now()): void {
    if (this.entries.size >= this.maxEntries && !this.entries.has(accountId)) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.delete(accountId);
    this.entries.set(accountId, { allowed, atMs: nowMs });
  }

  clear(): void {
    this.entries.clear();
  }
}
