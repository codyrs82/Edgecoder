// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { createHash, randomUUID } from "node:crypto";
import { CreditEngine } from "./engine.js";
import { ComputeContributionReport, CreditTransaction } from "../common/types.js";
import { contributionCredits, splitNetworkFee, LoadSnapshot } from "./pricing.js";
import { pgStore } from "../db/store.js";
import { splitJobCost, type FeeRounding } from "../economy/job-pricing.js";
import { LedgerServiceError, type LedgerServiceClient } from "../ledger-service/client.js";
import type { BuyerProof } from "../ledger-service/protocol.js";
import type { SignedAgentReceiptClaim } from "../receipts/receipt.js";
import type { CreditBuckets } from "../db/plan-ledger.js";

/**
 * Phase 4: an outside coordinator bills through EdgeCoder's ledger service (src/ledger-service)
 * instead of its own database. Set once at startup (LEDGER_SERVICE_URL); null: local billing.
 */
let remote: LedgerServiceClient | null = null;
export function setRemoteLedger(client: LedgerServiceClient | null): void {
  remote = client;
}
export function remoteLedger(): LedgerServiceClient | null {
  return remote;
}

export const creditEngine = new CreditEngine();

/** Account that collects the network fee on every accrual (and the purchase fee); distributed to infrastructure hosts. */
export const NETWORK_FEE_POOL_ACCOUNT = "network:fee_pool";

export interface AccrualValuation {
  /** Sats value of one credit at accrual time (market trade price or oracle class rate). Locked on the earn row. */
  msatPerCredit: number;
  /** Network fee in basis points taken from the gross credits and moved to the fee pool. */
  networkFeeBps: number;
}

/**
 * Accrue credits for a contribution report. Idempotent on `report.reportId`
 * (#44): returns null when the report was already recorded.
 *
 * With a `valuation` the worker row carries its sats value (msat) locked at today's rate and
 * the network fee share is split off into NETWORK_FEE_POOL_ACCOUNT in the same transaction.
 * The returned row is the worker's (net) row.
 */
/**
 * Accrue a priced job (job-pricing.ts): the agent earns `agentMsat` and the fee pool `feeMsat`,
 * both in cSats (1 cSat = 1 sat, credits column) with their msat value. Idempotent on
 * `report.reportId` like accrueCredits. Returns the agent's row, or null when already recorded or
 * there is nothing to pay.
 */
export async function accruePricedJob(
  report: ComputeContributionReport,
  priced: { agentMsat: number; feeMsat: number }
): Promise<CreditTransaction | null> {
  if (!(priced.agentMsat > 0)) return null;
  const now = Date.now();
  const tx: CreditTransaction = {
    txId: randomUUID(),
    accountId: report.agentId,
    type: "earn",
    credits: roundCredits(priced.agentMsat / 1000),
    reason: "compute_contribution",
    relatedTaskId: report.taskId,
    timestampMs: now,
    msat: Math.round(priced.agentMsat),
  };
  const feeTx: CreditTransaction | undefined =
    priced.feeMsat > 0
      ? {
          txId: randomUUID(),
          accountId: NETWORK_FEE_POOL_ACCOUNT,
          type: "earn",
          credits: roundCredits(priced.feeMsat / 1000),
          reason: `network_fee:${report.taskId}`,
          relatedTaskId: report.taskId,
          timestampMs: now,
          msat: Math.round(priced.feeMsat),
        }
      : undefined;
  if (pgStore) {
    const seconds = report.resourceClass === "gpu" ? report.gpuSeconds : report.cpuSeconds;
    const inserted = await pgStore.persistContributionWithCredit(
      {
        report,
        accountId: report.agentId,
        sourceAgentId: report.sourceAgentId ?? report.agentId,
        reliabilityScore: report.success ? 1 : 0.75,
        weightedContribution: Number((seconds * (report.hardwareWeight ?? 1)).toFixed(6)),
      },
      tx,
      feeTx
    );
    return inserted ? tx : null;
  }
  if (!creditEngine.claimReport(report.reportId)) return null;
  creditEngine.record(tx);
  if (feeTx) creditEngine.record(feeTx);
  return tx;
}

