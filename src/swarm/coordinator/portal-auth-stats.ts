// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/*
 * How requests claiming to be the portal were authenticated, counted per process since start
 * (auth.ts checkPortalRequest), so the cutover to signature-only portal auth
 * (PORTAL_SERVICE_TOKEN_INBOUND=false, docs/security/rotation.md) can be measured rather than guessed:
 * - signed: a portal signature verified in full;
 * - tokenOnly: no portal signature, a valid PORTAL_SERVICE_TOKEN while the migration flag is on
 *   (these requests break when the flag goes off; the count must stay at zero before the cutover);
 * - signatureRefused: a portal signature that was present and failed, refused whatever token came
 *   with it, by reason; `withToken` counts the ones that also carried a token the flag accepts.
 * Read on GET /admin/security/portal-auth (admin token, internal origin only).
 */

export interface PortalAuthCounts {
  signed: number;
  tokenOnly: number;
  signatureRefused: number;
  signatureRefusedWithToken: number;
  refusedByReason: Record<string, number>;
  tokenOnlyByRoute: Record<string, number>;
}

/** At most this many distinct routes are kept per map; the rest count under "other". */
const MAX_KEYS = 50;

function bump(map: Record<string, number>, key: string): void {
  const k = key in map || Object.keys(map).length < MAX_KEYS ? key : "other";
  map[k] = (map[k] ?? 0) + 1;
}

export class PortalAuthStats {
  private counts: PortalAuthCounts = PortalAuthStats.empty();
  private sinceMs: number;
  private lastWarnAt = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now, private readonly warnEveryMs = 60_000) {
    this.sinceMs = now();
  }

  private static empty(): PortalAuthCounts {
    return { signed: 0, tokenOnly: 0, signatureRefused: 0, signatureRefusedWithToken: 0, refusedByReason: {}, tokenOnlyByRoute: {} };
  }

  signed(): void {
    this.counts.signed += 1;
  }

  /** Returns whether this occurrence should be logged (once per `warnEveryMs` per kind). */
  tokenOnly(route: string): boolean {
    this.counts.tokenOnly += 1;
    bump(this.counts.tokenOnlyByRoute, route);
    return this.shouldWarn("token_only");
  }

  /** Returns whether this occurrence should be logged (once per `warnEveryMs` per kind). */
  signatureRefused(reason: string, withToken: boolean): boolean {
    this.counts.signatureRefused += 1;
    if (withToken) this.counts.signatureRefusedWithToken += 1;
    bump(this.counts.refusedByReason, reason);
    return this.shouldWarn("refused");
  }

  snapshot(): PortalAuthCounts & { sinceMs: number } {
    return {
      ...this.counts,
      refusedByReason: { ...this.counts.refusedByReason },
      tokenOnlyByRoute: { ...this.counts.tokenOnlyByRoute },
      sinceMs: this.sinceMs
    };
  }

  reset(): void {
    this.counts = PortalAuthStats.empty();
    this.sinceMs = this.now();
    this.lastWarnAt.clear();
  }

  private shouldWarn(kind: string): boolean {
    const t = this.now();
    const last = this.lastWarnAt.get(kind);
    if (last !== undefined && t - last < this.warnEveryMs) return false;
    this.lastWarnAt.set(kind, t);
    return true;
  }
}

/** This process's counters. */
export const portalAuthStats = new PortalAuthStats();
