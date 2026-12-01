// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Charging cloud workspace time to the owner's wallet (docs/cloud-workspaces.md, "Costs"). The
 * manager meters running time into the workspace row (running_ms); this takes it from the wallet in
 * batches through the seeds' ledger (POST /ledger/v1/portal-charge, src/ledger-service/portal-charge.ts):
 * every WORKSPACE_CHARGE_BATCH_MS of running time from the sweep, and whatever is left when the
 * workspace is suspended or destroyed.
 *
 * What was charged is kept per account in a keyed row (portal_onboarding, `cloudwsbill:<userId>`,
 * no schema change; deleted with the account), one entry per workspace:
 *   billedMs     running time charged through (the next charge starts here)
 *   chargedCSats taken from the wallet
 *   shortCSats   metered but not taken (the wallet ran out, or the ledger refused the charge)
 *   pending      the charge being sent: [fromMs, toMs), its amount and its idempotency key
 * A charge is first written as `pending` (compare-and-set: only one portal machine wins), then sent,
 * then folded in. A restart or a lost answer sends the same pending charge again with the same key
 * (`cloud_workspace:<workspace id>:<fromMs>-<toMs>`), which the ledger takes once, so retries,
 * restarts and several portal machines can neither lose metered time nor charge it twice.
 * Metered minus charged minus short is what is still to charge.
 */

import { WORKSPACE_GUEST } from "./logic.js";
import { CLOUD_WORKSPACE_BILLING_KEY_PREFIX } from "../account-admin.js";
import type { KeyedRows } from "../cloud-failover/service.js";
import { PORTAL_CHARGE_PATH, portalChargeOutcome, type PortalChargeRequest } from "../../ledger-service/portal-charge.js";

export const WORKSPACE_BILLING_KEY_PREFIX = CLOUD_WORKSPACE_BILLING_KEY_PREFIX;
/** Running time per charge from the sweep (suspend and destroy charge whatever is left). */
export const WORKSPACE_CHARGE_BATCH_MS = 5 * 60_000;
/** Entries of ended workspaces are dropped this long after their last charge. */
const ENDED_KEEP_MS = 7 * 24 * 60 * 60_000;

export interface PendingCharge {
  fromMs: number;
  toMs: number;
  amountCSats: number;
  key: string;
}

export interface WorkspaceCharge {
  billedMs: number;
  chargedCSats: number;
  shortCSats: number;
  pending: PendingCharge | null;
  /** Set once the workspace is destroyed and nothing is left to charge. */
  endedAtMs?: number;
  updatedAtMs: number;
}

export interface BillingState {
  v: 1;
  workspaces: Record<string, WorkspaceCharge>;
  /** The last charge found the wallet empty (cleared when the balance is back). */
  walletSpentAtMs: number | null;
  /**
   * Plans (src/portal/plans/): running time this UTC month ("YYYY-MM") taken from the plan's
   * included workspace hours instead of the wallet. Counted when a window is claimed.
   */
  included?: { month: string; usedMs: number };
}