/**
 * accruePricedJob for a job whose cost may be above what its buyer set aside: `baseCostMsat` is the
 * part taken from the reserve, `overflow.wantMsat` the rest, taken from the buyer's balance (up to
 * what it holds) in the same transaction as the earn rows, under the buyer's credit lock and the
 * overflow's deterministic tx id (PostgresStore.persistContributionWithOverflow). The network fee is
 * split from the whole covered cost. Idempotent on `report.reportId`: null when already recorded (or
 * nothing to pay), and then nothing was debited either.
 */
export async function accruePricedJobWithOverflow(
  report: ComputeContributionReport,
  cost: { baseCostMsat: number; feeBps: number; rounding?: FeeRounding },
  overflow?: { payerAccountId: string; wantMsat: number; reason: string },
  /** For the ledger service: the executed subtask, its agent and the agent's signed claim. */
  execution?: { subtaskId: string; agentId: string; durationMs: number; receipt?: SignedAgentReceiptClaim }
): Promise<{ tx: CreditTransaction; costMsat: number; coveredMsat: number; agentMsat: number; feeMsat: number } | null> {
  const base = Math.max(0, Math.round(cost.baseCostMsat));
  const want = overflow && Number.isFinite(overflow.wantMsat) ? Math.max(0, Math.floor(overflow.wantMsat)) : 0;
  if (base + want <= 0) return null;
  const now = Date.now();
  if (remote) {
    // Charged on EdgeCoder's ledger: the host's earning, the fee pool and this coordinator's routing
    // share are written there, from the fee the service computes. Nothing is written here.
    if (!execution?.receipt) return null; // never settle without the agent's signed claim
    const r = await remote.settle({
      taskId: report.taskId,
      subtaskId: execution.subtaskId,
      agentId: execution.agentId,
      hostAccountId: report.agentId,
      baseCostMsat: base,
      overflowWantMsat: want,
      resourceClass: report.resourceClass,
      durationMs: execution.durationMs,
      success: report.success,
      receipt: execution.receipt
    });
    if (r.status !== "settled") return null;
    const agentMsat = Number(r.agentMsat ?? 0);
    const tx: CreditTransaction = { txId: `ledger-service:${report.reportId}`, accountId: report.agentId, type: "earn", credits: Number(r.credits ?? roundCredits(agentMsat / 1000)), reason: "compute_contribution", relatedTaskId: report.taskId, timestampMs: now, msat: agentMsat };
    return { tx, costMsat: Number(r.costMsat ?? base), coveredMsat: Number(r.coveredMsat ?? 0), agentMsat, feeMsat: Number(r.feeMsat ?? 0) };
  }
  let built: { tx: CreditTransaction; feeTx?: CreditTransaction; costMsat: number; agentMsat: number; feeMsat: number } | undefined;
  const build = (coveredMsat: number) => {
    const costMsat = base + coveredMsat;
    const { agentMsat, feeMsat } = splitJobCost(costMsat, cost.feeBps, cost.rounding);
    const tx: CreditTransaction = { txId: randomUUID(), accountId: report.agentId, type: "earn", credits: roundCredits(agentMsat / 1000), reason: "compute_contribution", relatedTaskId: report.taskId, timestampMs: now, msat: Math.round(agentMsat) };
    const feeTx: CreditTransaction | undefined =
      feeMsat > 0 ? { txId: randomUUID(), accountId: NETWORK_FEE_POOL_ACCOUNT, type: "earn", credits: roundCredits(feeMsat / 1000), reason: `network_fee:${report.taskId}`, relatedTaskId: report.taskId, timestampMs: now, msat: Math.round(feeMsat) } : undefined;
    built = { tx, ...(feeTx ? { feeTx } : {}), costMsat, agentMsat, feeMsat };
    return { tx, ...(feeTx ? { feeTx } : {}) };
  };
  const overflowTxId = debitTxId(`overflow:${report.reportId}`);
  if (pgStore) {
    const seconds = report.resourceClass === "gpu" ? report.gpuSeconds : report.cpuSeconds;
    const r = await pgStore.persistContributionWithOverflow(
      {
        report,
        accountId: report.agentId,
        sourceAgentId: report.sourceAgentId ?? report.agentId,
        reliabilityScore: report.success ? 1 : 0.75,
        weightedContribution: Number((seconds * (report.hardwareWeight ?? 1)).toFixed(6)),
      },
      build,
      { accountId: overflow?.payerAccountId ?? "", wantMsat: want, txId: overflowTxId, reason: overflow?.reason ?? "", relatedTaskId: report.taskId, timestampMs: now }
    );
    const b = built as typeof built | undefined;
    if (!r.inserted || !b) return null;
    return { tx: b.tx, costMsat: b.costMsat, coveredMsat: r.coveredMsat, agentMsat: b.agentMsat, feeMsat: b.feeMsat };
  }
  if (!creditEngine.claimReport(report.reportId)) return null;
  let coveredMsat = 0;
  if (overflow && want > 0) {
    const heldMsat = Math.max(0, Math.floor(creditEngine.balance(overflow.payerAccountId) * 1000 + 1e-6));
    coveredMsat = Math.min(want, heldMsat);
    if (coveredMsat > 0) {
      creditEngine.addIfAbsent({ txId: overflowTxId, accountId: overflow.payerAccountId, type: "spend", credits: roundCredits(coveredMsat / 1000), reason: overflow.reason, relatedTaskId: report.taskId, timestampMs: now });
    }
  }
  const b = build(coveredMsat);
  if (!(built!.agentMsat > 0)) return null;
  creditEngine.record(b.tx);
  if (b.feeTx) creditEngine.record(b.feeTx);
  return { tx: b.tx, costMsat: built!.costMsat, coveredMsat, agentMsat: built!.agentMsat, feeMsat: built!.feeMsat };
}

export async function accrueCredits(
  report: ComputeContributionReport,
  load: LoadSnapshot,
  valuation?: AccrualValuation
): Promise<CreditTransaction | null> {
  const grossCredits = contributionCredits(report, load); // #38: single formula
  const split = valuation ? splitNetworkFee(grossCredits, valuation.networkFeeBps) : { worker: grossCredits, fee: 0 };
  const msatOf = (credits: number) => (valuation ? Math.round(credits * valuation.msatPerCredit) : undefined);
  const now = Date.now();
  const tx: CreditTransaction = {
    txId: randomUUID(),
    accountId: report.agentId,
    type: "earn",
    credits: split.worker,
    reason: "compute_contribution",
    relatedTaskId: report.taskId,
    timestampMs: now,
    ...(valuation ? { msat: msatOf(split.worker) } : {})
  };
  const feeTx: CreditTransaction | undefined =
    split.fee > 0
      ? {
          txId: randomUUID(),
          accountId: NETWORK_FEE_POOL_ACCOUNT,
          type: "earn",
          credits: split.fee,
          reason: `network_fee:${report.taskId}`,
          relatedTaskId: report.taskId,
          timestampMs: now,
          msat: msatOf(split.fee)
        }
      : undefined;

  if (pgStore) {
    const computeSeconds = report.resourceClass === "gpu" ? report.gpuSeconds : report.cpuSeconds;
    const qualityMultiplier = Math.max(0.5, Math.min(1.5, report.qualityScore));
    const resourceWeight = report.resourceClass === "gpu" ? 2 : 1;
    const reliabilityScore = report.success ? 1 : 0.75;
    const weightedContribution = Number((computeSeconds * resourceWeight * qualityMultiplier * reliabilityScore).toFixed(6));
    // Report + credit (+ fee) atomically; false => report id already recorded (idempotent re-post).
    const inserted = await pgStore.persistContributionWithCredit(
      {
        report,
        accountId: report.agentId,
        sourceAgentId: report.sourceAgentId ?? report.agentId,
        reliabilityScore,
        weightedContribution
      },
      tx,
      feeTx
    );
    return inserted ? tx : null;
  }
  try {
    const recorded = creditEngine.accrue(report, load, valuation ? { msatPerCredit: valuation.msatPerCredit } : undefined);
    if (recorded.credits > 0 && feeTx) {
      // In-memory: the engine wrote the gross row; net it down and add the fee row.
      const gross = creditEngine.history(report.agentId).find((t) => t.txId === recorded.txId);
      if (gross) {
        gross.credits = split.worker;
        gross.msat = msatOf(split.worker);
      }
      creditEngine.record(feeTx);
      return { ...tx, txId: recorded.txId };
    }
    return recorded;
  } catch (error) {
    if (error instanceof Error && error.message === "duplicate_contribution_report") return null;
    throw error;
  }
}