/** The UTC month of a moment, "YYYY-MM" (included workspace hours reset with it). */
export function utcMonth(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

/** POST to a seed as the portal, signed for the account (routes/compute.ts portalCoordinatorTransport). */
export type ChargeTransport = (accountId: string, path: string, body: PortalChargeRequest) => Promise<{ status: number; json: unknown }>;


/** The account's wallet on the ledger (as routes/compute.ts accountIdFor; kept here to stay free of the routes). */
const accountIdFor = (userId: string) => `acct-${userId}`;

const r6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;

/** cSats for running time [fromMs, toMs) at a rate per vCPU-minute (6 decimals, like the ledger). */
export function timeChargeCSats(fromMs: number, toMs: number, rate: number, vcpus: number = WORKSPACE_GUEST.cpus): number {
  if (!(toMs > fromMs) || !(rate > 0)) return 0;
  return r6(((toMs - fromMs) / 60_000) * vcpus * rate);
}

export function chargeKey(workspaceId: string, fromMs: number, toMs: number): string {
  return `cloud_workspace:${workspaceId}:${Math.floor(fromMs)}-${Math.floor(toMs)}`;
}

function parseState(raw: unknown): BillingState {
  const s = (raw ?? {}) as Partial<BillingState>;
  const workspaces: Record<string, WorkspaceCharge> = {};
  for (const [id, w] of Object.entries(s.workspaces ?? {})) {
    if (!w || typeof w !== "object") continue;
    const p = (w as WorkspaceCharge).pending;
    workspaces[id] = {
      billedMs: Number((w as WorkspaceCharge).billedMs) || 0,
      chargedCSats: Number((w as WorkspaceCharge).chargedCSats) || 0,
      shortCSats: Number((w as WorkspaceCharge).shortCSats) || 0,
      pending: p && typeof p.key === "string" ? { fromMs: Number(p.fromMs), toMs: Number(p.toMs), amountCSats: Number(p.amountCSats), key: p.key } : null,
      ...((w as WorkspaceCharge).endedAtMs ? { endedAtMs: Number((w as WorkspaceCharge).endedAtMs) } : {}),
      updatedAtMs: Number((w as WorkspaceCharge).updatedAtMs) || 0,
    };
  }
  const inc = s.included && typeof s.included.month === "string" ? { month: s.included.month, usedMs: Math.max(0, Number(s.included.usedMs) || 0) } : undefined;
  return { v: 1, workspaces, walletSpentAtMs: typeof s.walletSpentAtMs === "number" ? s.walletSpentAtMs : null, ...(inc ? { included: inc } : {}) };
}

export interface SettleResult {
  /** cSats taken by this call (0 when nothing was due, or another portal machine is charging it). */
  chargedCSats: number;
  /** The wallet couldn't cover a charge: the workspace should stop. */
  walletSpent: boolean;
  /** A charge couldn't be sent; it stays pending and goes again with the same key. */
  retry: boolean;
}

export interface WorkspaceBillingDeps {
  rows: KeyedRows;
  charge: ChargeTransport;
  /** cSats per vCPU-minute (CLOUD_WORKSPACES_CSATS_PER_VCPU_MINUTE). */
  rate: number;
  batchMs?: number;
  now?: () => number;
  log?: { info: (o: object, msg: string) => void; warn: (o: object, msg: string) => void };
  /** Plans: running time a month the account's plan includes (not charged); absent or 0: none. */
  includedMsFor?: (userId: string) => Promise<number>;
}

export class WorkspaceBilling {
  private readonly now: () => number;
  private readonly batchMs: number;

  constructor(private readonly d: WorkspaceBillingDeps) {
    this.now = d.now ?? Date.now;
    this.batchMs = d.batchMs ?? WORKSPACE_CHARGE_BATCH_MS;
  }

  private key(userId: string): string {
    return WORKSPACE_BILLING_KEY_PREFIX + userId;
  }

  async state(userId: string): Promise<{ state: BillingState; version: number | null }> {
    const row = await this.d.rows.getKeyedRow(this.key(userId));
    return { state: parseState(row?.state), version: row ? row.version : null };
  }

  /** Change the account's row with compare-and-set; `fn` returns null to leave it. Up to 5 tries. */
  private async mutate(userId: string, fn: (s: BillingState) => BillingState | null): Promise<BillingState | null> {
    for (let i = 0; i < 5; i++) {
      const { state, version } = await this.state(userId);
      const next = fn(state);
      if (!next) return null;
      const nowMs = this.now();
      // Drop ended workspaces after a week (their rows in portal_cloud_workspaces keep the totals).
      for (const [id, w] of Object.entries(next.workspaces)) if (w.endedAtMs && !w.pending && nowMs - w.endedAtMs > ENDED_KEEP_MS) delete next.workspaces[id];
      if ((await this.d.rows.compareAndSetKeyedRow(this.key(userId), version, next, nowMs)) !== null) return next;
    }
    return null;
  }

  /** The last charge found the wallet empty and no top-up has been seen since. */
  async walletSpent(userId: string): Promise<boolean> {
    return (await this.state(userId)).state.walletSpentAtMs !== null;
  }

  /** The balance is back (the account is funded again). */
  async clearWalletSpent(userId: string): Promise<void> {
    await this.mutate(userId, (s) => (s.walletSpentAtMs === null ? null : { ...s, walletSpentAtMs: null }));
  }

  /**
   * Charge a workspace's metered running time (ws.runningMs, already metered by the manager). From the
   * sweep (`final` false) only once a whole batch is due; on suspend and destroy (`final`) whatever is
   * left. A pending charge from before (a restart, a lost answer, another portal machine) goes first.
   */
  async settle(ws: { id: string; userId: string; runningMs: number }, opts: { final?: boolean; ended?: boolean } = {}): Promise<SettleResult> {
    const out: SettleResult = { chargedCSats: 0, walletSpent: false, retry: false };
    for (let round = 0; round < 3; round++) {
      const { state } = await this.state(ws.userId);
      const cur = state.workspaces[ws.id];
      let pending = cur?.pending ?? null;
      if (!pending) {
        const from = cur?.billedMs ?? 0;
        const to = Math.max(from, Math.floor(ws.runningMs));
        const due = to - from;
        if (due <= 0 || (!opts.final && due < this.batchMs)) {
          if (opts.ended && !cur?.endedAtMs) await this.markEnded(ws.userId, ws.id);
          return out;
        }
        // Plans: what is left of this month's included hours covers the window first (not charged).
        const includedMs = (await this.d.includedMsFor?.(ws.userId).catch(() => 0)) ?? 0;
        const month = utcMonth(this.now());
        let next: PendingCharge | null = null;
        // Claim the window: only one portal machine writes it; the others leave it to that one.
        const claimed = await this.mutate(ws.userId, (s) => {
          const w = s.workspaces[ws.id];
          if ((w?.pending ?? null) !== null || (w?.billedMs ?? 0) !== from) return null;
          const used = s.included?.month === month ? s.included.usedMs : 0;
          const free = Math.min(due, Math.max(0, includedMs - used));
          next = { fromMs: from, toMs: to, amountCSats: timeChargeCSats(from, to - free, this.d.rate), key: chargeKey(ws.id, from, to) };
          return {
            ...s,
            ...(free > 0 || s.included?.month === month ? { included: { month, usedMs: used + free } } : {}),
            workspaces: { ...s.workspaces, [ws.id]: { billedMs: from, chargedCSats: w?.chargedCSats ?? 0, shortCSats: w?.shortCSats ?? 0, pending: next, updatedAtMs: this.now() } },
          };
        });
        if (!claimed || !next) continue; // someone else moved it: look again
        pending = next;
      }
      const sent = await this.send(ws.userId, ws.id, pending);
      out.chargedCSats = r6(out.chargedCSats + sent.chargedCSats);
      out.walletSpent ||= sent.walletSpent;
      if (sent.retry) {
        out.retry = true;
        return out;
      }
      // That was an older pending charge: go round once more for what is due now.
    }
    return out;
  }

  private async markEnded(userId: string, workspaceId: string): Promise<void> {
    await this.mutate(userId, (s) => {
      const w = s.workspaces[workspaceId] ?? { billedMs: 0, chargedCSats: 0, shortCSats: 0, pending: null, updatedAtMs: this.now() };
      if (w.endedAtMs) return null;
      return { ...s, workspaces: { ...s.workspaces, [workspaceId]: { ...w, endedAtMs: this.now(), updatedAtMs: this.now() } } };
    });
  }

  /** Send one pending charge and fold the answer in (only if it is still that pending charge). */
  private async send(userId: string, workspaceId: string, p: PendingCharge): Promise<SettleResult> {
    let outcome: ReturnType<typeof portalChargeOutcome>;
    if (!(p.amountCSats > 0)) {
      // Nothing to take (rate 0, or under a micro-cSat): the window is billed at 0.
      outcome = { kind: "done", chargedCSats: 0, walletSpent: false };
    } else {
      try {
        const res = await this.d.charge(accountIdFor(userId), PORTAL_CHARGE_PATH, {
          accountId: accountIdFor(userId), amountCSats: p.amountCSats, reason: "cloud_workspace", ref: workspaceId, idempotencyKey: p.key,
        });
        outcome = portalChargeOutcome(res.status, res.json);
      } catch (err) {
        outcome = { kind: "retry", error: (err as Error).message.slice(0, 120) };
      }
    }
    if (outcome.kind === "retry") {
      this.d.log?.warn({ workspace: workspaceId, key: p.key, error: outcome.error }, "cloud_workspace_charge_retry");
      return { chargedCSats: 0, walletSpent: false, retry: true };
    }
    const charged = outcome.kind === "done" ? Math.min(p.amountCSats, outcome.chargedCSats) : 0;
    // No wallet on the ledger at all stops the workspace like an empty one.
    const walletSpent = outcome.kind === "done" ? outcome.walletSpent : outcome.error === "unknown_account";
    if (outcome.kind === "refused") this.d.log?.warn({ workspace: workspaceId, key: p.key, error: outcome.error, amount: p.amountCSats }, "cloud_workspace_charge_refused");
    const nowMs = this.now();
    const folded = await this.mutate(userId, (s) => {
      const w = s.workspaces[workspaceId];
      if (!w?.pending || w.pending.key !== p.key) return null; // folded in already (another portal machine)
      return {
        ...s,
        walletSpentAtMs: walletSpent ? nowMs : charged > 0 ? null : s.walletSpentAtMs,
        workspaces: {
          ...s.workspaces,
          [workspaceId]: { ...w, billedMs: p.toMs, chargedCSats: r6(w.chargedCSats + charged), shortCSats: r6(w.shortCSats + Math.max(0, p.amountCSats - charged)), pending: null, updatedAtMs: nowMs },
        },
      };
    });
    if (folded) this.d.log?.info({ workspace: workspaceId, key: p.key, amount: p.amountCSats, charged, walletSpent }, "cloud_workspace_charged");
    return { chargedCSats: folded ? charged : 0, walletSpent, retry: false };
  }

  /** Sweep: send charges left pending (a lost answer, a restart; also of workspaces destroyed since). */
  async retryPending(limit = 500): Promise<void> {
    for (const r of await this.d.rows.listKeyedRows(WORKSPACE_BILLING_KEY_PREFIX, limit)) {
      const userId = r.key.slice(WORKSPACE_BILLING_KEY_PREFIX.length);
      if (!userId) continue;
      for (const [id, w] of Object.entries(parseState(r.state).workspaces)) {
        if (w.pending) await this.send(userId, id, w.pending).catch((err) => this.d.log?.warn({ workspace: id, err: (err as Error).message }, "cloud_workspace_charge_failed"));
      }
    }
  }
}