/** Total sats (msat) an account has earned, as locked on its earn rows. */
export async function earnedMsat(accountId: string): Promise<number> {
  if (pgStore) return pgStore.earnedMsat(accountId);
  return creditEngine.earnedMsat(accountId);
}

export async function rewardAccountForAgent(agentId: string): Promise<string> {
  const ownership = await pgStore?.getAgentOwnership(agentId);
  return ownership?.accountId ?? agentId;
}

const sameAccountCache = new Map<string, { same: boolean; atMs: number }>();
const SAME_ACCOUNT_TTL_MS = 5 * 60_000;
const SAME_ACCOUNT_CACHE_MAX = 10_000;

/**
 * Whether work bought by `buyerAccountId` and run on a machine of `hostAccountId` stays within one
 * account: the same credit account, or two accounts with a member in common (account_memberships).
 * Such a job is not a sale: it is metered but neither charged nor paid (results.ts). A lookup that
 * fails counts as different accounts, as before this check.
 */
export async function sameAccountGroup(buyerAccountId: string, hostAccountId: string, nowMs = Date.now()): Promise<boolean> {
  if (!buyerAccountId || !hostAccountId) return false;
  if (buyerAccountId === hostAccountId) return true;
  if (!pgStore) return false;
  const key = `${buyerAccountId}\n${hostAccountId}`;
  const hit = sameAccountCache.get(key);
  if (hit && nowMs - hit.atMs < SAME_ACCOUNT_TTL_MS) return hit.same;
  let same = false;
  try {
    same = await pgStore.accountsShareMember(buyerAccountId, hostAccountId);
  } catch {
    return false;
  }
  if (sameAccountCache.size >= SAME_ACCOUNT_CACHE_MAX) sameAccountCache.clear();
  sameAccountCache.set(key, { same, atMs: nowMs });
  return same;
}

function assertAmount(credits: number): void {
  if (!Number.isFinite(credits) || credits <= 0) throw new Error("invalid_credit_amount");
}

/**
 * #108: credits are stored as NUMERIC(30,6). Round here too, so the returned transaction
 * matches the stored row and an amount that rounds to 0 is rejected instead of writing 0.
 */
export function roundCredits(credits: number): number {
  return Math.round(credits * 1_000_000) / 1_000_000;
}

/**
 * Atomic debit (#48). Postgres: balance check + insert in one transaction under a
 * per-account advisory lock. In-memory: synchronous check + insert.
 * Throws `insufficient_credits: <balance> < <credits>`; the balance never goes negative.
 */
async function debit(accountId: string, rawCredits: number, reason: string, relatedTaskId?: string, txId?: string): Promise<CreditTransaction> {
  assertAmount(rawCredits);
  const credits = roundCredits(rawCredits);
  assertAmount(credits);
  if (pgStore) {
    const tx: CreditTransaction = {
      txId: txId ?? randomUUID(),
      accountId,
      type: "spend",
      credits,
      reason,
      relatedTaskId,
      timestampMs: Date.now()
    };
    const result = await pgStore.debitCredits(tx);
    if (result.status === "duplicate") throw new DuplicateDebitError(tx.txId);
    if (result.status === "insufficient") {
      throw new Error(`insufficient_credits: ${result.balance} < ${credits}`);
    }
    return tx;
  }
  if (txId) {
    if (creditEngine.history(accountId).some((t) => t.txId === txId)) throw new DuplicateDebitError(txId);
    const spent = creditEngine.spend(accountId, credits, reason, relatedTaskId);
    spent.txId = txId; // the engine keeps the same object, so the stored row carries the key too
    return spent;
  }
  return creditEngine.spend(accountId, credits, reason, relatedTaskId);
}

/**
 * A debit whose idempotency key was already charged (here or by another coordinator sharing
 * the database). Nothing was taken this time.
 */
export class DuplicateDebitError extends Error {
  constructor(readonly txId: string) {
    super(`duplicate_debit: ${txId}`);
    this.name = "DuplicateDebitError";
  }
}

/**
 * Debit `credits`. With `opts.idempotencyKey` the row's tx id is derived from it, so the same
 * charge submitted twice (a retry, or the same task sent to both seeds) is taken once; the
 * second call throws DuplicateDebitError.
 */
export async function spendCredits(
  accountId: string,
  credits: number,
  reason: string,
  relatedTaskId?: string,
  opts: { idempotencyKey?: string } = {}
) {
  return debit(accountId, credits, reason, relatedTaskId, opts.idempotencyKey ? debitTxId(opts.idempotencyKey) : undefined);
}

/**
 * A task's billing row (task_billing) and its reserve debit together: one database round trip
 * instead of insertTaskBilling + spendCredits (~7). Same outcomes as those two in order: "conflict"
 * when the id is billed elsewhere (nothing debited); throws DuplicateDebitError when the reserve
 * key was already charged and `insufficient_credits: …` when the balance is short, writing nothing
 * (not even the billing row). Without Postgres there is no billing row: a plain idempotent debit.
 */
export async function reserveTaskCredits(
  row: { taskId: string; coordinatorId: string; accountId: string; kind: "job" | "inference"; perSubtaskReserveMsat: number; createdAtMs: number },
  rawCredits: number,
  reason: string,
  opts: { idempotencyKey: string; overflowCapMsat?: number; buyerProof?: BuyerProof | null; reserveMsat?: number }
): Promise<"inserted" | "same" | "conflict" | "memory"> {
  if (remote) {
    try {
      const r = await remote.reserve({
        taskId: row.taskId,
        accountId: row.accountId,
        kind: row.kind,
        msat: opts.reserveMsat ?? Math.round(roundCredits(rawCredits) * 1000),
        idempotencyKey: opts.idempotencyKey,
        perSubtaskReserveMsat: row.perSubtaskReserveMsat,
        ...(opts.overflowCapMsat !== undefined ? { overflowCapMsat: opts.overflowCapMsat } : {}),
        buyerProof: opts.buyerProof
      });
      return r.status;
    } catch (err) {
      throw remoteReserveError(err, opts.idempotencyKey);
    }
  }
  if (!pgStore) {
    await spendCredits(row.accountId, rawCredits, reason, row.taskId, opts);
    return "memory";
  }
  assertAmount(rawCredits);
  const credits = roundCredits(rawCredits);
  assertAmount(credits);
  const tx: CreditTransaction = { txId: debitTxId(opts.idempotencyKey), accountId: row.accountId, type: "spend", credits, reason, relatedTaskId: row.taskId, timestampMs: Date.now() };
  const r = await pgStore.reserveTaskBillingDebit(row, tx);
  if (r.billing === "conflict") return "conflict";
  if (r.debit === "duplicate") throw new DuplicateDebitError(tx.txId);
  if (r.debit === "insufficient") throw new Error(`insufficient_credits: ${r.balance} < ${credits}`);
  return r.billing === "inserted" ? "inserted" : "same";
}

/** A ledger-service refusal as the local billing would have thrown it. */
function remoteReserveError(err: unknown, idempotencyKey: string): unknown {
  if (!(err instanceof LedgerServiceError)) return err;
  if (err.error === "insufficient_credits") return new Error("insufficient_credits: remote");
  if (err.error === "duplicate_reserve") return new DuplicateDebitError(debitTxId(idempotencyKey));
  if (err.error === "duplicate_task" || err.error === "task_closed") return new DuplicateDebitError(debitTxId(idempotencyKey));
  return err;
}

/**
 * A top-up of a task's reserve (a job split into more subtasks), under its own idempotency key.
 * Through the ledger service when one is set, else a plain idempotent debit as before.
 */
export async function topUpTaskReserve(
  row: { taskId: string; accountId: string; kind: "job" | "inference"; perSubtaskReserveMsat: number },
  msat: number,
  reason: string,
  idempotencyKey: string
): Promise<void> {
  if (remote) {
    try {
      await remote.reserve({ taskId: row.taskId, accountId: row.accountId, kind: row.kind, msat: Math.round(msat), idempotencyKey, perSubtaskReserveMsat: row.perSubtaskReserveMsat });
    } catch (err) {
      throw remoteReserveError(err, idempotencyKey);
    }
    return;
  }
  await spendCredits(row.accountId, Math.round(msat) / 1000, reason, row.taskId, { idempotencyKey });
}

/**
 * Return what a task set aside and did not use, once (refundTxId). Through the ledger service the
 * amount is the service's own count (reserve minus what its work was paid), not `unusedMsat`.
 */
export async function refundTaskReserve(accountId: string, taskId: string, unusedMsat: number): Promise<void> {
  if (remote) {
    await remote.refund(taskId);
    return;
  }
  if (unusedMsat > 0) await grantRefundIdempotent(accountId, Math.round(unusedMsat) / 1000, `task_submit_refund:${taskId}`, refundTxId(taskId), taskId);
}

/**
 * grantCreditsIdempotent for a refund of earlier spends: with Postgres, the part of it that came
 * from the account's plan cSats goes back to the plan (src/db/plan-ledger.ts), so a reserve and its
 * refund never turn expiring plan cSats into bought ones. `link` is the spends' task id (their
 * related task), else the spend's tx id.
 */
export async function grantRefundIdempotent(accountId: string, credits: number, reason: string, txId: string, link: string) {
  if (credits === 0) return null;
  assertAmount(credits);
  if (!txId.trim()) throw new Error("invalid_tx_id");
  const tx: CreditTransaction = { txId, accountId, type: "earn", credits: roundCredits(credits), reason, timestampMs: Date.now() };
  if (pgStore) {
    await pgStore.grantRefund(tx, link);
    return tx;
  }
  return creditEngine.addIfAbsent(tx);
}

/** Plans: an account's plan and bought cSats (in-memory ledgers have no plans: all bought). */
export async function creditBuckets(accountId: string): Promise<CreditBuckets> {
  if (pgStore) return pgStore.creditBuckets(accountId);
  const total = creditEngine.balance(accountId);
  return { total, plan: 0, bought: total, nextExpiry: null };
}

/**
 * Plans: grant plan cSats (spent first, lapsing at `expiresAtMs`). Idempotent on `key`. Postgres
 * only: the in-memory ledger has no buckets.
 */
export async function grantPlanCredits(input: { accountId: string; key: string; paidCredits: number; bonusCredits: number; expiresAtMs: number }) {
  if (!pgStore) throw new Error("plans_need_postgres");
  return pgStore.grantPlanCredits(input);
}

export type MeteredChargeStatus = "charged" | "partial" | "empty" | "unknown" | "duplicate";

/**
 * A metered charge the portal sends for an account (POST /ledger/v1/portal-charge: cloud workspace
 * time). Idempotent on `idempotencyKey` (per account): the same key is written once, and a repeat
 * reports what the first one took. A short balance is charged down to 0 (the time was already used);
 * an account with no ledger rows at all is "unknown" and nothing is written. Seeds only: an outside
 * coordinator (remote ledger) has no balances to charge.
 */
export async function chargeCreditsUpTo(
  accountId: string,
  rawCredits: number,
  reason: string,
  relatedTaskId: string,
  idempotencyKey: string
): Promise<{ status: MeteredChargeStatus; charged: number; balance: number; txId: string }> {
  if (remote) throw new Error("ledger_not_local");
  assertAmount(rawCredits);
  const credits = roundCredits(rawCredits);
  assertAmount(credits);
  if (!idempotencyKey.trim()) throw new Error("invalid_idempotency_key");
  const txId = debitTxId(`portal_charge:${accountId}:${idempotencyKey}`);
  const tx: CreditTransaction = { txId, accountId, type: "spend", credits, reason, relatedTaskId, timestampMs: Date.now() };
  if (pgStore) return { ...(await pgStore.chargeCreditsUpTo(tx)), txId };
  const history = creditEngine.history(accountId);
  const seen = history.find((t) => t.txId === txId);
  const balance = creditEngine.balance(accountId);
  if (seen) return { status: "duplicate", charged: seen.credits, balance, txId };
  if (history.length === 0) return { status: "unknown", charged: 0, balance: 0, txId };
  const charged = Math.min(credits, Math.floor(Math.max(0, balance) * 1_000_000 + 1e-6) / 1_000_000);
  if (!(charged > 0)) return { status: "empty", charged: 0, balance, txId };
  creditEngine.addIfAbsent({ ...tx, credits: charged });
  return { status: charged < credits ? "partial" : "charged", charged, balance: creditEngine.balance(accountId), txId };
}

/** Deterministic tx id for an idempotent debit (same shape as refundTxId). */
export function debitTxId(idempotencyKey: string): string {
  return `debit:${createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 32)}`;
}

/**
 * Grant-only helper for callers that must never debit (the Lightning payment
 * settler, #42/#48). Zero is a no-op that returns null (a paid intent whose
 * quote rounded to 0 credits must not throw after it was marked settled);
 * negative or non-finite amounts throw, so a bad sign can never become a debit.
 */
export async function grantCredits(accountId: string, credits: number, reason: string) {
  if (credits === 0) return null;
  assertAmount(credits);
  return adjustCredits(accountId, credits, reason);
}

/**
 * #160: grant with a caller-chosen tx id. Re-running with the same id is a no-op
 * (Postgres: ON CONFLICT (tx_id) DO NOTHING; in-memory: id check), so a refund that
 * threw half-way can be retried without paying twice.
 */
export async function grantCreditsIdempotent(accountId: string, credits: number, reason: string, txId: string) {
  if (credits === 0) return null;
  assertAmount(credits);
  if (!txId.trim()) throw new Error("invalid_tx_id");
  const tx: CreditTransaction = { txId, accountId, type: "earn", credits, reason, timestampMs: Date.now() };
  if (pgStore) {
    await pgStore.persistCreditTransaction(tx);
    return tx;
  }
  return creditEngine.addIfAbsent(tx);
}

/**
 * Idempotency key of a task's reserve debit: one per task id whatever its kind (a code job's
 * task_reserve or a model call's inference_reserve), so the same id can never be reserved twice.
 */
export function taskReserveKey(taskId: string): string {
  return `reserve:${taskId}`;
}

/** Deterministic tx id for the one-time refund of a task's submit charge (#160). */
export function refundTxId(taskId: string): string {
  return `task_submit_refund:${createHash("sha256").update(taskId).digest("hex").slice(0, 32)}`;
}

/** Positive = grant (earn). Negative = debit, which is balance-checked like a spend (#48). */
export async function adjustCredits(accountId: string, rawCredits: number, reason: string) {
  if (!Number.isFinite(rawCredits)) throw new Error("invalid_credit_amount");
  const credits = roundCredits(rawCredits);
  if (credits === 0) throw new Error("invalid_credit_amount");
  if (credits < 0) return debit(accountId, -credits, reason);
  if (pgStore) {
    const tx: CreditTransaction = {
      txId: randomUUID(),
      accountId,
      type: "earn",
      credits,
      reason,
      timestampMs: Date.now()
    };
    await pgStore.persistCreditTransaction(tx);
    return tx;
  }
  return creditEngine.adjust(accountId, credits, reason);
}
