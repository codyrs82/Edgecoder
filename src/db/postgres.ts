// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { randomUUID } from "node:crypto";
import { escapeLiteral, type Pool, type PoolClient } from "pg";
import { createPgPool } from "./pool.js";
import { QueueDataCodec } from "./queue-data-codec.js";
import type { WorkReceipt } from "../receipts/receipt.js";
import { clampLimit, parseCursor, type ReceiptEpoch, type ReceiptPage, type ReceiptStore } from "../receipts/store.js";
import type { RateEpoch } from "../economy/rate-oracle.js";
import type { Reservation } from "../economy/reservations.js";
import type { UsageRecord } from "../economy/usage.js";
import type { HardwareVerificationRecord } from "../swarm/hardware-verification.js";
import type { NonceStore } from "../security/nonce-verifier.js";
import type { EarningsSummary, FeePoolLockResult, ReservationLimits, ReserveResult } from "../economy/payout-service.js";
import { assertLedgerNetwork, type LedgerNetworkCheck } from "./ledger-network.js";
import { nextPlanExpiry, PLAN_BONUS_PREFIX, PLAN_GRANT_PREFIX, planExpirySql, planReturnSql, planSpendCtes, planSpendSql, type CreditBuckets } from "./plan-ledger.js";
import type { ReconcileSnapshot, SolvencyInputs } from "../economy/payout-reconcile.js";
import type { ZcashCreditWrite, ZcashIntentRow } from "../economy/zcash-seed.js";
import { creditsToMsat, msatToCredits, payoutDebitTxId, payoutFeeExcessTxId, payoutRefundTxId, payoutSettlementRefundMsat, withdrawableMsat } from "../economy/payouts.js";
import type { PayoutPauseState } from "../economy/payout-safeguards.js";
import type { ReconcileInput } from "../ledger/reconcile.js";
import type { CallbackPin, CallbackPinStore } from "../economy/lnurl-callback-pin.js";
import { PostgresRestrictedCallStore } from "./restricted-call-store.js";
import type { AnnualPayoutRow } from "../economy/payout-annual.js";
import { normalizeLegacyOrder, normalizeLegacyTicks, normalizeLegacyTrades, type MarketOrder, type MarketTick, type MarketTrade } from "../economy/market-history.js";

export function rowToPayout(row: Record<string, unknown>): PayoutRecord {
  return {
    payoutId: String(row.payout_id),
    accountId: String(row.account_id),
    coordinatorId: String(row.coordinator_id),
    kind: row.kind as PayoutRecord["kind"],
    bolt11: String(row.bolt11),
    paymentHash: String(row.payment_hash),
    amountMsat: Number(row.amount_msat),
    feeMsat: Number(row.fee_msat ?? 0),
    maxFeeMsat: Number(row.max_fee_msat ?? 0),
    status: row.status as PayoutRecord["status"],
    preimage: (row.preimage as string | null) ?? undefined,
    error: (row.error as string | null) ?? undefined,
    destination: (row.destination as string | null) ?? undefined,
    batchId: (row.batch_id as string | null) ?? undefined,
    txid: (row.txid as string | null) ?? undefined,
    createdAtMs: Number(row.created_at_ms),
    settledAtMs: row.settled_at_ms === null || row.settled_at_ms === undefined ? undefined : Number(row.settled_at_ms)
  };
}
import {
  AccountMembership,
  BitcoinNetwork,
  AgentOwnership,
  BitcoinAnchorRecord,
  BlacklistRecord,
  CoordinatorFeeEvent,
  CreditAccount,
  ComputeContributionReport,
  IssuanceAllocationRecord,
  IssuanceEpochRecord,
  IssuancePayoutEvent,
  KeyCustodyEvent,
  QuorumLedgerRecord,
  RollingContributionShare,
  PaymentIntent,
  PriceEpochRecord,
  OllamaRolloutRecord,
  RolloutPolicy,
  RolloutStage,
  AgentRolloutState,
  AgentRolloutStatus,
  TreasuryPolicy,
  QueueEventRecord,
  Subtask,
  SubtaskResult,
  CreditTransaction,
  WalletAccount,
  InfrastructureHost,
  PayoutRecord
} from "../common/types.js";

/**
 * #108: advisory-lock namespace for per-account credit locks. The two-key form
 * pg_advisory_xact_lock(namespace, hashtext(account)) keeps these locks from colliding
 * with any other single-key advisory locks.
 */
export const CREDIT_LOCK_NAMESPACE = 0x45430001;
/**
 * #108 review: migrate() takes this transaction-level lock first, so two instances starting
 * at once run SCHEMA_SQL one after the other (it is sent as one implicit transaction).
 */
export const SCHEMA_LOCK_NAMESPACE = 0x45430000;
export const SCHEMA_LOCK_KEY = 1;
/** Fee-pool distribution: one coordinator at a time across every instance on this database. */
export const FEE_POOL_LOCK_NAMESPACE = 0x45430002;
export const FEE_POOL_LOCK_KEY = 1;
/** Payout reservations: one at a time, so the global 24 h cap and node capacity are checked exactly. */
export const PAYOUT_LOCK_NAMESPACE = 0x45430003;
export const PAYOUT_GLOBAL_LOCK_KEY = 0;
/** Stats-ledger checkpoint signing: coordinators sharing a database sign and commit one at a time. */
export const STATS_CHECKPOINT_LOCK_NAMESPACE = 0x45430004;
export const STATS_CHECKPOINT_LOCK_KEY = 1;
/** Issuance epochs: coordinators sharing a database compute each window's epoch one at a time. */
export const ISSUANCE_LOCK_NAMESPACE = 0x45430005;
export const ISSUANCE_LOCK_KEY = 1;
/** #115: ledger reconciliation runs one at a time across coordinators sharing this database. */
export const LEDGER_VERIFY_LOCK_NAMESPACE = 0x45430006;
export const LEDGER_VERIFY_LOCK_KEY = 1;
/** Periodic task-billing sweep (swarm/billing-sweep.ts): one instance per coordinator id at a time; key = hashtext(coordinator id). */
export const TASK_BILLING_SWEEP_LOCK_NAMESPACE = 0x45430007;
/** Credit purchases: one account's cap check and invoice creation at a time, across coordinators; key = hashtext(account id). */
export const PURCHASE_LOCK_NAMESPACE = 0x45430010;
/** Ledger service (src/ledger-service): one outside coordinator's reserve and cap check at a time; key = hashtext(peer id). */
export const LEDGER_SERVICE_LOCK_NAMESPACE = 0x45430011;
/** Read-side dedupe bucket for issuance epochs when the caller does not pass its recalc interval. */
export const DEFAULT_ISSUANCE_BUCKET_MS = 3_600_000;
/** Event types that sign the stats ledger rather than record work; never a checkpoint target. */
export const STATS_CHECKPOINT_EVENT_TYPES = ["stats_checkpoint_signature", "stats_checkpoint_commit"] as const;
/** What a payout row has or may still move: pending rows count at their fee cap. */
const OUTFLOW_SQL = `amount_msat + CASE WHEN status = 'pending' THEN GREATEST(fee_msat, max_fee_msat) ELSE fee_msat END`;
/**
 * The one SQL definition of a matured credit_transactions row (earnings hold, PAYOUT_EARNINGS_HOLD_MS).
 * `param` is the cutoff placeholder: NULL = no hold, every row matured. In-memory twin:
 * earnRowMatured (src/economy/payouts.ts); cutoff from earningsMaturityCutoffMs.
 */
export const EARN_MATURED_SQL = (param: string): string => `(${param}::bigint IS NULL OR timestamp_ms <= ${param}::bigint)`;
/** The spend reason of a task billing row's reserve debit, by its kind. */
export function reserveReasonForKind(kind: string): string {
  return kind === "job" ? "task_reserve" : "inference_reserve";
}
/** cSats on earn rows (with msat) still inside the hold: the credit balance they inflate is not withdrawable yet. */
const HELD_EARN_CREDITS_SQL = `SELECT COALESCE(SUM(credits), 0)::text AS credits FROM credit_transactions WHERE account_id = $1 AND tx_type = 'earn' AND msat > 0 AND NOT ${EARN_MATURED_SQL("$2")}`;
/**
 * The account's credit lock (as every debit takes it) and its lapsed plan cSats expired, as one
 * simple-query round trip (src/db/plan-ledger.ts). Inside an open transaction only.
 */
function lockAndExpirePlanSql(accountId: string, nowMs = Date.now()): string {
  return `SELECT pg_advisory_xact_lock(${CREDIT_LOCK_NAMESPACE}, hashtext(${escapeLiteral(accountId)}));\n${planExpirySql(accountId, nowMs)}`;
}
/** An account's bought cSats (every row but the plan bucket's): what payouts are capped at. */
const BOUGHT_BALANCE_SQL = `SELECT COALESCE(SUM(CASE WHEN tx_type = 'spend' THEN -credits ELSE credits END) FILTER (WHERE bucket <> 'plan'), 0)::text AS bought FROM credit_transactions WHERE account_id = $1`;
const EARNED_MSAT_SQL = `SELECT COALESCE(SUM(msat), 0) AS msat FROM credit_transactions WHERE account_id = $1 AND tx_type = 'earn' AND ${EARN_MATURED_SQL("$2")}`;

export const SCHEMA_SQL = `
SELECT pg_advisory_xact_lock(${SCHEMA_LOCK_NAMESPACE}, ${SCHEMA_LOCK_KEY});
CREATE TABLE IF NOT EXISTS queue_tasks (
  subtask_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  project_id TEXT NOT NULL,
  tenant_id TEXT,
  resource_class TEXT NOT NULL,
  priority INT NOT NULL,
  claimed_by TEXT,
  claimed_at_ms BIGINT,
  created_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS queue_results (
  subtask_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  ok BOOLEAN NOT NULL,
  output TEXT NOT NULL,
  error TEXT,
  duration_ms INT NOT NULL,
  report_nonce TEXT,
  report_signature TEXT,
  created_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_records (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  task_id TEXT NOT NULL,
  subtask_id TEXT,
  actor_id TEXT NOT NULL,
  sequence INT NOT NULL,
  issued_at_ms BIGINT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  signature TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stats_ledger_records (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  task_id TEXT NOT NULL,
  subtask_id TEXT,
  actor_id TEXT NOT NULL,
  sequence INT NOT NULL,
  issued_at_ms BIGINT NOT NULL,
  prev_hash TEXT NOT NULL,
  coordinator_id TEXT,
  checkpoint_height BIGINT,
  checkpoint_hash TEXT,
  payload_json JSONB,
  hash TEXT NOT NULL UNIQUE,
  signature TEXT NOT NULL,
  ingested_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS node_status_projection (
  node_id TEXT PRIMARY KEY,
  node_kind TEXT NOT NULL,
  owner_email TEXT,
  email_verified BOOLEAN,
  node_approved BOOLEAN,
  active BOOLEAN,
  source_ip TEXT,
  country_code TEXT,
  vpn_detected BOOLEAN,
  last_seen_ms BIGINT,
  updated_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS coordinator_earnings_projection (
  account_id TEXT PRIMARY KEY,
  owner_email TEXT,
  total_credits NUMERIC(30, 6) NOT NULL DEFAULT 0,
  task_count BIGINT NOT NULL DEFAULT 0,
  updated_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS credit_transactions (
  tx_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  tx_type TEXT NOT NULL,
  -- #108: exact decimal, rounded to 6 places on write (was DOUBLE PRECISION; migrated below).
  credits NUMERIC(30, 6) NOT NULL,
  reason TEXT NOT NULL,
  related_task_id TEXT,
  timestamp_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_registry (
  agent_id TEXT PRIMARY KEY,
  os TEXT NOT NULL,
  version TEXT NOT NULL,
  mode TEXT NOT NULL,
  local_model_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  last_seen_ms BIGINT NOT NULL,
  active_model TEXT,
  active_model_param_size DOUBLE PRECISION
);

-- #122: agent request-signing keys accepted at /register by any coordinator on this database.
-- The origin of a peer-forwarded result verifies the agent's own signature against these, so the
-- key never comes from the forwarding coordinator. Every key an agent registered stays listed.
CREATE TABLE IF NOT EXISTS agent_signing_keys (
  agent_id TEXT NOT NULL,
  public_key_pem TEXT NOT NULL,
  coordinator_id TEXT NOT NULL,
  first_seen_ms BIGINT NOT NULL,
  last_seen_ms BIGINT NOT NULL,
  PRIMARY KEY (agent_id, public_key_pem)
);

CREATE TABLE IF NOT EXISTS blacklist_events (
  event_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  reason TEXT NOT NULL,
  evidence_hash_sha256 TEXT NOT NULL,
  reporter_id TEXT NOT NULL,
  reporter_public_key_pem TEXT,
  reporter_signature TEXT,
  evidence_signature_verified BOOLEAN NOT NULL,
  evidence_ref TEXT,
  source_coordinator_id TEXT NOT NULL,
  reported_by TEXT NOT NULL,
  timestamp_ms BIGINT NOT NULL,
  expires_at_ms BIGINT,
  prev_event_hash TEXT NOT NULL,
  event_hash TEXT NOT NULL,
  coordinator_signature TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS credit_accounts (
  account_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS account_memberships (
  account_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  PRIMARY KEY (account_id, user_id)
);

CREATE TABLE IF NOT EXISTS agent_ownership (
  agent_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  machine_label TEXT,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS ollama_rollouts (
  rollout_id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  auto_install BOOLEAN NOT NULL,
  status TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  requested_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  error TEXT
);

CREATE TABLE IF NOT EXISTS wallet_accounts (
  account_id TEXT PRIMARY KEY,
  wallet_type TEXT NOT NULL,
  network TEXT NOT NULL,
  xpub TEXT,
  ln_node_pubkey TEXT,
  payout_address TEXT,
  encrypted_secret_ref TEXT,
  created_at_ms BIGINT NOT NULL
);
ALTER TABLE wallet_accounts ADD COLUMN IF NOT EXISTS legacy_payout_address TEXT;
ALTER TABLE wallet_accounts ADD COLUMN IF NOT EXISTS payout_invalidated_at_ms BIGINT;

CREATE TABLE IF NOT EXISTS payment_intents (
  intent_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  coordinator_id TEXT NOT NULL,
  wallet_type TEXT NOT NULL,
  network TEXT NOT NULL,
  invoice_ref TEXT NOT NULL,
  amount_sats BIGINT NOT NULL,
  coordinator_fee_bps INT NOT NULL,
  coordinator_fee_sats BIGINT NOT NULL,
  net_sats BIGINT NOT NULL,
  quoted_credits NUMERIC(30, 6) NOT NULL, -- #153 (was DOUBLE PRECISION; migrated below)
  status TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  settled_at_ms BIGINT,
  tx_ref TEXT
);

CREATE TABLE IF NOT EXISTS price_epochs (
  epoch_id TEXT PRIMARY KEY,
  coordinator_id TEXT NOT NULL,
  resource_class TEXT NOT NULL,
  price_per_compute_unit_sats DOUBLE PRECISION NOT NULL,
  supply_index DOUBLE PRECISION NOT NULL,
  demand_index DOUBLE PRECISION NOT NULL,
  negotiated_with_json JSONB NOT NULL,
  signature TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_epochs (
  epoch_id TEXT PRIMARY KEY,
  created_at_ms BIGINT NOT NULL,
  btc_usd DOUBLE PRECISION NOT NULL,
  usd_per_cpu_hour DOUBLE PRECISION NOT NULL,
  usd_per_gpu_hour DOUBLE PRECISION NOT NULL,
  sats_per_cpu_hour DOUBLE PRECISION NOT NULL,
  sats_per_gpu_hour DOUBLE PRECISION NOT NULL,
  msat_per_credit BIGINT NOT NULL,
  markup_bps INTEGER NOT NULL,
  status TEXT NOT NULL,
  payload_json JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_epochs_created ON rate_epochs (created_at_ms DESC);

CREATE TABLE IF NOT EXISTS payouts (
  payout_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  coordinator_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  bolt11 TEXT NOT NULL,
  payment_hash TEXT NOT NULL UNIQUE,
  amount_msat BIGINT NOT NULL,
  fee_msat BIGINT NOT NULL DEFAULT 0,
  max_fee_msat BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  preimage TEXT,
  error TEXT,
  destination TEXT,
  created_at_ms BIGINT NOT NULL,
  settled_at_ms BIGINT
);
CREATE INDEX IF NOT EXISTS idx_payouts_account ON payouts (account_id, created_at_ms DESC);
-- On-chain payouts (src/economy/onchain-payouts.ts): the batch a payout is an output of, and its txid.
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS batch_id TEXT;
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS txid TEXT;
CREATE INDEX IF NOT EXISTS idx_payouts_batch ON payouts (batch_id) WHERE batch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payouts_created ON payouts (created_at_ms DESC);
-- Payout kill switch and other shared payout controls (one row per key; both seeds read it).
CREATE TABLE IF NOT EXISTS payout_controls (
  control_key TEXT PRIMARY KEY,
  value_json JSONB NOT NULL,
  updated_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS infrastructure_hosts (
  host_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  coordinator_url TEXT,
  region TEXT,
  services_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  lightning_address TEXT,
  first_seen_ms BIGINT NOT NULL,
  last_seen_ms BIGINT NOT NULL,
  heartbeats_in_window INTEGER NOT NULL DEFAULT 0
);
-- Pentest (host weight self-reported): declared vs attested services, rate-limited uptime counting.
ALTER TABLE infrastructure_hosts ADD COLUMN IF NOT EXISTS declared_services_json JSONB;
ALTER TABLE infrastructure_hosts ADD COLUMN IF NOT EXISTS attested_at_ms BIGINT;
ALTER TABLE infrastructure_hosts ADD COLUMN IF NOT EXISTS last_counted_ms BIGINT;
ALTER TABLE infrastructure_hosts ADD COLUMN IF NOT EXISTS lightning_node_id TEXT;

CREATE TABLE IF NOT EXISTS market_ticks (
  at_ms BIGINT NOT NULL,
  compute_class TEXT NOT NULL,
  reference_msat BIGINT NOT NULL,
  best_ask_msat BIGINT,
  best_bid_msat BIGINT,
  mid_msat BIGINT NOT NULL,
  clearing_msat BIGINT NOT NULL,
  agents INTEGER NOT NULL DEFAULT 0,
  open_tasks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (compute_class, at_ms)
);
CREATE TABLE IF NOT EXISTS market_trades (
  subtask_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  compute_class TEXT NOT NULL,
  msat_per_credit BIGINT NOT NULL,
  credits DOUBLE PRECISION,
  at_ms BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_market_trades_class_at ON market_trades (compute_class, at_ms DESC);
CREATE TABLE IF NOT EXISTS market_orders (
  account_id TEXT NOT NULL,
  side TEXT NOT NULL,
  compute_class TEXT NOT NULL,
  msat_per_credit BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (account_id, side)
);
-- Hardware verification (src/swarm/hardware-verification.ts): one self-contained JSON record per
-- agent (claimed vs granted tier, last challenge measurement, rolling evidence score), publishable as is.
CREATE TABLE IF NOT EXISTS hardware_verifications (
  agent_id TEXT PRIMARY KEY,
  record_json JSONB NOT NULL,
  updated_at_ms BIGINT NOT NULL
);
-- Usage (src/economy/usage.ts): one record per settled request, for the usage page.
CREATE TABLE IF NOT EXISTS usage_records (
  usage_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  at_ms BIGINT NOT NULL,
  record_json JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_records_account_at ON usage_records (account_id, at_ms);
-- Reserved capacity leases (src/economy/reservations.ts): one JSON record per lease.
CREATE TABLE IF NOT EXISTS compute_reservations (
  reservation_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  record_json JSONB NOT NULL,
  updated_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS coordinator_fee_events (
  event_id TEXT PRIMARY KEY,
  coordinator_id TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  fee_wallet_account_id TEXT NOT NULL,
  fee_sats BIGINT NOT NULL,
  created_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS treasury_policies (
  policy_id TEXT PRIMARY KEY,
  treasury_account_id TEXT NOT NULL,
  multisig_descriptor TEXT NOT NULL,
  quorum_threshold INT NOT NULL,
  total_custodians INT NOT NULL,
  approved_coordinator_ids_json JSONB NOT NULL,
  key_rotation_days INT NOT NULL,
  status TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS key_custody_events (
  event_id TEXT PRIMARY KEY,
  policy_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  details TEXT NOT NULL,
  signature TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS compute_contribution_reports (
  report_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  source_agent_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  resource_class TEXT NOT NULL,
  cpu_seconds DOUBLE PRECISION NOT NULL,
  gpu_seconds DOUBLE PRECISION NOT NULL,
  quality_score DOUBLE PRECISION NOT NULL,
  reliability_score DOUBLE PRECISION NOT NULL,
  weighted_contribution DOUBLE PRECISION NOT NULL,
  timestamp_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS issuance_epochs (
  issuance_epoch_id TEXT PRIMARY KEY,
  coordinator_id TEXT NOT NULL,
  window_start_ms BIGINT NOT NULL,
  window_end_ms BIGINT NOT NULL,
  load_index DOUBLE PRECISION NOT NULL,
  daily_pool_tokens DOUBLE PRECISION NOT NULL,
  hourly_tokens DOUBLE PRECISION NOT NULL,
  total_weighted_contribution DOUBLE PRECISION NOT NULL,
  contribution_count INT NOT NULL,
  finalized BOOLEAN NOT NULL,
  created_at_ms BIGINT NOT NULL
);

-- One epoch per window across seeds: the id is derived from window_end_ms; this index serves the
-- read-side dedupe of rows written before that (two seeds, two random-id series).
CREATE INDEX IF NOT EXISTS idx_issuance_epochs_window_end ON issuance_epochs (window_end_ms);

CREATE TABLE IF NOT EXISTS issuance_allocations (
  allocation_id TEXT PRIMARY KEY,
  issuance_epoch_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  weighted_contribution DOUBLE PRECISION NOT NULL,
  allocation_share DOUBLE PRECISION NOT NULL,
  issued_tokens DOUBLE PRECISION NOT NULL,
  created_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS quorum_ledger_records (
  record_id TEXT PRIMARY KEY,
  record_type TEXT NOT NULL,
  epoch_id TEXT NOT NULL,
  coordinator_id TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  signature TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS bitcoin_anchor_records (
  anchor_id TEXT PRIMARY KEY,
  epoch_id TEXT NOT NULL,
  checkpoint_hash TEXT NOT NULL,
  anchor_network TEXT NOT NULL,
  tx_ref TEXT NOT NULL,
  status TEXT NOT NULL,
  anchored_at_ms BIGINT,
  created_at_ms BIGINT NOT NULL
);
-- #46: real anchoring (txid, confirmation depth, block for reorg detection).
ALTER TABLE bitcoin_anchor_records ADD COLUMN IF NOT EXISTS confirmations INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bitcoin_anchor_records ADD COLUMN IF NOT EXISTS block_hash TEXT;
ALTER TABLE bitcoin_anchor_records ADD COLUMN IF NOT EXISTS block_height INTEGER;
ALTER TABLE bitcoin_anchor_records ADD COLUMN IF NOT EXISTS last_checked_at_ms BIGINT;
-- #103: reconciliation attempts for broadcasting / stuck rows.
ALTER TABLE bitcoin_anchor_records ADD COLUMN IF NOT EXISTS reconcile_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bitcoin_anchor_records ADD COLUMN IF NOT EXISTS abandoned_at_ms BIGINT;
-- #46: which provider broadcast the row; 'mock' rows are reported as simulated. NULL on older rows.
ALTER TABLE bitcoin_anchor_records ADD COLUMN IF NOT EXISTS anchor_provider TEXT;
CREATE INDEX IF NOT EXISTS idx_anchor_records_status ON bitcoin_anchor_records (status);
-- #101: the epoch-anchor guard looks anchors up by epoch id and by checkpoint hash.
CREATE INDEX IF NOT EXISTS idx_anchor_records_epoch ON bitcoin_anchor_records (epoch_id, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_anchor_records_checkpoint ON bitcoin_anchor_records (checkpoint_hash, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS issuance_payout_events (
  payout_event_id TEXT PRIMARY KEY,
  issuance_epoch_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  payout_type TEXT NOT NULL,
  tokens DOUBLE PRECISION NOT NULL,
  source_intent_id TEXT,
  created_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS rollout_policies (
  rollout_id TEXT PRIMARY KEY,
  model_id TEXT NOT NULL,
  target_provider TEXT NOT NULL,
  stage TEXT NOT NULL,
  canary_percent INT NOT NULL DEFAULT 10,
  batch_size INT NOT NULL DEFAULT 5,
  batch_interval_ms BIGINT NOT NULL DEFAULT 60000,
  health_check_required BOOLEAN NOT NULL DEFAULT true,
  auto_promote BOOLEAN NOT NULL DEFAULT false,
  rollback_on_failure_percent INT NOT NULL DEFAULT 30,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_rollout_states (
  rollout_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  status TEXT NOT NULL,
  model_version TEXT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  error TEXT,
  PRIMARY KEY (rollout_id, agent_id)
);

-- Performance indexes for hot-path queries
CREATE INDEX IF NOT EXISTS idx_stats_ledger_issued_at ON stats_ledger_records (issued_at_ms ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_stats_ledger_issued_at_desc ON stats_ledger_records (issued_at_ms DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_stats_ledger_checkpoint ON stats_ledger_records (checkpoint_hash, event_type) WHERE checkpoint_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stats_ledger_event_type ON stats_ledger_records (event_type, issued_at_ms DESC) WHERE event_type = 'stats_checkpoint_commit';
-- Checkpoint targets: the newest work record at or before a boundary (signature/commit rows excluded).
CREATE INDEX IF NOT EXISTS idx_stats_ledger_data_issued_at ON stats_ledger_records (issued_at_ms DESC, id DESC)
  WHERE event_type NOT IN ('stats_checkpoint_signature', 'stats_checkpoint_commit');
CREATE INDEX IF NOT EXISTS idx_credit_transactions_account ON credit_transactions (account_id, timestamp_ms DESC);
-- #41: persistent dedupe for /credits/ble-sync
CREATE TABLE IF NOT EXISTS ble_synced_tx (
  tx_id TEXT PRIMARY KEY,
  requester_account_id TEXT NOT NULL,
  provider_account_id TEXT NOT NULL,
  credits NUMERIC NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- #108: credit amounts are exact NUMERIC(30,6). Float rows are rounded to 6 places, which removes
-- binary artefacts like 0.30000000000000004. Runs only while the column is not yet NUMERIC(30,6),
-- under the schema lock above. Takes an ACCESS EXCLUSIVE lock and rewrites the table; a view on
-- the column makes it fail (none ship with EdgeCoder). See docs/database-migrations.md.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'credit_transactions'
               AND column_name = 'credits'
               AND (data_type <> 'numeric' OR numeric_precision IS DISTINCT FROM 30 OR numeric_scale IS DISTINCT FROM 6)) THEN
    ALTER TABLE credit_transactions ALTER COLUMN credits TYPE NUMERIC(30, 6) USING round(credits::numeric, 6);
  END IF;
END $$;
-- #153: payment_intents.quoted_credits to NUMERIC(30,6), same rules as credit_transactions.credits.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'payment_intents'
               AND column_name = 'quoted_credits'
               AND (data_type <> 'numeric' OR numeric_precision IS DISTINCT FROM 30 OR numeric_scale IS DISTINCT FROM 6)) THEN
    ALTER TABLE payment_intents ALTER COLUMN quoted_credits TYPE NUMERIC(30, 6) USING round(quoted_credits::numeric, 6);
  END IF;
END $$;
-- #153: coordinator_earnings_projection.total_credits to NUMERIC(30,6), same rules again. The sum is
-- accumulated in SQL (incrementCoordinatorEarningsProjection), so a float column collects rounding error.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'coordinator_earnings_projection'
               AND column_name = 'total_credits'
               AND (data_type <> 'numeric' OR numeric_precision IS DISTINCT FROM 30 OR numeric_scale IS DISTINCT FROM 6)) THEN
    ALTER TABLE coordinator_earnings_projection ALTER COLUMN total_credits TYPE NUMERIC(30, 6) USING round(total_credits::numeric, 6);
  END IF;
END $$;
-- #42: payment hash proof per intent (additive migration)
ALTER TABLE payment_intents ADD COLUMN IF NOT EXISTS payment_hash TEXT;
-- Sats value locked on credit rows (earn: payable msat at accrual, at the market/oracle rate of that moment).
ALTER TABLE credit_transactions ADD COLUMN IF NOT EXISTS msat BIGINT;
-- Plans (docs/plans-design.md, src/db/plan-ledger.ts): the kind of cSats a row moves. 'plan': a plan
-- period's allowance (spent first, expires at expires_at_ms on its grant rows); 'bought': everything
-- else (top-ups, earnings, refunds), never expires. Existing rows are all 'bought'. A constant default
-- adds the column without rewriting the table (Postgres 11+). See docs/database-migrations.md.
ALTER TABLE credit_transactions ADD COLUMN IF NOT EXISTS bucket TEXT NOT NULL DEFAULT 'bought';
ALTER TABLE credit_transactions ADD COLUMN IF NOT EXISTS expires_at_ms BIGINT;
CREATE INDEX IF NOT EXISTS idx_credit_tx_plan ON credit_transactions (account_id) WHERE bucket = 'plan';
-- Unique indexes are created only when no duplicate rows exist, so migrate() can never
-- fail on legacy data; otherwise a WARNING is logged and the duplicates must be cleaned up.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'idx_payment_intents_payment_hash') THEN
    IF EXISTS (SELECT payment_hash FROM payment_intents WHERE payment_hash IS NOT NULL
               GROUP BY payment_hash HAVING COUNT(*) > 1) THEN
      RAISE WARNING 'idx_payment_intents_payment_hash not created: duplicate payment_hash rows exist';
    ELSE
      CREATE UNIQUE INDEX idx_payment_intents_payment_hash ON payment_intents (payment_hash) WHERE payment_hash IS NOT NULL;
    END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'idx_credit_tx_credit_purchase_once') THEN
    IF EXISTS (SELECT reason FROM credit_transactions WHERE reason LIKE 'credit_purchase:%'
               GROUP BY reason HAVING COUNT(*) > 1) THEN
      RAISE WARNING 'idx_credit_tx_credit_purchase_once not created: duplicate credit_purchase rows exist';
    ELSE
      CREATE UNIQUE INDEX idx_credit_tx_credit_purchase_once ON credit_transactions (reason) WHERE reason LIKE 'credit_purchase:%';
    END IF;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_ledger_records_issued_at ON ledger_records (issued_at_ms ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_blacklist_events_agent ON blacklist_events (agent_id, timestamp_ms DESC);
CREATE INDEX IF NOT EXISTS idx_queue_tasks_status ON queue_tasks (project_id, priority DESC, created_at_ms ASC);
-- #99: claim attempts survive a coordinator restart (the retry cap is not reset), and agents whose
-- lease on a subtask expired stay recorded so their late results are rejected on any coordinator
-- sharing this database. Rows for a subtask are removed once its result is recorded.
ALTER TABLE queue_tasks ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS queue_expired_holders (
  subtask_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  expired_at_ms BIGINT NOT NULL,
  PRIMARY KEY (subtask_id, agent_id)
);
-- Signed work receipts (architecture step 2): replicated between coordinators, batched into
-- Merkle epochs whose roots are anchored on Bitcoin. receipt_json keeps the full signed
-- receipt (PEM keys and both signatures); the columns are for indexing.
CREATE TABLE IF NOT EXISTS work_receipts (
  receipt_id TEXT PRIMARY KEY,
  seq BIGSERIAL,
  task_id TEXT NOT NULL,
  subtask_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  coordinator_id TEXT NOT NULL,
  compute_class TEXT NOT NULL,
  credits DOUBLE PRECISION NOT NULL,
  msat BIGINT NOT NULL,
  msat_per_credit BIGINT NOT NULL,
  started_at_ms BIGINT NOT NULL,
  finished_at_ms BIGINT NOT NULL,
  result_hash TEXT NOT NULL,
  receipt_json JSONB NOT NULL,
  epoch_id TEXT,
  stored_at_ms BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_work_receipts_seq ON work_receipts (seq);
CREATE INDEX IF NOT EXISTS idx_work_receipts_open ON work_receipts (coordinator_id, finished_at_ms) WHERE epoch_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_work_receipts_epoch ON work_receipts (epoch_id);
CREATE TABLE IF NOT EXISTS receipt_epochs (
  epoch_id TEXT PRIMARY KEY,
  coordinator_id TEXT NOT NULL,
  from_ms BIGINT NOT NULL,
  to_ms BIGINT NOT NULL,
  count INTEGER NOT NULL,
  merkle_root TEXT NOT NULL,
  previous_root TEXT,
  signature TEXT NOT NULL,
  closed_at_ms BIGINT NOT NULL,
  anchor_tx_ref TEXT,
  anchor_network TEXT
);
CREATE INDEX IF NOT EXISTS idx_receipt_epochs_coordinator ON receipt_epochs (coordinator_id, to_ms DESC, closed_at_ms DESC);

-- Signed agent request nonces (replay protection), shared by every coordinator on this database.
-- The primary key is the atomic replay check; rows are pruned after expires_at_ms.
CREATE TABLE IF NOT EXISTS request_nonces (
  nonce TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  expires_at_ms BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_request_nonces_expiry ON request_nonces (expires_at_ms);

-- LNURL callback pins (src/economy/lnurl-callback-pin.ts): the callback origin a payout
-- destination resolved to on first use. changed_origin is set while a different origin waits for
-- the owner's emailed-code confirmation; notified_at_ms makes the owner notification one-shot.
CREATE TABLE IF NOT EXISTS payout_callback_pins (
  account_id TEXT NOT NULL,
  destination TEXT NOT NULL,
  callback_origin TEXT NOT NULL,
  pinned_at_ms BIGINT NOT NULL,
  changed_origin TEXT,
  changed_at_ms BIGINT,
  notified_at_ms BIGINT,
  PRIMARY KEY (account_id, destination)
);
-- #115: one periodic ledger reconciliation per window across coordinators sharing this database
-- (the first to claim a window runs it and alerts; the others skip). Read-only audit trail.
CREATE TABLE IF NOT EXISTS ledger_verifications (
  window_start_ms BIGINT PRIMARY KEY,
  coordinator_id TEXT NOT NULL,
  started_at_ms BIGINT NOT NULL,
  finished_at_ms BIGINT,
  ok BOOLEAN,
  mismatches INT,
  summary_json JSONB
);

-- Result verification (#105, #162; src/swarm/verification.ts). Reputation is per reward account
-- and shared by every coordinator on this database: updates are atomic deltas, clamped to [0, 1].
CREATE TABLE IF NOT EXISTS verification_reputation (
  account_id TEXT PRIMARY KEY,
  reputation DOUBLE PRECISION NOT NULL,
  updated_at_ms BIGINT NOT NULL
);
-- Results held for verification. Each row belongs to the coordinator that holds it (its queue has
-- the replicas); only that coordinator writes it or restores it after a restart.
CREATE TABLE IF NOT EXISTS pending_verifications (
  original_subtask_id TEXT PRIMARY KEY,
  coordinator_id TEXT NOT NULL,
  state_json JSONB NOT NULL,
  started_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_verifications_coordinator ON pending_verifications (coordinator_id, started_at_ms);
-- Stress finding 2: what a task's requester set aside is billed by the coordinator that took the
-- submit. Kept until the task settles (its unused reserve refunded), so a restart can resume the
-- task's queued subtasks or refund it, instead of keeping the reserve forever. Amounts are not
-- stored here: reserve, work paid and refund are read back from credit_transactions.
CREATE TABLE IF NOT EXISTS task_billing (
  task_id TEXT PRIMARY KEY,
  coordinator_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  per_subtask_reserve_msat BIGINT NOT NULL,
  subtask_ids JSONB,
  created_at_ms BIGINT NOT NULL,
  settled_at_ms BIGINT
);
CREATE INDEX IF NOT EXISTS idx_task_billing_open ON task_billing (coordinator_id) WHERE settled_at_ms IS NULL;

-- Ledger service (src/ledger-service, phase 4): outside coordinators bill network calls through the
-- seeds. One row per task an outside coordinator reserved for: who reserved it (peer_id, also the
-- task_billing coordinator_id), how much in all (reserve plus top-ups, msat), the most its cost may
-- reach with the overflow past the reserve, and when it was closed (refunded and settled).
CREATE TABLE IF NOT EXISTS ledger_service_tasks (
  task_id TEXT PRIMARY KEY,
  peer_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  reserved_msat BIGINT NOT NULL DEFAULT 0,
  overflow_cap_msat BIGINT NOT NULL DEFAULT 0,
  created_at_ms BIGINT NOT NULL,
  closed_at_ms BIGINT
);
CREATE INDEX IF NOT EXISTS idx_ledger_service_tasks_open ON ledger_service_tasks (peer_id) WHERE closed_at_ms IS NULL;
CREATE INDEX IF NOT EXISTS idx_ledger_service_tasks_recent ON ledger_service_tasks (peer_id, created_at_ms);
-- Per outside coordinator: billing suspended here (an anomaly, or the operator's admin call) and the
-- refused calls counted toward the dispute limit. Not money: kept across a ledger network reset.
CREATE TABLE IF NOT EXISTS ledger_service_members (
  peer_id TEXT PRIMARY KEY,
  suspended_at_ms BIGINT,
  suspended_reason TEXT,
  disputes INT NOT NULL DEFAULT 0,
  disputes_since_ms BIGINT,
  updated_at_ms BIGINT NOT NULL
);
-- Single-use nonces of ledger service requests and of the portal signatures they carry, shared by
-- every seed on this database.
CREATE TABLE IF NOT EXISTS ledger_service_nonces (
  nonce_key TEXT PRIMARY KEY,
  expires_at_ms BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_service_nonces_expiry ON ledger_service_nonces (expires_at_ms);

-- The Bitcoin network this database's ledger belongs to (src/db/ledger-network.ts). One row, written
-- by the first coordinator start that checks it (assertLedgerNetwork); a coordinator configured for
-- another network refuses to start. Changed only by scripts/ledger-reset-network.ts, which wipes
-- the money rows in the same transaction, so regtest balances can never become mainnet sats.
CREATE TABLE IF NOT EXISTS ledger_network (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  network TEXT NOT NULL,
  recorded_at_ms BIGINT NOT NULL,
  recorded_by TEXT NOT NULL
);

-- On-chain Bitcoin (src/economy/onchain*.ts, src/db/onchain-store.ts). Deposit addresses come from
-- the coordinator's LND wallet; a deposit is keyed by txid:vout so it is credited at most once.
CREATE TABLE IF NOT EXISTS onchain_deposit_addresses (
  address TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  network TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  used_at_ms BIGINT
);
CREATE INDEX IF NOT EXISTS idx_onchain_deposit_addresses_account ON onchain_deposit_addresses (account_id, created_at_ms DESC);
CREATE TABLE IF NOT EXISTS onchain_deposits (
  txid TEXT NOT NULL,
  vout INT NOT NULL,
  account_id TEXT NOT NULL,
  address TEXT NOT NULL,
  amount_sats BIGINT NOT NULL,
  confirmations INT NOT NULL DEFAULT 0,
  block_height INT NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  detail TEXT,
  first_seen_at_ms BIGINT NOT NULL,
  last_seen_at_ms BIGINT NOT NULL,
  credited_at_ms BIGINT,
  PRIMARY KEY (txid, vout)
);
CREATE INDEX IF NOT EXISTS idx_onchain_deposits_account ON onchain_deposits (account_id, first_seen_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_onchain_deposits_open ON onchain_deposits (status) WHERE status <> 'credited';
-- Where an account's on-chain payouts go (a bc1/tb1/bcrt1 address from the user's own wallet).
CREATE TABLE IF NOT EXISTS onchain_payout_destinations (
  account_id TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  network TEXT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);
-- One row per SendMany batch, written before the transaction is sent (state machine in onchain-payouts.ts).
CREATE TABLE IF NOT EXISTS onchain_payout_batches (
  batch_id TEXT PRIMARY KEY,
  coordinator_id TEXT NOT NULL,
  state TEXT NOT NULL,
  fee_rate_sat_vb INT NOT NULL,
  fee_payer TEXT NOT NULL,
  label TEXT NOT NULL UNIQUE,
  outputs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  txid TEXT,
  total_fee_sats BIGINT,
  confirmations INT NOT NULL DEFAULT 0,
  error TEXT,
  created_at_ms BIGINT NOT NULL,
  send_attempted_at_ms BIGINT,
  broadcast_at_ms BIGINT,
  confirmed_at_ms BIGINT
);
CREATE INDEX IF NOT EXISTS idx_onchain_batches_state ON onchain_payout_batches (state, created_at_ms DESC);
`;

/** See PostgresStore.invalidateServerSeedWallets. A Lightning wallet row holding an on-chain address is the same flow's output. */
export const INVALIDATE_SERVER_SEED_WALLETS_SQL = `UPDATE wallet_accounts
  SET legacy_payout_address = payout_address, payout_address = NULL, encrypted_secret_ref = NULL, payout_invalidated_at_ms = $1
  WHERE encrypted_secret_ref LIKE 'seed-sha256:%'
     OR (wallet_type = 'lightning' AND payout_address ~* '^(bc1|tb1|bcrt1)[a-z0-9]+$')`;

export type ReserveTaskBillingResult = { billing: "inserted" | "same" | "conflict" | "none"; debit: "applied" | "insufficient" | "duplicate" | "skipped"; balance: number };

/** Caps on one outside coordinator's reserves through the ledger service (src/ledger-service). */
export interface LedgerServiceCaps {
  /** Open (not yet closed) reserves at once. */
  maxOpenReserves: number;
  /** msat held in open reserves at once. */
  maxOpenReserveMsat: number;
  /** msat reserved over the last hour. */
  maxReserveMsatPerHour: number;
}

export type LedgerServiceReserveOutcome =
  | { status: "applied"; billing: "inserted" | "same"; balance: number }
  | { status: "conflict" | "duplicate" | "closed" }
  | { status: "insufficient"; balance: number }
  | { status: "suspended"; reason: string }
  | { status: "over_cap"; cap: keyof LedgerServiceCaps; limit: number; value: number };

export type LedgerServiceSettleOutcome =
  | { status: "settled"; coveredMsat: number; reservedMsat: number; paidBeforeMsat: number }
  | { status: "duplicate" }
  | { status: "refused"; error: "task_not_found" | "not_your_task" | "task_closed" | "over_reserve" | "over_overflow_cap" | "nothing_to_pay"; detail?: Record<string, unknown> };

/** Thrown inside a settle transaction to roll it back with a reason (persistContributionWithOverflow precheck). */
export class LedgerSettleRefusal extends Error {
  constructor(readonly error: Extract<LedgerServiceSettleOutcome, { status: "refused" }>["error"], readonly detail?: Record<string, unknown>) {
    super(`ledger_settle_refused: ${error}`);
    this.name = "LedgerSettleRefusal";
  }
}

/**
 * Per task (one or many): reserved (the billing row's own account and kind), paid out for its work
 * (compute_contribution, network_fee:<task> and routing_fee:<task> earns) and refunded (its one
 * refund row). Shared by taskLedgerTotals and the ledger service's settle and refund.
 */
async function taskTotalsOn(
  q: { query: (sql: string, args?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> },
  tasks: Array<{ taskId: string; refundTxId: string; accountId: string; kind: string }>
): Promise<Map<string, { reservedMsat: number; paidMsat: number; refundedMsat: number }>> {
  const out = new Map<string, { reservedMsat: number; paidMsat: number; refundedMsat: number }>();
  if (tasks.length === 0) return out;
  for (const t of tasks) out.set(t.taskId, { reservedMsat: 0, paidMsat: 0, refundedMsat: 0 });
  const r = await q.query(
    `WITH t(task_id, account_id, reserve_reason) AS (SELECT * FROM unnest($1::text[], $2::text[], $3::text[]))
     SELECT t.task_id,
            COALESCE(SUM(c.credits) FILTER (WHERE c.tx_type = 'spend' AND c.account_id = t.account_id AND c.reason = t.reserve_reason), 0)::text AS reserved,
            COALESCE(SUM(c.credits) FILTER (WHERE c.tx_type = 'earn' AND (c.reason = 'compute_contribution' OR c.reason = 'network_fee:' || t.task_id OR c.reason = 'routing_fee:' || t.task_id)), 0)::text AS paid
       FROM t JOIN credit_transactions c ON c.related_task_id = t.task_id GROUP BY t.task_id`,
    [tasks.map((t) => t.taskId), tasks.map((t) => t.accountId), tasks.map((t) => reserveReasonForKind(t.kind))]
  );
  for (const row of r.rows) {
    const e = out.get(String(row.task_id));
    if (e) {
      e.reservedMsat = Math.round(Number(row.reserved) * 1000);
      e.paidMsat = Math.round(Number(row.paid) * 1000);
    }
  }
  const refunds = await q.query(`SELECT tx_id, account_id, credits::text AS credits FROM credit_transactions WHERE tx_id = ANY($1::text[]) AND tx_type = 'earn'`, [tasks.map((t) => t.refundTxId)]);
  const byTx = new Map(tasks.map((t) => [t.refundTxId, t]));
  for (const row of refunds.rows) {
    const t = byTx.get(String(row.tx_id));
    if (!t || t.accountId !== row.account_id) continue;
    const e = out.get(t.taskId);
    if (e) e.refundedMsat += Math.round(Number(row.credits) * 1000);
  }
  return out;
}

/** Balance and "enough to cover $2" computed in SQL on NUMERIC, so no float comparison (#108). */
const BALANCE_CHECK_SQL = `SELECT COALESCE(SUM(CASE WHEN tx_type = 'spend' THEN -credits ELSE credits END), 0) AS balance,
         COALESCE(SUM(CASE WHEN tx_type = 'spend' THEN -credits ELSE credits END), 0) >= round($2::numeric, 6) AS enough
         FROM credit_transactions WHERE account_id = $1`;

const ANCHOR_COLUMNS =
  "anchor_id, epoch_id, checkpoint_hash, anchor_network, tx_ref, status, anchored_at_ms, created_at_ms, confirmations, block_hash, block_height, last_checked_at_ms, reconcile_attempts, abandoned_at_ms, anchor_provider";

export class PostgresStore {
  /** `dataCodec` encrypts queue payloads and outputs at rest (src/db/queue-data-codec.ts). */
  constructor(private readonly pool: Pool, private readonly dataCodec: QueueDataCodec = QueueDataCodec.disabled()) {}

  static fromEnv(): PostgresStore | null {
    const url = process.env.DATABASE_URL;
    if (!url) return null;
    return new PostgresStore(createPgPool(url, "coordinator"), QueueDataCodec.fromEnv());
  }

  async migrate(): Promise<void> {
    await this.pool.query(SCHEMA_SQL);
    await this.invalidateServerSeedWallets();
  }

  /**
   * Retire payout addresses the portal derived from seeds it generated itself (the removed
   * wallet onboarding flow registered them with a `seed-sha256:` secret ref). Nobody holds those
   * keys, so the address moves to legacy_payout_address and payout_address becomes NULL:
   * listAutoPayoutAccounts skips the account and its earnings stay payable until the user sets a
   * destination. Ledger and payout rows are untouched. Idempotent (the ref is cleared).
   */
  async invalidateServerSeedWallets(nowMs = Date.now()): Promise<number> {
    const r = await this.pool.query(INVALIDATE_SERVER_SEED_WALLETS_SQL, [nowMs]);
    return Number(r.rowCount ?? 0);
  }

  /** Work receipts and Merkle epochs (src/receipts) on the same pool. */
  receiptStore(): PostgresReceiptStore {
    return new PostgresReceiptStore(this.pool);
  }

  /** Request-signing nonces (src/security/nonce-verifier.ts) on the same pool. */
  nonceStore(): PostgresNonceStore {
    return new PostgresNonceStore(this.pool);
  }

  /** A store defined in another module on this pool (src/db/onchain-store.ts), without an import cycle. */
  withPool<T>(make: (pool: Pool) => T): T {
    return make(this.pool);
  }

  /** Restricted-model call log (src/db/restricted-call-store.ts) on the same pool. */
  restrictedCallStore(): PostgresRestrictedCallStore {
    return new PostgresRestrictedCallStore(this.pool);
  }

  /** LNURL callback pins (src/economy/lnurl-callback-pin.ts) on the same pool. */
  callbackPinStore(): PostgresCallbackPinStore {
    return new PostgresCallbackPinStore(this.pool);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async persistSubtask(subtask: Subtask): Promise<void> {
    await this.pool.query(
      `INSERT INTO queue_tasks (
         subtask_id, task_id, payload_json, project_id, tenant_id, resource_class, priority, created_at_ms
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (subtask_id) DO UPDATE SET payload_json = EXCLUDED.payload_json`,
      [
        subtask.id,
        subtask.taskId,
        this.dataCodec.encodeJson(subtask, `queue_tasks:${subtask.id}`),
        subtask.projectMeta.projectId,
        subtask.projectMeta.tenantId ?? null,
        subtask.projectMeta.resourceClass,
        subtask.projectMeta.priority,
        Date.now()
      ]
    );
  }

  /**
   * #99: record a claim with its attempt number. GREATEST keeps a concurrent write from moving the
   * count backwards. A re-claim by an agent whose earlier lease expired clears its expired mark.
   */
  async markSubtaskClaimed(subtaskId: string, agentId: string, claimedAtMs: number, attempts?: number): Promise<void> {
    await this.pool.query(
      `WITH upd AS (
         UPDATE queue_tasks
            SET claimed_by = $2, claimed_at_ms = $3, attempts = GREATEST(attempts, COALESCE($4::int, attempts + 1))
          WHERE subtask_id = $1
          RETURNING subtask_id
       )
       DELETE FROM queue_expired_holders WHERE subtask_id = $1 AND agent_id = $2`,
      [subtaskId, agentId, claimedAtMs, attempts ?? null]
    );
  }

  /**
   * #99: a claim ended without a result. With `expiredHolder` the lease expired and that agent is
   * recorded (late results from it are rejected); without it the coordinator handed the claim back
   * and `attempts` is the decremented count.
   */
  async markSubtaskReleased(subtaskId: string, attempts: number, expiredHolder?: { agentId: string; atMs: number }): Promise<void> {
    await this.pool.query(
      `WITH upd AS (
         UPDATE queue_tasks SET claimed_by = NULL, claimed_at_ms = NULL, attempts = $2 WHERE subtask_id = $1
         RETURNING subtask_id
       )
       INSERT INTO queue_expired_holders (subtask_id, agent_id, expired_at_ms)
       SELECT $1, $3::text, $4::bigint WHERE $3::text IS NOT NULL
       ON CONFLICT (subtask_id, agent_id) DO UPDATE SET expired_at_ms = EXCLUDED.expired_at_ms`,
      [subtaskId, attempts, expiredHolder?.agentId ?? null, expiredHolder?.atMs ?? null]
    );
  }

  /** #99: persisted attempts and expired holders for a subtask (zero/empty when unknown). */
  async getSubtaskLeaseState(subtaskId: string): Promise<{ attempts: number; expiredHolders: string[] }> {
    const r = await this.pool.query(
      `SELECT COALESCE((SELECT attempts FROM queue_tasks WHERE subtask_id = $1), 0) AS attempts,
              COALESCE((SELECT array_agg(agent_id) FROM queue_expired_holders WHERE subtask_id = $1), '{}') AS holders`,
      [subtaskId]
    );
    return { attempts: Number(r.rows[0]?.attempts ?? 0), expiredHolders: r.rows[0]?.holders ?? [] };
  }

  /** #99: true when `agentId`'s lease on `subtaskId` expired (recorded by any coordinator on this database). */
  async isExpiredLeaseHolder(subtaskId: string, agentId: string): Promise<boolean> {
    const r = await this.pool.query(
      `SELECT 1 FROM queue_expired_holders WHERE subtask_id = $1 AND agent_id = $2`,
      [subtaskId, agentId]
    );
    return (r.rowCount ?? 0) > 0;
  }

  async persistResult(result: SubtaskResult): Promise<void> {
    await this.pool.query(
      `WITH cleared AS (DELETE FROM queue_expired_holders WHERE subtask_id = $1)
       INSERT INTO queue_results (
         subtask_id, task_id, agent_id, ok, output, error, duration_ms, report_nonce, report_signature, created_at_ms
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (subtask_id) DO UPDATE SET
         ok = EXCLUDED.ok,
         output = EXCLUDED.output,
         error = EXCLUDED.error,
         duration_ms = EXCLUDED.duration_ms,
         report_nonce = EXCLUDED.report_nonce,
         report_signature = EXCLUDED.report_signature`,
      [
        result.subtaskId,
        result.taskId,
        result.agentId,
        result.ok,
        this.dataCodec.encodeText(result.output, `queue_results:${result.subtaskId}`),
        result.error ?? null,
        result.durationMs,
        result.reportNonce ?? null,
        result.reportSignature ?? null,
        Date.now()
      ]
    );
  }

  async persistLedgerRecord(record: QueueEventRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO ledger_records (
         id, event_type, task_id, subtask_id, actor_id, sequence, issued_at_ms, prev_hash, hash, signature
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (id) DO NOTHING`,
      [
        record.id,
        record.eventType,
        record.taskId,
        record.subtaskId ?? null,
        record.actorId,
        record.sequence,
        record.issuedAtMs,
        record.prevHash,
        record.hash,
        record.signature
      ]
    );
  }

  /**
   * Returns true only when this call stored the row. A record already present (same id or hash:
   * written by another coordinator on this database, or re-ingested by sync) returns false, so
   * callers apply its projections exactly once.
   */
  async persistStatsLedgerRecord(record: QueueEventRecord): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO stats_ledger_records (
         id, event_type, task_id, subtask_id, actor_id, sequence, issued_at_ms, prev_hash,
         coordinator_id, checkpoint_height, checkpoint_hash, payload_json, hash, signature, ingested_at_ms
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT DO NOTHING`,
      [
        record.id,
        record.eventType,
        record.taskId,
        record.subtaskId ?? null,
        record.actorId,
        record.sequence,
        record.issuedAtMs,
        record.prevHash,
        record.coordinatorId ?? null,
        record.checkpointHeight ?? null,
        record.checkpointHash ?? null,
        record.payloadJson ? JSON.parse(record.payloadJson) : null,
        record.hash,
        record.signature,
        Date.now()
      ]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async listStatsLedgerRecords(limit = 1000): Promise<QueueEventRecord[]> {
    const result = await this.pool.query(
      `SELECT
         id, event_type, task_id, subtask_id, actor_id, sequence, issued_at_ms, prev_hash,
         coordinator_id, checkpoint_height, checkpoint_hash, payload_json, hash, signature
       FROM stats_ledger_records
       ORDER BY issued_at_ms ASC, id ASC
       LIMIT $1`,
      [Math.max(1, Math.min(5000, limit))]
    );
    return result.rows.map((row) => ({
      id: row.id,
      eventType: row.event_type,
      taskId: row.task_id,
      subtaskId: row.subtask_id ?? undefined,
      actorId: row.actor_id,
      sequence: Number(row.sequence),
      issuedAtMs: Number(row.issued_at_ms),
      prevHash: row.prev_hash,
      coordinatorId: row.coordinator_id ?? undefined,
      checkpointHeight: row.checkpoint_height ? Number(row.checkpoint_height) : undefined,
      checkpointHash: row.checkpoint_hash ?? undefined,
      payloadJson: row.payload_json ? JSON.stringify(row.payload_json) : undefined,
      hash: row.hash,
      signature: row.signature
    }));
  }

  async checkpointSignatureStatus(checkpointHash: string): Promise<{ hasCommit: boolean; signers: string[] }> {
    const result = await this.pool.query(
      `SELECT event_type, COALESCE(coordinator_id, actor_id) AS signer
       FROM stats_ledger_records
       WHERE checkpoint_hash = $1
         AND event_type IN ('stats_checkpoint_commit', 'stats_checkpoint_signature')`,
      [checkpointHash]
    );
    let hasCommit = false;
    const signers = new Set<string>();
    for (const row of result.rows) {
      if (row.event_type === "stats_checkpoint_commit") hasCommit = true;
      if (row.event_type === "stats_checkpoint_signature") signers.add(row.signer);
    }
    return { hasCommit, signers: [...signers] };
  }

  async latestStatsCheckpoint(): Promise<{ hash: string; height: number | null; issuedAtMs: number } | null> {
    const result = await this.pool.query(
      `SELECT checkpoint_hash, checkpoint_height, issued_at_ms
       FROM stats_ledger_records
       WHERE event_type = 'stats_checkpoint_commit' AND checkpoint_hash IS NOT NULL
       ORDER BY issued_at_ms DESC, id DESC
       LIMIT 1`
    );
    if (!result.rows[0]) return null;
    return {
      hash: result.rows[0].checkpoint_hash,
      height: result.rows[0].checkpoint_height ? Number(result.rows[0].checkpoint_height) : null,
      issuedAtMs: Number(result.rows[0].issued_at_ms),
    };
  }

  async listStatsLedgerSince(sinceIssuedAtMs: number, limit = 1000): Promise<QueueEventRecord[]> {
    const result = await this.pool.query(
      `SELECT
         id, event_type, task_id, subtask_id, actor_id, sequence, issued_at_ms, prev_hash,
         coordinator_id, checkpoint_height, checkpoint_hash, payload_json, hash, signature
       FROM stats_ledger_records
       WHERE issued_at_ms > $1
       ORDER BY issued_at_ms ASC, id ASC
       LIMIT $2`,
      [sinceIssuedAtMs, Math.max(1, Math.min(5000, limit))]
    );
    return result.rows.map((row) => ({
      id: row.id,
      eventType: row.event_type,
      taskId: row.task_id,
      subtaskId: row.subtask_id ?? undefined,
      actorId: row.actor_id,
      sequence: Number(row.sequence),
      issuedAtMs: Number(row.issued_at_ms),
      prevHash: row.prev_hash,
      coordinatorId: row.coordinator_id ?? undefined,
      checkpointHeight: row.checkpoint_height ? Number(row.checkpoint_height) : undefined,
      checkpointHash: row.checkpoint_hash ?? undefined,
      payloadJson: row.payload_json ? JSON.stringify(row.payload_json) : undefined,
      hash: row.hash,
      signature: row.signature
    }));
  }

  /**
   * The checkpoint target for a boundary: the newest work record issued at or before `atOrBeforeMs`.
   * Signature and commit rows are excluded, so signing never moves the target and every
   * coordinator on this database (or with this data synced) picks the same record.
   */
  async latestStatsDataRecordAtOrBefore(atOrBeforeMs: number): Promise<{ hash: string; issuedAtMs: number; height: number } | null> {
    const result = await this.pool.query(
      `SELECT s.hash, s.issued_at_ms, GREATEST(c.reltuples, 0)::BIGINT AS height
       FROM stats_ledger_records s, pg_class c
       WHERE c.oid = 'stats_ledger_records'::regclass
         AND s.event_type NOT IN ('stats_checkpoint_signature', 'stats_checkpoint_commit')
         AND s.issued_at_ms <= $1
       ORDER BY s.issued_at_ms DESC, s.id DESC
       LIMIT 1`,
      [atOrBeforeMs]
    );
    const row = result.rows[0];
    if (!row) return null;
    return { hash: row.hash, issuedAtMs: Number(row.issued_at_ms), height: Number(row.height ?? 0) };
  }

  /**
   * Session advisory lock (blocking) on a dedicated connection: coordinators sharing this database
   * take turns signing, so the second one sees the first one's signature and commits.
   */
  async withStatsCheckpointLock<T>(fn: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock($1, $2)", [STATS_CHECKPOINT_LOCK_NAMESPACE, STATS_CHECKPOINT_LOCK_KEY]);
      try {
        return await fn();
      } finally {
        await client.query("SELECT pg_advisory_unlock($1, $2)", [STATS_CHECKPOINT_LOCK_NAMESPACE, STATS_CHECKPOINT_LOCK_KEY]).catch(() => undefined);
      }
    } finally {
      client.release();
    }
  }

  async latestStatsLedgerHead(): Promise<{
    issuedAtMs: number;
    hash: string;
    count: number;
  } | null> {
    const result = await this.pool.query(
      `SELECT s.issued_at_ms, s.hash, GREATEST(c.reltuples, 0)::BIGINT AS count
       FROM stats_ledger_records s,
            pg_class c
       WHERE c.oid = 'stats_ledger_records'::regclass
       ORDER BY s.issued_at_ms DESC, s.id DESC
       LIMIT 1`
    );
    if (!result.rows[0]) return null;
    return {
      issuedAtMs: Number(result.rows[0].issued_at_ms),
      hash: result.rows[0].hash,
      count: Number(result.rows[0]?.count ?? 0)
    };
  }

  async upsertNodeStatusProjection(input: {
    nodeId: string;
    nodeKind: "agent" | "coordinator";
    ownerEmail?: string;
    emailVerified?: boolean;
    nodeApproved?: boolean;
    active?: boolean;
    sourceIp?: string;
    countryCode?: string;
    vpnDetected?: boolean;
    lastSeenMs?: number;
    updatedAtMs: number;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO node_status_projection (
        node_id, node_kind, owner_email, email_verified, node_approved, active, source_ip, country_code, vpn_detected, last_seen_ms, updated_at_ms
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (node_id) DO UPDATE SET
        node_kind = EXCLUDED.node_kind,
        owner_email = COALESCE(EXCLUDED.owner_email, node_status_projection.owner_email),
        email_verified = COALESCE(EXCLUDED.email_verified, node_status_projection.email_verified),
        node_approved = COALESCE(EXCLUDED.node_approved, node_status_projection.node_approved),
        active = COALESCE(EXCLUDED.active, node_status_projection.active),
        source_ip = COALESCE(EXCLUDED.source_ip, node_status_projection.source_ip),
        country_code = COALESCE(EXCLUDED.country_code, node_status_projection.country_code),
        vpn_detected = COALESCE(EXCLUDED.vpn_detected, node_status_projection.vpn_detected),
        last_seen_ms = COALESCE(EXCLUDED.last_seen_ms, node_status_projection.last_seen_ms),
        updated_at_ms = EXCLUDED.updated_at_ms`,
      [
        input.nodeId,
        input.nodeKind,
        input.ownerEmail ?? null,
        input.emailVerified ?? null,
        input.nodeApproved ?? null,
        input.active ?? null,
        input.sourceIp ?? null,
        input.countryCode ?? null,
        input.vpnDetected ?? null,
        input.lastSeenMs ?? null,
        input.updatedAtMs
      ]
    );
  }

  /** Drops a not-approved node from the status projection (admin dismissed its enrollment request). */
  async deleteUnapprovedNodeStatusProjection(nodeId: string): Promise<number> {
    const result = await this.pool.query(
      "DELETE FROM node_status_projection WHERE node_id = $1 AND node_approved IS NOT TRUE",
      [nodeId]
    );
    return result.rowCount ?? 0;
  }

  /** Drops a node from the status projection whatever its approval (admin removed the machine). */
  async deleteNodeStatusProjection(nodeId: string): Promise<number> {
    const result = await this.pool.query("DELETE FROM node_status_projection WHERE node_id = $1", [nodeId]);
    return result.rowCount ?? 0;
  }

  async listNodeStatusProjection(ownerEmail?: string): Promise<
    Array<{
      nodeId: string;
      nodeKind: string;
      ownerEmail?: string;
      emailVerified?: boolean;
      nodeApproved?: boolean;
      active?: boolean;
      sourceIp?: string;
      countryCode?: string;
      vpnDetected?: boolean;
      lastSeenMs?: number;
      updatedAtMs: number;
    }>
  > {
    const where = ownerEmail ? "WHERE lower(owner_email) = lower($1)" : "";
    const args = ownerEmail ? [ownerEmail] : [];
    const result = await this.pool.query(
      `SELECT
         node_id, node_kind, owner_email, email_verified, node_approved, active,
         source_ip, country_code, vpn_detected, last_seen_ms, updated_at_ms
       FROM node_status_projection
       ${where}
       ORDER BY updated_at_ms DESC`,
      args
    );
    return result.rows.map((row) => ({
      nodeId: row.node_id,
      nodeKind: row.node_kind,
      ownerEmail: row.owner_email ?? undefined,
      emailVerified: row.email_verified === null ? undefined : Boolean(row.email_verified),
      nodeApproved: row.node_approved === null ? undefined : Boolean(row.node_approved),
      active: row.active === null ? undefined : Boolean(row.active),
      sourceIp: row.source_ip ?? undefined,
      countryCode: row.country_code ?? undefined,
      vpnDetected: row.vpn_detected === null ? undefined : Boolean(row.vpn_detected),
      lastSeenMs: row.last_seen_ms ? Number(row.last_seen_ms) : undefined,
      updatedAtMs: Number(row.updated_at_ms)
    }));
  }

  async incrementCoordinatorEarningsProjection(input: {
    accountId: string;
    ownerEmail?: string;
    credits: number;
    taskCountDelta?: number;
    updatedAtMs: number;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO coordinator_earnings_projection (
        account_id, owner_email, total_credits, task_count, updated_at_ms
      ) VALUES ($1,$2,round($3::numeric, 6),$4,$5)
      ON CONFLICT (account_id) DO UPDATE SET
        owner_email = COALESCE(EXCLUDED.owner_email, coordinator_earnings_projection.owner_email),
        total_credits = coordinator_earnings_projection.total_credits + EXCLUDED.total_credits,
        task_count = coordinator_earnings_projection.task_count + EXCLUDED.task_count,
        updated_at_ms = EXCLUDED.updated_at_ms`,
      [input.accountId, input.ownerEmail ?? null, input.credits, input.taskCountDelta ?? 0, input.updatedAtMs]
    );
  }

  async listCoordinatorEarningsProjection(ownerEmail?: string): Promise<
    Array<{ accountId: string; ownerEmail?: string; totalCredits: number; taskCount: number; updatedAtMs: number }>
  > {
    const where = ownerEmail ? "WHERE lower(owner_email) = lower($1)" : "";
    const args = ownerEmail ? [ownerEmail] : [];
    const result = await this.pool.query(
      `SELECT account_id, owner_email, total_credits, task_count, updated_at_ms
       FROM coordinator_earnings_projection
       ${where}
       ORDER BY total_credits DESC, updated_at_ms DESC`,
      args
    );
    return result.rows.map((row) => ({
      accountId: row.account_id,
      ownerEmail: row.owner_email ?? undefined,
      totalCredits: Number(row.total_credits),
      taskCount: Number(row.task_count),
      updatedAtMs: Number(row.updated_at_ms)
    }));
  }

  async persistCreditTransaction(tx: CreditTransaction): Promise<void> {
    await this.pool.query(
      `INSERT INTO credit_transactions (
         tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms, msat
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (tx_id) DO NOTHING`,
      [tx.txId, tx.accountId, tx.type, tx.credits, tx.reason, tx.relatedTaskId ?? null, tx.timestampMs, tx.msat ?? null]
    );
  }

  /** Several credit rows in one transaction (fee-pool distribution: pool spend + host earns). */
  async recordCreditTransactions(rows: CreditTransaction[]): Promise<void> {
    if (rows.length === 0) return;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const tx of rows) {
        await client.query(
          `INSERT INTO credit_transactions (tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms, msat)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (tx_id) DO NOTHING`,
          [tx.txId, tx.accountId, tx.type, tx.credits, tx.reason, tx.relatedTaskId ?? null, tx.timestampMs, tx.msat ?? null]
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Lightning address (user@domain or LNURL) used for automatic payouts of an account. */
  async setLightningAddress(accountId: string, lightningAddress: string | null, network: string): Promise<void> {
    // A new destination starts unpinned; the old destination's pin (and any pending change) goes.
    await this.callbackPinStore().resetCallbackPins(accountId, lightningAddress);
    await this.pool.query(
      `INSERT INTO wallet_accounts (account_id, wallet_type, network, payout_address, created_at_ms)
       VALUES ($1, 'lightning', $3, $2, $4)
       ON CONFLICT (account_id) DO UPDATE SET payout_address = EXCLUDED.payout_address,
         payout_invalidated_at_ms = CASE WHEN EXCLUDED.payout_address IS NULL THEN wallet_accounts.payout_invalidated_at_ms ELSE NULL END`,
      [accountId, lightningAddress, network, Date.now()]
    );
  }

  /** msat moved out of an account by spend rows (the fee pool's past distributions). */
  async distributedMsat(accountId: string): Promise<number> {
    const r = await this.pool.query(`SELECT COALESCE(SUM(msat), 0) AS msat FROM credit_transactions WHERE account_id = $1 AND tx_type = 'spend'`, [accountId]);
    return Number(r.rows[0]?.msat ?? 0);
  }

  /**
   * Sats (msat) earned by an account, as locked on its earn rows. With `maturedAtOrBeforeMs`, only
   * rows matured at that cutoff (the earnings hold); without it, every earn row.
   */
  async earnedMsat(accountId: string, maturedAtOrBeforeMs?: number): Promise<number> {
    const r = await this.pool.query(EARNED_MSAT_SQL, [accountId, maturedAtOrBeforeMs ?? null]);
    return Number(r.rows[0]?.msat ?? 0);
  }

  /** Total and matured earnings plus the oldest held row, in one read (PayoutService.balance). */
  async earnings(accountId: string, maturedAtOrBeforeMs: number | undefined): Promise<EarningsSummary> {
    const matured = EARN_MATURED_SQL("$2");
    const r = await this.pool.query(
      `SELECT COALESCE(SUM(msat), 0) AS total_msat,
              COALESCE(SUM(msat) FILTER (WHERE ${matured}), 0) AS matured_msat,
              MIN(timestamp_ms) FILTER (WHERE NOT ${matured} AND msat > 0) AS oldest_held_ms,
              COALESCE(SUM(credits) FILTER (WHERE NOT ${matured} AND msat > 0), 0)::text AS held_credits
         FROM credit_transactions WHERE account_id = $1 AND tx_type = 'earn'`,
      [accountId, maturedAtOrBeforeMs ?? null]
    );
    const row = r.rows[0] ?? {};
    return {
      totalMsat: Number(row.total_msat ?? 0),
      maturedMsat: Number(row.matured_msat ?? 0),
      oldestHeldAtMs: row.oldest_held_ms === null || row.oldest_held_ms === undefined ? null : Number(row.oldest_held_ms),
      heldCredits: Number(row.held_credits ?? 0)
    };
  }

  /**
   * Refuse to run against a ledger recorded for another Bitcoin network (src/db/ledger-network.ts).
   * The coordinator calls this at startup, after migrate() and before serving.
   */
  async assertLedgerNetwork(configured: BitcoinNetwork, recordedBy?: string): Promise<LedgerNetworkCheck> {
    return assertLedgerNetwork(this.pool, configured, recordedBy);
  }

  /**
   * #48: atomic debit. The balance check and the spend row commit in one
   * transaction under the same per-account advisory lock as applyBleTransfer,
   * so concurrent debits of one account serialise and the balance can't go negative.
   */
  async debitCredits(tx: CreditTransaction): Promise<{ status: "applied" | "insufficient" | "duplicate"; balance: number }> {
    if (tx.type !== "spend") throw new Error("debitCredits requires a spend transaction");
    if (!Number.isFinite(tx.credits) || tx.credits <= 0) throw new Error("invalid_credit_amount");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // The account's lock, and its lapsed plan cSats go first (src/db/plan-ledger.ts) so the balance
      // below is what can be spent: one round trip.
      await client.query(lockAndExpirePlanSql(tx.accountId));
      // A deterministic tx id (spendCredits with an idempotency key) already charged, here or by
      // another coordinator on this database: charge nothing. Checked under the account lock, so
      // two coordinators debiting the same key at once serialise and only one row is written.
      const seen = await client.query("SELECT 1 FROM credit_transactions WHERE tx_id = $1", [tx.txId]);
      if ((seen.rowCount ?? 0) > 0) {
        await client.query("ROLLBACK");
        return { status: "duplicate", balance: 0 };
      }
      const bal = await client.query(BALANCE_CHECK_SQL, [tx.accountId, String(tx.credits)]);
      const balance = Number(bal.rows[0]?.balance ?? 0);
      if (bal.rows[0]?.enough !== true) {
        await client.query("ROLLBACK");
        return { status: "insufficient", balance };
      }
      await client.query(
        `INSERT INTO credit_transactions (tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms)
         VALUES ($1,$2,'spend',$3,$4,$5,$6)`,
        [tx.txId, tx.accountId, tx.credits, tx.reason, tx.relatedTaskId ?? null, tx.timestampMs]
      );
      // Plan cSats first (src/db/plan-ledger.ts), in the same transaction, sent with the COMMIT.
      await client.query(`${planSpendSql({ accountId: tx.accountId, spendTxId: tx.txId, link: tx.relatedTaskId ?? tx.txId, credits: tx.credits, nowMs: Date.now() })};\nCOMMIT`);
      return { status: "applied", balance: balance - tx.credits };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * A metered charge (the portal's cloud workspace time, POST /ledger/v1/portal-charge): like
   * debitCredits, under the same per-account advisory lock, but a short balance is charged down to
   * 0 instead of refused (the time was already used), the way a job's overflow is taken up to what
   * the buyer holds. Outcomes:
   * - "duplicate": the deterministic tx id is already written; `charged` is what that row took;
   * - "unknown": the account has no ledger rows at all (never funded); nothing written;
   * - "empty": the balance is 0; nothing written;
   * - "partial" / "charged": a spend row of `charged` (≤ tx.credits) was written.
   */
  async chargeCreditsUpTo(tx: CreditTransaction): Promise<{ status: "charged" | "partial" | "empty" | "unknown" | "duplicate"; charged: number; balance: number }> {
    if (tx.type !== "spend") throw new Error("chargeCreditsUpTo requires a spend transaction");
    if (!Number.isFinite(tx.credits) || tx.credits <= 0) throw new Error("invalid_credit_amount");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(lockAndExpirePlanSql(tx.accountId));
      const bal = await client.query(
        `SELECT COALESCE(SUM(CASE WHEN tx_type = 'spend' THEN -credits ELSE credits END), 0)::text AS balance, COUNT(*)::int AS rows
           FROM credit_transactions WHERE account_id = $1`,
        [tx.accountId]
      );
      const balance = Number(bal.rows[0]?.balance ?? 0);
      const seen = await client.query("SELECT credits::text AS credits, account_id FROM credit_transactions WHERE tx_id = $1", [tx.txId]);
      if ((seen.rowCount ?? 0) > 0) {
        await client.query("ROLLBACK");
        // A key reused for another account takes nothing here and reports nothing of the other's.
        const same = seen.rows[0].account_id === tx.accountId;
        return { status: "duplicate", charged: same ? Number(seen.rows[0].credits) : 0, balance: same ? balance : 0 };
      }
      if (Number(bal.rows[0]?.rows ?? 0) === 0) {
        await client.query("ROLLBACK");
        return { status: "unknown", charged: 0, balance: 0 };
      }
      // Whole micro-cSats (NUMERIC(30,6)), never more than the account holds.
      const charged = Math.min(tx.credits, Math.floor(Math.max(0, balance) * 1_000_000 + 1e-6) / 1_000_000);
      if (!(charged > 0)) {
        await client.query("ROLLBACK");
        return { status: "empty", charged: 0, balance };
      }
      await client.query(
        `INSERT INTO credit_transactions (tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms)
         VALUES ($1,$2,'spend',$3,$4,$5,$6)`,
        [tx.txId, tx.accountId, charged, tx.reason, tx.relatedTaskId ?? null, tx.timestampMs]
      );
      await client.query(`${planSpendSql({ accountId: tx.accountId, spendTxId: tx.txId, link: tx.txId, credits: charged, nowMs: Date.now() })};\nCOMMIT`);
      return { status: charged < tx.credits ? "partial" : "charged", charged, balance: Math.max(0, Math.round((balance - charged) * 1_000_000) / 1_000_000) };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * A task's billing row and its reserve debit in one round trip (B2: the EU seed is ~90 ms from the
   * database, and insertTaskBilling + debitCredits took ~7). Same rules as the two calls in order:
   * - billing "conflict" (the id is billed by another coordinator, account or kind): nothing written;
   * - otherwise the debit, under the account's advisory lock like debitCredits: "duplicate" (its
   *   deterministic tx id is already charged) or "insufficient" write nothing, not even the billing
   *   row (so no orphan row is left to close), and "applied" writes both, atomically.
   * Sent as one multi-statement simple query: Postgres runs it as one implicit transaction (an error
   * rolls back all of it), the lock is held to its end, and each statement takes its own snapshot,
   * so the balance check after the lock sees every debit committed before it. Simple queries take no
   * bind parameters, so every value is inlined with escapeLiteral (strings) or checked as a number.
   * billing: "none" when no row existed and none was written because the debit was refused.
   */
  async reserveTaskBillingDebit(
    row: { taskId: string; coordinatorId: string; accountId: string; kind: "job" | "inference"; perSubtaskReserveMsat: number; createdAtMs: number },
    tx: CreditTransaction
  ): Promise<ReserveTaskBillingResult> {
    const sql = this.reserveTaskBillingDebitSql(row, tx);
    return this.reserveTaskBillingDebitResult((await this.pool.query(sql)) as unknown as Array<{ rows: Array<Record<string, unknown>> }>, tx);
  }

  /** The one multi-statement batch of reserveTaskBillingDebit (also run inside the ledger service's own transaction). */
  private reserveTaskBillingDebitSql(
    row: { taskId: string; coordinatorId: string; accountId: string; kind: "job" | "inference"; perSubtaskReserveMsat: number; createdAtMs: number },
    tx: CreditTransaction
  ): string {
    if (tx.type !== "spend") throw new Error("reserveTaskBillingDebit requires a spend transaction");
    if (!Number.isFinite(tx.credits) || tx.credits <= 0) throw new Error("invalid_credit_amount");
    if (tx.accountId !== row.accountId || tx.relatedTaskId !== row.taskId) throw new Error("reserve_row_mismatch");
    const int = (n: number) => {
      if (!Number.isFinite(n)) throw new Error("invalid_number");
      return String(Math.round(n));
    };
    const L = escapeLiteral;
    const task = L(row.taskId);
    const account = L(row.accountId);
    const credits = `${L(String(tx.credits))}::numeric`;
    const sql = `SELECT pg_advisory_xact_lock(${CREDIT_LOCK_NAMESPACE}, hashtext(${account}));
${planExpirySql(row.accountId, Date.now())};
WITH existing AS (SELECT coordinator_id, account_id, kind FROM task_billing WHERE task_id = ${task}),
seen AS (SELECT EXISTS (SELECT 1 FROM credit_transactions WHERE tx_id = ${L(tx.txId)}) AS dup),
bal AS (
  SELECT COALESCE(SUM(CASE WHEN tx_type = 'spend' THEN -credits ELSE credits END), 0) AS balance,
         COALESCE(SUM(CASE WHEN tx_type = 'spend' THEN -credits ELSE credits END), 0) >= round(${credits}, 6) AS enough
    FROM credit_transactions WHERE account_id = ${account}
),
st AS (
  SELECT NOT EXISTS (SELECT 1 FROM existing) AS fresh,
         EXISTS (SELECT 1 FROM existing WHERE coordinator_id = ${L(row.coordinatorId)} AND account_id = ${account} AND kind = ${L(row.kind)}) AS same,
         (NOT seen.dup) AND bal.enough AS go
    FROM seen, bal
),
ins AS (
  INSERT INTO task_billing (task_id, coordinator_id, account_id, kind, per_subtask_reserve_msat, created_at_ms)
  SELECT ${task}, ${L(row.coordinatorId)}, ${account}, ${L(row.kind)}, ${int(row.perSubtaskReserveMsat)}, ${int(row.createdAtMs)}
    FROM st WHERE st.fresh AND st.go
  ON CONFLICT (task_id) DO NOTHING RETURNING task_id
),
debit AS (
  INSERT INTO credit_transactions (tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms)
  SELECT ${L(tx.txId)}, ${account}, 'spend', ${credits}, ${L(tx.reason)}, ${task}, ${int(tx.timestampMs)}
    FROM st WHERE st.go AND (st.same OR EXISTS (SELECT 1 FROM ins))
  RETURNING tx_id
),
${planSpendCtes({ name: "plan", accountId: row.accountId, spendTxId: tx.txId, link: row.taskId, creditsSql: credits, nowMs: Date.now(), whenSql: "EXISTS (SELECT 1 FROM debit)" })}
SELECT seen.dup, bal.balance, bal.enough, st.fresh, st.same, st.go,
       EXISTS (SELECT 1 FROM ins) AS inserted, EXISTS (SELECT 1 FROM debit) AS applied
  FROM seen, bal, st;`;
    return sql;
  }

  private reserveTaskBillingDebitResult(results: Array<{ rows: Array<Record<string, unknown>> }>, tx: CreditTransaction): ReserveTaskBillingResult {
    const r = results[results.length - 1]?.rows[0];
    if (!r) throw new Error("reserve_no_result");
    const balance = Number(r.balance ?? 0);
    const billing = r.inserted ? "inserted" : r.same ? "same" : !r.fresh ? "conflict" : r.go ? "conflict" : "none";
    if (billing === "conflict") return { billing, debit: "skipped", balance };
    if (r.applied) return { billing, debit: "applied", balance: balance - tx.credits };
    return { billing, debit: r.dup ? "duplicate" : "insufficient", balance };
  }

  /**
   * #41: atomic BLE transfer. Dedupe row, balance check and the spend/earn pair
   * commit together; a per-requester advisory lock serialises concurrent debits.
   */
  async applyBleTransfer(tx: {
    txId: string;
    requesterAccountId: string;
    providerAccountId: string;
    credits: number;
  }): Promise<"applied" | "duplicate" | "insufficient"> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(lockAndExpirePlanSql(tx.requesterAccountId));
      const ins = await client.query(
        `INSERT INTO ble_synced_tx (tx_id, requester_account_id, provider_account_id, credits)
         VALUES ($1,$2,$3,$4) ON CONFLICT (tx_id) DO NOTHING RETURNING tx_id`,
        [tx.txId, tx.requesterAccountId, tx.providerAccountId, tx.credits]
      );
      if ((ins.rowCount ?? 0) === 0) {
        await client.query("ROLLBACK");
        return "duplicate";
      }
      const bal = await client.query(BALANCE_CHECK_SQL, [tx.requesterAccountId, String(tx.credits)]);
      if (bal.rows[0]?.enough !== true) {
        await client.query("ROLLBACK");
        return "insufficient";
      }
      const now = Date.now();
      const spendTxId = randomUUID();
      await client.query(
        `INSERT INTO credit_transactions (tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms)
         VALUES ($1,$2,'spend',$3,'ble_compute',$4,$5), ($6,$7,'earn',$3,'ble_compute',$4,$5)`,
        [spendTxId, tx.requesterAccountId, tx.credits, `ble:${tx.txId}`, now, randomUUID(), tx.providerAccountId]
      );
      await client.query(`${planSpendSql({ accountId: tx.requesterAccountId, spendTxId, link: `ble:${tx.txId}`, credits: tx.credits, nowMs: now })};\nCOMMIT`);
      return "applied";
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async creditBalance(accountId: string): Promise<number> {
    const result = await this.pool.query(
      `SELECT COALESCE(
        SUM(CASE WHEN tx_type = 'spend' THEN -credits ELSE credits END), 0
      ) AS balance
      FROM credit_transactions
      WHERE account_id = $1`,
      [accountId]
    );
    return Number(result.rows[0]?.balance ?? 0);
  }

  async creditHistory(accountId: string): Promise<CreditTransaction[]> {
    const result = await this.pool.query(
      `SELECT tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms, bucket, expires_at_ms
       FROM credit_transactions
       WHERE account_id = $1
       ORDER BY timestamp_ms DESC`,
      [accountId]
    );
    return result.rows.map((row) => ({
      txId: row.tx_id,
      accountId: row.account_id,
      type: row.tx_type,
      credits: Number(row.credits),
      reason: row.reason,
      relatedTaskId: row.related_task_id ?? undefined,
      timestampMs: Number(row.timestamp_ms),
      ...(row.bucket === "plan" ? { bucket: "plan" as const } : {}),
      ...(row.expires_at_ms !== null && row.expires_at_ms !== undefined ? { expiresAtMs: Number(row.expires_at_ms) } : {})
    }));
  }

  /**
   * Plans (src/db/plan-ledger.ts): the account's plan and bought cSats, their total, and when plan
   * cSats next lapse. Plan cSats already past their expiry but not yet swept count as lapsed here.
   */
  async creditBuckets(accountId: string, nowMs = Date.now()): Promise<CreditBuckets> {
    const r = await this.pool.query(
      `SELECT COALESCE(SUM(CASE WHEN tx_type = 'spend' THEN -credits ELSE credits END), 0)::text AS total,
              COALESCE(SUM(CASE WHEN tx_type = 'spend' THEN -credits ELSE credits END) FILTER (WHERE bucket = 'plan'), 0)::text AS plan
         FROM credit_transactions WHERE account_id = $1`,
      [accountId]
    );
    const grants = await this.pool.query(
      `SELECT expires_at_ms, credits::text AS credits FROM credit_transactions
        WHERE account_id = $1 AND bucket = 'plan' AND tx_type = 'earn' AND expires_at_ms > $2`,
      [accountId, nowMs]
    );
    const live = grants.rows.map((g) => ({ expiresAtMs: Number(g.expires_at_ms), credits: Number(g.credits) }));
    const total = Number(r.rows[0]?.total ?? 0);
    const rawPlan = Number(r.rows[0]?.plan ?? 0);
    const liveSum = live.reduce((a, g) => a + g.credits, 0);
    const plan = Math.round(Math.max(0, Math.min(rawPlan, liveSum)) * 1e6) / 1e6;
    // Lapsed but not swept yet: already gone from what can be spent.
    const shown = Math.round((total - Math.max(0, rawPlan - plan)) * 1e6) / 1e6;
    return { total: shown, plan, bought: Math.round((shown - plan) * 1e6) / 1e6, nextExpiry: nextPlanExpiry(plan, live) };
  }

  /**
   * What an account can withdraw against: its bought cSats (total less plan). Plan cSats are spent
   * on the network only, never paid out.
   */
  async boughtCreditBalance(accountId: string): Promise<number> {
    const r = await this.pool.query(BOUGHT_BALANCE_SQL, [accountId]);
    return Number(r.rows[0]?.bought ?? 0);
  }

  /**
   * Grant a plan period's allowance (plan bucket, expiring at `expiresAtMs`): `paidCredits` on a
   * `plan_grant:<key>` row and `bonusCredits` (the bonus, or a whole admin grant: no sats behind it)
   * on a `plan_bonus:<key>` row. Idempotent on `key` across coordinators: a repeat writes nothing.
   */
  async grantPlanCredits(input: { accountId: string; key: string; paidCredits: number; bonusCredits: number; expiresAtMs: number; nowMs?: number }): Promise<{ status: "granted" | "duplicate"; credits: number }> {
    const paid = Math.round(Math.max(0, input.paidCredits) * 1e6) / 1e6;
    const bonus = Math.round(Math.max(0, input.bonusCredits) * 1e6) / 1e6;
    if (!Number.isFinite(paid + bonus) || !(paid + bonus > 0)) throw new Error("invalid_credit_amount");
    if (!input.key.trim() || input.key.length > 300) throw new Error("invalid_plan_grant_key");
    const now = input.nowMs ?? Date.now();
    if (!(input.expiresAtMs > now)) throw new Error("plan_grant_already_expired");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [CREDIT_LOCK_NAMESPACE, input.accountId]);
      const seen = await client.query(`SELECT 1 FROM credit_transactions WHERE tx_id = ANY($1::text[])`, [[PLAN_GRANT_PREFIX + input.key, PLAN_BONUS_PREFIX + input.key]]);
      if ((seen.rowCount ?? 0) > 0) {
        await client.query("ROLLBACK");
        return { status: "duplicate", credits: 0 };
      }
      for (const [prefix, credits] of [[PLAN_GRANT_PREFIX, paid], [PLAN_BONUS_PREFIX, bonus]] as const) {
        if (!(credits > 0)) continue;
        await client.query(
          `INSERT INTO credit_transactions (tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms, bucket, expires_at_ms)
           VALUES ($1, $2, 'earn', $3, $1, NULL, $4, 'plan', $5)`,
          [prefix + input.key, input.accountId, credits, now, Math.round(input.expiresAtMs)]
        );
      }
      await client.query("COMMIT");
      return { status: "granted", credits: Math.round((paid + bonus) * 1e6) / 1e6 };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Plans step 2 (src/portal/plans/): grant the monthly allowances a payment funds. The funding is a
   * settled plan invoice of the account (`invoice`: a payment intent with no cSats quoted, so its
   * settlement credited nothing) or a plan renewal paid from its bought cSats (`balance`: the
   * `plan_renewal:<account>:<id>` spend). Under the account's lock, across every grant ever made
   * for the funding: paid parts at most the sats it brought, everything at most `maxRatio` times
   * that (the bonus). Grant keys are `plan:<account>:<kind>:<id>:<month>`, so a repeat is a no-op.
   */
  async grantFundedPlanCredits(input: {
    accountId: string;
    funding: { kind: "invoice" | "balance"; id: string };
    grants: Array<{ m: number; paidCredits: number; bonusCredits: number; expiresAtMs: number }>;
    maxRatio: number;
    nowMs?: number;
  }): Promise<{ status: "granted"; granted: number[]; duplicate: number[] } | { status: "refused"; error: string; detail?: Record<string, unknown> }> {
    const now = input.nowMs ?? Date.now();
    const prefix = `plan:${input.accountId}:${input.funding.kind}:${input.funding.id}:`;
    const like = (p: string) => p.replace(/[\\%_]/g, (c) => `\\${c}`) + "%";
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(lockAndExpirePlanSql(input.accountId, now));
      let funded = 0;
      if (input.funding.kind === "invoice") {
        const r = await client.query(`SELECT account_id, status, quoted_credits::text AS q, net_sats FROM payment_intents WHERE intent_id = $1`, [input.funding.id]);
        const row = r.rows[0];
        if (!row || row.account_id !== input.accountId) return await this.refuse(client, "unknown_funding");
        if (row.status !== "settled") return await this.refuse(client, "funding_not_paid");
        if (Number(row.q) !== 0) return await this.refuse(client, "not_a_plan_invoice");
        funded = Number(row.net_sats);
      } else {
        const r = await client.query(`SELECT credits::text AS c FROM credit_transactions WHERE tx_id = $1 AND account_id = $2 AND tx_type = 'spend'`, [`plan_renewal:${input.accountId}:${input.funding.id}`, input.accountId]);
        if (!r.rows[0]) return await this.refuse(client, "unknown_funding");
        funded = Number(r.rows[0].c);
      }
      const prior = await client.query(
        `SELECT tx_id, credits::text AS c FROM credit_transactions WHERE account_id = $1 AND bucket = 'plan' AND tx_type = 'earn' AND (tx_id LIKE $2 OR tx_id LIKE $3)`,
        [input.accountId, like(PLAN_GRANT_PREFIX + prefix), like(PLAN_BONUS_PREFIX + prefix)]
      );
      const have = new Set(prior.rows.map((r) => String(r.tx_id)));
      let paidSum = prior.rows.filter((r) => String(r.tx_id).startsWith(PLAN_GRANT_PREFIX)).reduce((s, r) => s + Number(r.c), 0);
      let allSum = prior.rows.reduce((s, r) => s + Number(r.c), 0);
      const fresh = input.grants.filter((g) => !have.has(PLAN_GRANT_PREFIX + prefix + g.m) && !have.has(PLAN_BONUS_PREFIX + prefix + g.m));
      const duplicate = input.grants.filter((g) => !fresh.includes(g)).map((g) => g.m);
      for (const g of fresh) {
        if (!Number.isInteger(g.m) || g.m < 0 || g.m > 11 || !(g.paidCredits >= 0) || !(g.bonusCredits >= 0) || !(g.paidCredits + g.bonusCredits > 0) || !(g.expiresAtMs > now)) {
          return await this.refuse(client, "invalid_grant", { m: g.m });
        }
        paidSum += g.paidCredits;
        allSum += g.paidCredits + g.bonusCredits;
      }
      // 1 cSat of slack for rounding.
      if (paidSum > funded + 1e-6 || allSum > funded * Math.max(1, input.maxRatio) + 1) {
        return await this.refuse(client, "over_funding", { fundedSats: funded, paid: paidSum, total: allSum });
      }
      for (const g of fresh) {
        for (const [p, credits] of [[PLAN_GRANT_PREFIX, g.paidCredits], [PLAN_BONUS_PREFIX, g.bonusCredits]] as const) {
          if (!(credits > 0)) continue;
          await client.query(
            `INSERT INTO credit_transactions (tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms, bucket, expires_at_ms)
             VALUES ($1, $2, 'earn', round($3::numeric, 6), $1, NULL, $4, 'plan', $5)`,
            [p + prefix + g.m, input.accountId, String(credits), now, Math.round(g.expiresAtMs)]
          );
        }
      }
      await client.query("COMMIT");
      return { status: "granted", granted: fresh.map((g) => g.m), duplicate };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async refuse(client: PoolClient, error: string, detail?: Record<string, unknown>): Promise<{ status: "refused"; error: string; detail?: Record<string, unknown> }> {
    await client.query("ROLLBACK");
    return { status: "refused", error, ...(detail ? { detail } : {}) };
  }

  /**
   * Plans step 2: auto-renew pays a plan term from the account's bought cSats (never its plan
   * cSats): under the account's lock, a `plan_renewal:<account>:<key>` spend of `amountCSats` if the
   * bought balance covers it. Idempotent on `key`. The term's allowances are then granted with
   * grantFundedPlanCredits (funding kind `balance`, id `key`).
   */
  async renewPlanFromBought(input: { accountId: string; key: string; amountCSats: number; nowMs?: number }): Promise<{ status: "renewed" | "duplicate" | "insufficient"; boughtCSats: number; paidCSats: number }> {
    const amount = Math.round(input.amountCSats * 1e6) / 1e6;
    if (!(amount > 0) || !Number.isFinite(amount)) throw new Error("invalid_credit_amount");
    if (!input.key.trim() || input.key.length > 200) throw new Error("invalid_renewal_key");
    const now = input.nowMs ?? Date.now();
    const txId = `plan_renewal:${input.accountId}:${input.key}`;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(lockAndExpirePlanSql(input.accountId, now));
      const bought = Number((await client.query(BOUGHT_BALANCE_SQL, [input.accountId])).rows[0]?.bought ?? 0);
      const seen = await client.query(`SELECT credits::text AS c FROM credit_transactions WHERE tx_id = $1 AND account_id = $2`, [txId, input.accountId]);
      if (seen.rows[0]) {
        await client.query("ROLLBACK");
        // What the first call took (the price may have moved since): the grants are funded by that.
        return { status: "duplicate", boughtCSats: bought, paidCSats: Number(seen.rows[0].c) };
      }
      if (bought + 1e-9 < amount) {
        await client.query("ROLLBACK");
        return { status: "insufficient", boughtCSats: bought, paidCSats: 0 };
      }
      // A bought-only spend: no plan draw (a plan is never paid with plan cSats).
      await client.query(
        `INSERT INTO credit_transactions (tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms)
         VALUES ($1, $2, 'spend', $3, $4, NULL, $5)`,
        [txId, input.accountId, amount, `plan_renewal:${input.key}`, now]
      );
      await client.query("COMMIT");
      return { status: "renewed", boughtCSats: Math.round((bought - amount) * 1e6) / 1e6, paidCSats: amount };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Zcash plans and top-ups (src/economy/zcash-seed.ts): the settled payment intents written for
   * one Zcash invoice (ids `zcash:<invoiceId>:...`, wallet_type 'zcash').
   */
  async listZcashIntents(invoiceId: string): Promise<ZcashIntentRow[]> {
    const like = `zcash:${invoiceId.replace(/[\\%_]/g, (c) => `\\${c}`)}:%`;
    const r = await this.pool.query(
      `SELECT intent_id, account_id, amount_sats, net_sats, quoted_credits::text AS q, COALESCE(tx_ref, '') AS tx_ref FROM payment_intents WHERE intent_id LIKE $1 AND wallet_type = 'zcash' ORDER BY created_at_ms, intent_id`,
      [like]
    );
    return r.rows.map((row) => ({ intentId: String(row.intent_id), accountId: String(row.account_id), amountSats: Number(row.amount_sats), netSats: Number(row.net_sats), quotedCredits: Number(row.q), txRef: String(row.tx_ref) }));
  }

  /**
   * Zcash: write an invoice's credits in one transaction under the account's credit lock. Each is a
   * settled payment intent (insert once: ON CONFLICT DO NOTHING); a new top-up also gets its credit
   * row (`zcash_credit:<intent>`, bought bucket) and, with a purchase fee, the fee-pool row as for
   * Lightning. A plan payment quotes no cSats: /account/plan/grant grants against it. Returns the
   * intent ids written now (a repeat writes nothing).
   */
  async recordZcashCredits(input: { accountId: string; coordinatorId: string; network: string; feePoolAccount: string; credits: ZcashCreditWrite[]; nowMs: number }): Promise<string[]> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [CREDIT_LOCK_NAMESPACE, input.accountId]);
      const written: string[] = [];
      for (const c of input.credits) {
        if (!c.intentId.startsWith("zcash:") || !(c.amountSats > 0) || !Number.isInteger(c.amountSats) || !Number.isInteger(c.netSats) || c.netSats < 0) throw new Error("invalid_zcash_credit");
        const quoted = c.kind === "plan" ? 0 : c.netSats;
        const ins = await client.query(
          `INSERT INTO payment_intents (intent_id, account_id, coordinator_id, wallet_type, network, invoice_ref, amount_sats, coordinator_fee_bps, coordinator_fee_sats, net_sats, quoted_credits, status, created_at_ms, settled_at_ms, tx_ref)
           VALUES ($1,$2,$3,'zcash',$4,$1,$5,$6,$7,$8,$9::numeric,'settled',$10,$10,$11) ON CONFLICT (intent_id) DO NOTHING`,
          [c.intentId, input.accountId, input.coordinatorId, input.network, c.amountSats, c.feeBps, c.feeSats, c.netSats, quoted, input.nowMs, c.txRef]
        );
        if ((ins.rowCount ?? 0) === 0) continue;
        written.push(c.intentId);
        if (quoted > 0) {
          await client.query(
            `INSERT INTO credit_transactions (tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms) VALUES ($1,$2,'earn',$3::numeric,$4,NULL,$5) ON CONFLICT (tx_id) DO NOTHING`,
            [`zcash_credit:${c.intentId}`, input.accountId, quoted, `credit_purchase:${c.intentId}`, input.nowMs]
          );
        }
        if (c.feeSats > 0) {
          await client.query(
            `INSERT INTO credit_transactions (tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms, msat) VALUES ($1,$2,'earn',0,$3,NULL,$4,$5) ON CONFLICT (tx_id) DO NOTHING`,
            [`purchase-fee:${c.intentId}`, input.feePoolAccount, `purchase_fee:${c.intentId}`, input.nowMs, c.feeSats * 1000]
          );
        }
      }
      await client.query("COMMIT");
      return written;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * A refund (earn row with a fixed tx id) and, when it is new, the part of it that came from the
   * account's plan goes back to the plan (planReturnSql): `link` is what the refunded spends were
   * written under (their task, else their tx id). Idempotent on tx.txId; false: already written.
   */
  async grantRefund(tx: CreditTransaction, link: string): Promise<boolean> {
    if (tx.type !== "earn") throw new Error("grantRefund requires an earn transaction");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [CREDIT_LOCK_NAMESPACE, tx.accountId]);
      const ins = await client.query(
        `INSERT INTO credit_transactions (tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms)
         VALUES ($1,$2,'earn',$3,$4,$5,$6) ON CONFLICT (tx_id) DO NOTHING`,
        [tx.txId, tx.accountId, tx.credits, tx.reason, tx.relatedTaskId ?? null, tx.timestampMs]
      );
      const inserted = (ins.rowCount ?? 0) > 0;
      if (inserted) await client.query(planReturnSql({ accountId: tx.accountId, refundTxId: tx.txId, link, refundCredits: tx.credits, nowMs: tx.timestampMs }));
      await client.query("COMMIT");
      return inserted;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * The expiry sweep (src/credits/plan-expiry.ts): every account holding plan cSats above its
   * unexpired grants has the rest moved to PLAN_BREAKAGE_ACCOUNT, one account per transaction under
   * its credit lock. Safe on every coordinator sharing the database at once: each account's lapsed
   * amount is recomputed under its lock, so a second run finds nothing left.
   */
  async sweepExpiredPlanCredits(nowMs = Date.now(), limit = 500): Promise<{ accounts: number; expired: number }> {
    const due = await this.pool.query(
      `SELECT account_id FROM credit_transactions WHERE bucket = 'plan' GROUP BY account_id
        HAVING SUM(CASE WHEN tx_type = 'spend' THEN -credits ELSE credits END) > COALESCE(SUM(credits) FILTER (WHERE tx_type = 'earn' AND expires_at_ms > $1), 0)
        LIMIT $2`,
      [nowMs, Math.max(1, Math.floor(limit))]
    );
    let accounts = 0;
    let expired = 0;
    for (const row of due.rows) {
      const accountId = String(row.account_id);
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [CREDIT_LOCK_NAMESPACE, accountId]);
        const r = await client.query(planExpirySql(accountId, nowMs));
        await client.query("COMMIT");
        const n = Number(r.rows[0]?.expired ?? 0);
        if (n > 0) {
          accounts++;
          expired += n;
        }
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }
    return { accounts, expired: Math.round(expired * 1e6) / 1e6 };
  }

  /** Inputs to the contribute-first policy: compute earnings, submit spend, and sats-purchased credits. */
  async creditContributionStats(accountId: string): Promise<{ earned: number; spent: number; purchased: number }> {
    const result = await this.pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN tx_type = 'earn' AND reason = 'compute_contribution' THEN credits ELSE 0 END), 0) AS earned,
         COALESCE(SUM(CASE WHEN tx_type = 'spend' AND reason = 'task_submit' THEN credits ELSE 0 END), 0) AS spent,
         COALESCE(SUM(CASE WHEN tx_type = 'earn' AND reason LIKE 'credit_purchase:%' THEN credits ELSE 0 END), 0) AS purchased
       FROM credit_transactions
       WHERE account_id = $1`,
      [accountId]
    );
    return {
      earned: Number(result.rows[0]?.earned ?? 0),
      spent: Number(result.rows[0]?.spent ?? 0),
      purchased: Number(result.rows[0]?.purchased ?? 0)
    };
  }

  async persistComputeContributionReport(input: {
    report: ComputeContributionReport;
    accountId: string;
    sourceAgentId: string;
    reliabilityScore: number;
    weightedContribution: number;
  }): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO compute_contribution_reports (
        report_id, account_id, source_agent_id, task_id, resource_class, cpu_seconds, gpu_seconds,
        quality_score, reliability_score, weighted_contribution, timestamp_ms
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (report_id) DO NOTHING
      RETURNING report_id`,
      [
        input.report.reportId,
        input.accountId,
        input.sourceAgentId,
        input.report.taskId,
        input.report.resourceClass,
        input.report.cpuSeconds,
        input.report.gpuSeconds,
        input.report.qualityScore,
        input.reliabilityScore,
        input.weightedContribution,
        input.report.timestampMs
      ]
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * #44 review: report row and its credit row in ONE transaction. Returns false (and writes
   * nothing) when the report id already exists, so a retry can never lose or double a credit.
   */
  async persistContributionWithCredit(
    input: {
      report: ComputeContributionReport;
      accountId: string;
      sourceAgentId: string;
      reliabilityScore: number;
      weightedContribution: number;
    },
    tx: CreditTransaction,
    feeTx?: CreditTransaction
  ): Promise<boolean> {
    return (await this.persistContributionWithOverflow(input, () => ({ tx, ...(feeTx ? { feeTx } : {}) }))).inserted;
  }

  /**
   * A priced job's report and its earn rows (persistContributionWithCredit), plus, when its cost is
   * above what its buyer set aside, the rest taken from the buyer's balance, all in one transaction:
   * - the report row first: an id already recorded (#44) writes nothing and debits nothing;
   * - then, under the buyer's advisory lock (CREDIT_LOCK_NAMESPACE, as every debit), the overflow
   *   spend: `wantMsat` or what the balance holds, whichever is less, under its deterministic tx id
   *   (a second insert of the same id fails the whole transaction rather than debit twice), with the
   *   reserve's own reason and task, so ledger checks count it as part of the task's reserve;
   * - then the earn rows `build` returns for the covered amount.
   * Returns whether the report was new and how much of `wantMsat` the balance covered.
   *
   * The ledger service (src/ledger-service) adds `guard`: after the report row, under the lock of
   * `guard.lockAccountId` (the buyer), `guard.check` runs inside the same transaction and may throw
   * (LedgerSettleRefusal) to roll everything back; `build` may return extra earn rows (the routing
   * coordinator's share of the network fee).
   */
  async persistContributionWithOverflow(
    input: {
      report: ComputeContributionReport;
      accountId: string;
      sourceAgentId: string;
      reliabilityScore: number;
      weightedContribution: number;
    },
    build: (coveredMsat: number) => { tx: CreditTransaction; feeTx?: CreditTransaction; extraTxs?: CreditTransaction[] },
    overflow?: { accountId: string; wantMsat: number; txId: string; reason: string; relatedTaskId: string; timestampMs: number },
    guard?: { lockAccountId: string; check: (q: PoolClient) => Promise<void> }
  ): Promise<{ inserted: boolean; coveredMsat: number }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `INSERT INTO compute_contribution_reports (
        report_id, account_id, source_agent_id, task_id, resource_class, cpu_seconds, gpu_seconds,
        quality_score, reliability_score, weighted_contribution, timestamp_ms
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (report_id) DO NOTHING
      RETURNING report_id`,
        [
          input.report.reportId,
          input.accountId,
          input.sourceAgentId,
          input.report.taskId,
          input.report.resourceClass,
          input.report.cpuSeconds,
          input.report.gpuSeconds,
          input.report.qualityScore,
          input.reliabilityScore,
          input.weightedContribution,
          input.report.timestampMs
        ]
      );
      if ((result.rowCount ?? 0) === 0) {
        await client.query("ROLLBACK");
        return { inserted: false, coveredMsat: 0 };
      }
      if (guard) {
        await client.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [CREDIT_LOCK_NAMESPACE, guard.lockAccountId]);
        await guard.check(client);
      }
      let coveredMsat = 0;
      const want = overflow && Number.isFinite(overflow.wantMsat) ? Math.max(0, Math.floor(overflow.wantMsat)) : 0;
      if (overflow && want > 0) {
        await client.query(lockAndExpirePlanSql(overflow.accountId));
        const bal = await client.query(
          `SELECT COALESCE(SUM(CASE WHEN tx_type = 'spend' THEN -credits ELSE credits END), 0)::text AS balance FROM credit_transactions WHERE account_id = $1`,
          [overflow.accountId]
        );
        // Whole msat the balance holds (credits are cSats to 6 places; 1 msat = 0.001).
        const heldMsat = Math.max(0, Math.floor(Number(bal.rows[0]?.balance ?? 0) * 1000 + 1e-6));
        coveredMsat = Math.min(want, heldMsat);
        if (coveredMsat > 0) {
          await client.query(
            `INSERT INTO credit_transactions (tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms)
             VALUES ($1,$2,'spend',$3,$4,$5,$6)`,
            [overflow.txId, overflow.accountId, (coveredMsat / 1000).toFixed(3), overflow.reason, overflow.relatedTaskId, overflow.timestampMs]
          );
          await client.query(planSpendSql({ accountId: overflow.accountId, spendTxId: overflow.txId, link: overflow.relatedTaskId, credits: coveredMsat / 1000, nowMs: Date.now() }));
        }
      }
      const { tx, feeTx, extraTxs } = build(coveredMsat);
      if (overflow && !(tx.credits > 0) && !(feeTx && feeTx.credits > 0) && !(extraTxs ?? []).some((t) => t.credits > 0)) {
        // Nothing to pay after all (nothing left of the reserve and an empty balance): no report either.
        await client.query("ROLLBACK");
        return { inserted: false, coveredMsat: 0 };
      }
      for (const row of [tx, ...(feeTx ? [feeTx] : []), ...(extraTxs ?? [])]) {
        if (row.credits <= 0) continue;
        await client.query(
          `INSERT INTO credit_transactions (
             tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms, msat
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [row.txId, row.accountId, row.type, row.credits, row.reason, row.relatedTaskId ?? null, row.timestampMs, row.msat ?? null]
        );
      }
      await client.query("COMMIT");
      return { inserted: true, coveredMsat };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async rollingContributionShares(windowStartMs: number, windowEndMs: number): Promise<RollingContributionShare[]> {
    const result = await this.pool.query(
      `SELECT
         account_id,
         COALESCE(SUM(cpu_seconds), 0) AS cpu_seconds,
         COALESCE(SUM(gpu_seconds), 0) AS gpu_seconds,
         COALESCE(AVG(quality_score), 0) AS avg_quality_score,
         COALESCE(AVG(reliability_score), 0) AS reliability_score,
         COALESCE(SUM(weighted_contribution), 0) AS weighted_contribution
       FROM compute_contribution_reports
       WHERE timestamp_ms >= $1 AND timestamp_ms <= $2
       GROUP BY account_id
       ORDER BY weighted_contribution DESC`,
      [windowStartMs, windowEndMs]
    );
    return result.rows.map((row) => ({
      accountId: row.account_id,
      cpuSeconds: Number(row.cpu_seconds),
      gpuSeconds: Number(row.gpu_seconds),
      avgQualityScore: Number(row.avg_quality_score),
      reliabilityScore: Number(row.reliability_score),
      weightedContribution: Number(row.weighted_contribution)
    }));
  }

  async upsertIssuanceEpoch(record: IssuanceEpochRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO issuance_epochs (
        issuance_epoch_id, coordinator_id, window_start_ms, window_end_ms, load_index, daily_pool_tokens,
        hourly_tokens, total_weighted_contribution, contribution_count, finalized, created_at_ms
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (issuance_epoch_id) DO UPDATE SET
        load_index = EXCLUDED.load_index,
        daily_pool_tokens = EXCLUDED.daily_pool_tokens,
        hourly_tokens = EXCLUDED.hourly_tokens,
        total_weighted_contribution = EXCLUDED.total_weighted_contribution,
        contribution_count = EXCLUDED.contribution_count,
        finalized = EXCLUDED.finalized`,
      [
        record.issuanceEpochId,
        record.coordinatorId,
        record.windowStartMs,
        record.windowEndMs,
        record.loadIndex,
        record.dailyPoolTokens,
        record.hourlyTokens,
        record.totalWeightedContribution,
        record.contributionCount,
        record.finalized,
        record.createdAtMs
      ]
    );
  }

  async replaceIssuanceAllocations(epochId: string, rows: IssuanceAllocationRecord[]): Promise<void> {
    await this.pool.query(`DELETE FROM issuance_allocations WHERE issuance_epoch_id = $1`, [epochId]);
    for (const row of rows) {
      await this.pool.query(
        `INSERT INTO issuance_allocations (
          allocation_id, issuance_epoch_id, account_id, weighted_contribution, allocation_share, issued_tokens, created_at_ms
        ) VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (allocation_id) DO NOTHING`,
        [
          row.allocationId,
          row.issuanceEpochId,
          row.accountId,
          row.weightedContribution,
          row.allocationShare,
          row.issuedTokens,
          row.createdAtMs
        ]
      );
    }
  }

  /**
   * The newest issuance window's epoch. Legacy duplicates (two seeds writing the same window with
   * random ids) are collapsed by bucketing window_end_ms on the recalc interval and keeping the
   * earliest row per bucket, so every seed reports the same "current" epoch.
   */
  async latestIssuanceEpoch(finalizedOnly = false, bucketMs = DEFAULT_ISSUANCE_BUCKET_MS): Promise<IssuanceEpochRecord | null> {
    const where = finalizedOnly ? "WHERE finalized = TRUE" : "";
    const result = await this.pool.query(
      `SELECT issuance_epoch_id, coordinator_id, window_start_ms, window_end_ms, load_index, daily_pool_tokens,
              hourly_tokens, total_weighted_contribution, contribution_count, finalized, created_at_ms
       FROM issuance_epochs
       ${where}
       ORDER BY window_end_ms / $1::bigint DESC, created_at_ms ASC, issuance_epoch_id ASC
       LIMIT 1`,
      [Math.max(1, Math.floor(bucketMs))]
    );
    const row = result.rows[0];
    if (!row) return null;
    return mapIssuanceEpochRow(row);
  }

  /** Session advisory lock: seeds sharing this database create (and finalize) epochs one at a time. */
  async withIssuanceLock<T>(fn: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock($1, $2)", [ISSUANCE_LOCK_NAMESPACE, ISSUANCE_LOCK_KEY]);
      try {
        return await fn();
      } finally {
        await client.query("SELECT pg_advisory_unlock($1, $2)", [ISSUANCE_LOCK_NAMESPACE, ISSUANCE_LOCK_KEY]).catch(() => undefined);
      }
    } finally {
      client.release();
    }
  }

  /**
   * Writes an epoch and its allocations in one transaction, only if no epoch with this id exists.
   * Returns false (and writes nothing) when another seed, or an earlier run, already created it.
   */
  async createIssuanceEpoch(record: IssuanceEpochRecord, allocations: IssuanceAllocationRecord[]): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query(
        `INSERT INTO issuance_epochs (
          issuance_epoch_id, coordinator_id, window_start_ms, window_end_ms, load_index, daily_pool_tokens,
          hourly_tokens, total_weighted_contribution, contribution_count, finalized, created_at_ms
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT (issuance_epoch_id) DO NOTHING`,
        [
          record.issuanceEpochId,
          record.coordinatorId,
          record.windowStartMs,
          record.windowEndMs,
          record.loadIndex,
          record.dailyPoolTokens,
          record.hourlyTokens,
          record.totalWeightedContribution,
          record.contributionCount,
          record.finalized,
          record.createdAtMs
        ]
      );
      if ((inserted.rowCount ?? 0) === 0) {
        await client.query("ROLLBACK");
        return false;
      }
      for (const row of allocations) {
        await client.query(
          `INSERT INTO issuance_allocations (
            allocation_id, issuance_epoch_id, account_id, weighted_contribution, allocation_share, issued_tokens, created_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6,$7)
          ON CONFLICT (allocation_id) DO NOTHING`,
          [row.allocationId, row.issuanceEpochId, row.accountId, row.weightedContribution, row.allocationShare, row.issuedTokens, row.createdAtMs]
        );
      }
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async markIssuanceEpochFinalized(issuanceEpochId: string): Promise<void> {
    await this.pool.query(`UPDATE issuance_epochs SET finalized = TRUE WHERE issuance_epoch_id = $1`, [issuanceEpochId]);
  }

  async getIssuanceEpoch(issuanceEpochId: string): Promise<IssuanceEpochRecord | null> {
    const result = await this.pool.query(
      `SELECT issuance_epoch_id, coordinator_id, window_start_ms, window_end_ms, load_index, daily_pool_tokens,
              hourly_tokens, total_weighted_contribution, contribution_count, finalized, created_at_ms
       FROM issuance_epochs
       WHERE issuance_epoch_id = $1
       LIMIT 1`,
      [issuanceEpochId]
    );
    const row = result.rows[0];
    if (!row) return null;
    return mapIssuanceEpochRow(row);
  }

  /** Issuance history, one row per window (legacy duplicates collapse to the earliest per bucket). */
  async listIssuanceEpochs(limit = 50, bucketMs = DEFAULT_ISSUANCE_BUCKET_MS): Promise<IssuanceEpochRecord[]> {
    const result = await this.pool.query(
      `SELECT * FROM (
         SELECT DISTINCT ON (window_end_ms / $2::bigint)
                issuance_epoch_id, coordinator_id, window_start_ms, window_end_ms, load_index, daily_pool_tokens,
                hourly_tokens, total_weighted_contribution, contribution_count, finalized, created_at_ms
         FROM issuance_epochs
         ORDER BY window_end_ms / $2::bigint, created_at_ms ASC, issuance_epoch_id ASC
       ) deduped
       ORDER BY created_at_ms DESC
       LIMIT $1`,
      [limit, Math.max(1, Math.floor(bucketMs))]
    );
    return result.rows.map(mapIssuanceEpochRow);
  }

  async listIssuanceAllocations(epochId: string): Promise<IssuanceAllocationRecord[]> {
    const result = await this.pool.query(
      `SELECT allocation_id, issuance_epoch_id, account_id, weighted_contribution, allocation_share, issued_tokens, created_at_ms
       FROM issuance_allocations
       WHERE issuance_epoch_id = $1
       ORDER BY issued_tokens DESC`,
      [epochId]
    );
    return result.rows.map((row) => ({
      allocationId: row.allocation_id,
      issuanceEpochId: row.issuance_epoch_id,
      accountId: row.account_id,
      weightedContribution: Number(row.weighted_contribution),
      allocationShare: Number(row.allocation_share),
      issuedTokens: Number(row.issued_tokens),
      createdAtMs: Number(row.created_at_ms)
    }));
  }

  async persistQuorumLedgerRecord(record: QuorumLedgerRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO quorum_ledger_records (
        record_id, record_type, epoch_id, coordinator_id, prev_hash, hash, payload_json, signature, created_at_ms
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (record_id) DO NOTHING`,
      [
        record.recordId,
        record.recordType,
        record.epochId,
        record.coordinatorId,
        record.prevHash,
        record.hash,
        record.payloadJson,
        record.signature,
        record.createdAtMs
      ]
    );
  }

  async listQuorumLedgerByEpoch(epochId: string): Promise<QuorumLedgerRecord[]> {
    const result = await this.pool.query(
      `SELECT record_id, record_type, epoch_id, coordinator_id, prev_hash, hash, payload_json, signature, created_at_ms
       FROM quorum_ledger_records
       WHERE epoch_id = $1
       ORDER BY created_at_ms ASC`,
      [epochId]
    );
    return result.rows.map((row) => ({
      recordId: row.record_id,
      recordType: row.record_type,
      epochId: row.epoch_id,
      coordinatorId: row.coordinator_id,
      prevHash: row.prev_hash,
      hash: row.hash,
      payloadJson: JSON.stringify(row.payload_json),
      signature: row.signature,
      createdAtMs: Number(row.created_at_ms)
    }));
  }

  async latestQuorumLedgerRecord(): Promise<QuorumLedgerRecord | null> {
    const result = await this.pool.query(
      `SELECT record_id, record_type, epoch_id, coordinator_id, prev_hash, hash, payload_json, signature, created_at_ms
       FROM quorum_ledger_records
       ORDER BY created_at_ms DESC
       LIMIT 1`
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      recordId: row.record_id,
      recordType: row.record_type,
      epochId: row.epoch_id,
      coordinatorId: row.coordinator_id,
      prevHash: row.prev_hash,
      hash: row.hash,
      payloadJson: JSON.stringify(row.payload_json),
      signature: row.signature,
      createdAtMs: Number(row.created_at_ms)
    };
  }

  async upsertBitcoinAnchor(record: BitcoinAnchorRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO bitcoin_anchor_records (
        anchor_id, epoch_id, checkpoint_hash, anchor_network, tx_ref, status, anchored_at_ms, created_at_ms, confirmations, block_hash, block_height, last_checked_at_ms, reconcile_attempts, abandoned_at_ms, anchor_provider
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
      ON CONFLICT (anchor_id) DO UPDATE SET
        tx_ref = EXCLUDED.tx_ref,
        status = EXCLUDED.status,
        anchored_at_ms = EXCLUDED.anchored_at_ms,
        confirmations = EXCLUDED.confirmations,
        block_hash = EXCLUDED.block_hash,
        block_height = EXCLUDED.block_height,
        last_checked_at_ms = EXCLUDED.last_checked_at_ms,
        reconcile_attempts = EXCLUDED.reconcile_attempts,
        abandoned_at_ms = EXCLUDED.abandoned_at_ms,
        anchor_provider = COALESCE(EXCLUDED.anchor_provider, bitcoin_anchor_records.anchor_provider)`,
      [
        record.anchorId,
        record.epochId,
        record.checkpointHash,
        record.anchorNetwork,
        record.txRef,
        record.status,
        record.anchoredAtMs ?? null,
        record.createdAtMs,
        record.confirmations ?? 0,
        record.blockHash ?? null,
        record.blockHeight ?? null,
        record.lastCheckedAtMs ?? null,
        record.reconcileAttempts ?? 0,
        record.abandonedAtMs ?? null,
        record.anchorProvider ?? null
      ]
    );
  }

  private anchorFromRow(row: Record<string, any>): BitcoinAnchorRecord {
    return {
      anchorId: row.anchor_id,
      epochId: row.epoch_id,
      checkpointHash: row.checkpoint_hash,
      anchorNetwork: row.anchor_network,
      txRef: row.tx_ref,
      status: row.status,
      anchoredAtMs: row.anchored_at_ms ? Number(row.anchored_at_ms) : undefined,
      createdAtMs: Number(row.created_at_ms),
      confirmations: row.confirmations !== undefined && row.confirmations !== null ? Number(row.confirmations) : 0,
      blockHash: row.block_hash ?? undefined,
      blockHeight: row.block_height !== undefined && row.block_height !== null ? Number(row.block_height) : undefined,
      lastCheckedAtMs: row.last_checked_at_ms ? Number(row.last_checked_at_ms) : undefined,
      reconcileAttempts: row.reconcile_attempts !== undefined && row.reconcile_attempts !== null ? Number(row.reconcile_attempts) : 0,
      abandonedAtMs: row.abandoned_at_ms !== undefined && row.abandoned_at_ms !== null ? Number(row.abandoned_at_ms) : undefined,
      anchorProvider: row.anchor_provider ?? undefined
    };
  }

  async latestAnchor(): Promise<BitcoinAnchorRecord | null> {
    const result = await this.pool.query(
      `SELECT ${ANCHOR_COLUMNS}
       FROM bitcoin_anchor_records
       ORDER BY created_at_ms DESC
       LIMIT 1`
    );
    const row = result.rows[0];
    return row ? this.anchorFromRow(row) : null;
  }

  async listAnchors(limit = 100): Promise<BitcoinAnchorRecord[]> {
    const result = await this.pool.query(
      `SELECT ${ANCHOR_COLUMNS}
       FROM bitcoin_anchor_records
       ORDER BY created_at_ms DESC
       LIMIT $1`,
      [limit]
    );
    return result.rows.map((row) => this.anchorFromRow(row));
  }

  /** #46 review: cross-instance lock so one checkpoint is broadcast at most once. */
  async withCheckpointLock<T>(checkpointHash: string, fn: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock(46, hashtext($1))", [checkpointHash]);
      try {
        return await fn();
      } finally {
        await client.query("SELECT pg_advisory_unlock(46, hashtext($1))", [checkpointHash]).catch(() => undefined);
      }
    } finally {
      client.release();
    }
  }

  /** #46 review: broadcast attempts since `sinceMs`, for the daily anchoring budget. */
  async countAnchorBroadcastsSince(sinceMs: number): Promise<number> {
    const result = await this.pool.query(
      `SELECT COUNT(*)::int AS n FROM bitcoin_anchor_records
       WHERE (created_at_ms >= $1 AND (status IN ('broadcasting', 'needs_admin') OR tx_ref ~ '^[0-9a-f]{64}$'))
          -- #109 review: an abandoned tx that confirmed anyway spent its fee when it confirmed.
          OR (created_at_ms < $1 AND abandoned_at_ms IS NOT NULL AND status IN ('pending', 'anchored')
              AND COALESCE(anchored_at_ms, last_checked_at_ms, 0) >= $1)`,
      [sinceMs]
    );
    return Number(result.rows[0]?.n ?? 0);
  }

  /** #103: rows to reconcile: in-flight broadcasts, and pending rows older than `pendingBeforeMs`. */
  async listAnchorsToReconcile(pendingBeforeMs: number, limit = 50, abandonedSinceMs?: number): Promise<BitcoinAnchorRecord[]> {
    const result = await this.pool.query(
      `SELECT ${ANCHOR_COLUMNS}
       FROM bitcoin_anchor_records
       WHERE status = 'broadcasting' OR (status = 'pending' AND created_at_ms < $1)
          OR (status = 'failed' AND abandoned_at_ms IS NOT NULL AND abandoned_at_ms >= $3)
       ORDER BY created_at_ms ASC
       LIMIT $2`,
      [pendingBeforeMs, limit, abandonedSinceMs ?? Number.MAX_SAFE_INTEGER]
    );
    return result.rows.map((row) => this.anchorFromRow(row));
  }

  /** #46: anchors awaiting confirmation depth (or re-confirmation after a reorg). */
  async listPendingAnchors(limit = 50): Promise<BitcoinAnchorRecord[]> {
    const result = await this.pool.query(
      `SELECT ${ANCHOR_COLUMNS}
       FROM bitcoin_anchor_records
       WHERE status = 'pending'
       ORDER BY created_at_ms ASC
       LIMIT $1`,
      [limit]
    );
    return result.rows.map((row) => this.anchorFromRow(row));
  }

  /**
   * #46: confirmed anchors still inside the reorg watch window (fewer than `belowConfirmations`),
   * least recently checked first, so every one of them is re-verified, not only the newest rows.
   */
  async listAnchorsToReverify(belowConfirmations: number, limit = 50): Promise<BitcoinAnchorRecord[]> {
    const result = await this.pool.query(
      `SELECT ${ANCHOR_COLUMNS}
       FROM bitcoin_anchor_records
       WHERE status = 'anchored' AND tx_ref ~ '^[0-9a-f]{64}$' AND confirmations < $1
       ORDER BY last_checked_at_ms ASC NULLS FIRST
       LIMIT $2`,
      [belowConfirmations, limit]
    );
    return result.rows.map((row) => this.anchorFromRow(row));
  }

  /** #101: newest anchor row for an epoch id (issuance epochs, `stats:<h>`, `receipts:<id>`). */
  async latestAnchorByEpoch(epochId: string): Promise<BitcoinAnchorRecord | null> {
    const result = await this.pool.query(
      `SELECT ${ANCHOR_COLUMNS}
       FROM bitcoin_anchor_records
       WHERE epoch_id = $1
       ORDER BY created_at_ms DESC
       LIMIT 1`,
      [epochId]
    );
    const row = result.rows[0];
    return row ? this.anchorFromRow(row) : null;
  }

  /**
   * #101: the newest live (non-failed, real txid) anchor of each kind (stats checkpoints,
   * receipt epochs, issuance epochs), so reorg re-checks cover every kind even when one kind
   * fills the newest rows.
   */
  async latestLiveAnchorPerKind(): Promise<BitcoinAnchorRecord[]> {
    const result = await this.pool.query(
      `SELECT DISTINCT ON (kind) ${ANCHOR_COLUMNS}
       FROM (
         SELECT *, CASE WHEN epoch_id LIKE 'stats:%' THEN 'stats' WHEN epoch_id LIKE 'receipts:%' THEN 'receipts' ELSE 'issuance' END AS kind
         FROM bitcoin_anchor_records
         WHERE status <> 'failed' AND tx_ref ~ '^[0-9a-f]{64}$'
       ) a
       ORDER BY kind, created_at_ms DESC`
    );
    return result.rows.map((row) => this.anchorFromRow(row));
  }

  async latestAnchorByCheckpoint(checkpointHash: string): Promise<BitcoinAnchorRecord | null> {
    const result = await this.pool.query(
      `SELECT ${ANCHOR_COLUMNS}
       FROM bitcoin_anchor_records
       WHERE checkpoint_hash = $1
       ORDER BY created_at_ms DESC
       LIMIT 1`,
      [checkpointHash]
    );
    const row = result.rows[0];
    return row ? this.anchorFromRow(row) : null;
  }

  async persistIssuancePayoutEvent(event: IssuancePayoutEvent): Promise<void> {
    await this.pool.query(
      `INSERT INTO issuance_payout_events (
        payout_event_id, issuance_epoch_id, account_id, payout_type, tokens, source_intent_id, created_at_ms
      ) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (payout_event_id) DO NOTHING`,
      [
        event.payoutEventId,
        event.issuanceEpochId,
        event.accountId,
        event.payoutType,
        event.tokens,
        event.sourceIntentId ?? null,
        event.createdAtMs
      ]
    );
  }

  async listIssuancePayoutEvents(epochId?: string, limit = 500): Promise<IssuancePayoutEvent[]> {
    const where = epochId ? "WHERE issuance_epoch_id = $1" : "";
    const args = epochId ? [epochId, limit] : [limit];
    const limitPosition = epochId ? "$2" : "$1";
    const result = await this.pool.query(
      `SELECT payout_event_id, issuance_epoch_id, account_id, payout_type, tokens, source_intent_id, created_at_ms
       FROM issuance_payout_events
       ${where}
       ORDER BY created_at_ms DESC
       LIMIT ${limitPosition}`,
      args
    );
    return result.rows.map((row) => ({
      payoutEventId: row.payout_event_id,
      issuanceEpochId: row.issuance_epoch_id,
      accountId: row.account_id,
      payoutType: row.payout_type,
      tokens: Number(row.tokens),
      sourceIntentId: row.source_intent_id ?? undefined,
      createdAtMs: Number(row.created_at_ms)
    }));
  }

  async upsertAgent(input: {
    agentId: string;
    os: string;
    version: string;
    mode: string;
    localModelEnabled: boolean;
    lastSeenMs: number;
    activeModel?: string;
    activeModelParamSize?: number;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO agent_registry (agent_id, os, version, mode, local_model_enabled, last_seen_ms, active_model, active_model_param_size)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (agent_id) DO UPDATE SET
         os = EXCLUDED.os,
         version = EXCLUDED.version,
         mode = EXCLUDED.mode,
         local_model_enabled = EXCLUDED.local_model_enabled,
         last_seen_ms = EXCLUDED.last_seen_ms,
         active_model = EXCLUDED.active_model,
         active_model_param_size = EXCLUDED.active_model_param_size`,
      [input.agentId, input.os, input.version, input.mode, input.localModelEnabled, input.lastSeenMs, input.activeModel ?? null, input.activeModelParamSize ?? null]
    );
  }

  async listAgentRegistry(): Promise<
    Array<{
      agentId: string;
      os: string;
      version: string;
      mode: string;
      localModelEnabled: boolean;
      lastSeenMs: number;
      activeModel: string | null;
      activeModelParamSize: number | null;
    }>
  > {
    const result = await this.pool.query(
      `SELECT agent_id, os, version, mode, local_model_enabled, last_seen_ms, active_model, active_model_param_size
       FROM agent_registry
       ORDER BY last_seen_ms DESC`
    );
    return result.rows.map((row) => ({
      agentId: row.agent_id,
      os: row.os,
      version: row.version,
      mode: row.mode,
      localModelEnabled: Boolean(row.local_model_enabled),
      lastSeenMs: Number(row.last_seen_ms),
      activeModel: row.active_model ?? null,
      activeModelParamSize: row.active_model_param_size != null ? Number(row.active_model_param_size) : null
    }));
  }

  async persistBlacklistEvent(record: BlacklistRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO blacklist_events (
        event_id, agent_id, reason_code, reason, evidence_hash_sha256, reporter_id,
        reporter_public_key_pem, reporter_signature, evidence_signature_verified, evidence_ref,
        source_coordinator_id, reported_by, timestamp_ms, expires_at_ms, prev_event_hash,
        event_hash, coordinator_signature
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
      ON CONFLICT (event_id) DO NOTHING`,
      [
        record.eventId,
        record.agentId,
        record.reasonCode,
        record.reason,
        record.evidenceHashSha256,
        record.reporterId,
        record.reporterPublicKeyPem ?? null,
        record.reporterSignature ?? null,
        record.evidenceSignatureVerified,
        record.evidenceRef ?? null,
        record.sourceCoordinatorId,
        record.reportedBy,
        record.timestampMs,
        record.expiresAtMs ?? null,
        record.prevEventHash,
        record.eventHash,
        record.coordinatorSignature
      ]
    );
  }

  async listBlacklistEvents(): Promise<BlacklistRecord[]> {
    const result = await this.pool.query(`SELECT ${BLACKLIST_COLUMNS} FROM blacklist_events ORDER BY timestamp_ms ASC`);
    return result.rows.map(blacklistRow);
  }

  /** #122: newest blacklist event for an agent, written by any coordinator on this database. */
  async latestBlacklistEvent(agentId: string): Promise<BlacklistRecord | null> {
    const result = await this.pool.query(
      `SELECT ${BLACKLIST_COLUMNS} FROM blacklist_events WHERE agent_id = $1 ORDER BY timestamp_ms DESC LIMIT 1`,
      [agentId]
    );
    return result.rows.length ? blacklistRow(result.rows[0]) : null;
  }

  /** #122: remember an agent signing key accepted at /register (shared by all coordinators). */
  async recordAgentSigningKey(agentId: string, publicKeyPem: string, coordinatorId: string, nowMs = Date.now()): Promise<void> {
    await this.pool.query(
      `INSERT INTO agent_signing_keys (agent_id, public_key_pem, coordinator_id, first_seen_ms, last_seen_ms)
       VALUES ($1,$2,$3,$4,$4)
       ON CONFLICT (agent_id, public_key_pem) DO UPDATE SET last_seen_ms = EXCLUDED.last_seen_ms`,
      [agentId, publicKeyPem, coordinatorId, nowMs]
    );
  }

  async listAgentSigningKeys(agentId: string): Promise<string[]> {
    const result = await this.pool.query(
      `SELECT public_key_pem FROM agent_signing_keys WHERE agent_id = $1 ORDER BY last_seen_ms DESC`,
      [agentId]
    );
    return result.rows.map((row) => String(row.public_key_pem));
  }

  async upsertCreditAccount(account: CreditAccount): Promise<void> {
    await this.pool.query(
      `INSERT INTO credit_accounts (account_id, display_name, owner_user_id, created_at_ms)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (account_id) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         owner_user_id = EXCLUDED.owner_user_id`,
      [account.accountId, account.displayName, account.ownerUserId, account.createdAtMs]
    );
  }

  async upsertAccountMembership(membership: AccountMembership): Promise<void> {
    await this.pool.query(
      `INSERT INTO account_memberships (account_id, user_id, role, created_at_ms)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (account_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [membership.accountId, membership.userId, membership.role, membership.createdAtMs]
    );
  }

  /** Whether two credit accounts have a member (user) in common (account_memberships). */
  async accountsShareMember(a: string, b: string): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM account_memberships x
       INNER JOIN account_memberships y ON y.user_id = x.user_id
       WHERE x.account_id = $1 AND y.account_id = $2
       LIMIT 1`,
      [a, b]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async linkAgentOwnership(input: {
    agentId: string;
    accountId: string;
    ownerUserId: string;
    machineLabel?: string;
  }): Promise<AgentOwnership> {
    const now = Date.now();
    const result = await this.pool.query(
      `INSERT INTO agent_ownership (
        agent_id, account_id, owner_user_id, machine_label, created_at_ms, updated_at_ms
      ) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (agent_id) DO UPDATE SET
        account_id = EXCLUDED.account_id,
        owner_user_id = EXCLUDED.owner_user_id,
        machine_label = EXCLUDED.machine_label,
        updated_at_ms = EXCLUDED.updated_at_ms
      RETURNING agent_id, account_id, owner_user_id, machine_label, created_at_ms, updated_at_ms`,
      [input.agentId, input.accountId, input.ownerUserId, input.machineLabel ?? null, now, now]
    );
    const row = result.rows[0];
    return {
      agentId: row.agent_id,
      accountId: row.account_id,
      ownerUserId: row.owner_user_id,
      machineLabel: row.machine_label ?? undefined,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms)
    };
  }

  async getAgentOwnership(agentId: string): Promise<AgentOwnership | null> {
    const result = await this.pool.query(
      `SELECT agent_id, account_id, owner_user_id, machine_label, created_at_ms, updated_at_ms
       FROM agent_ownership WHERE agent_id = $1`,
      [agentId]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      agentId: row.agent_id,
      accountId: row.account_id,
      ownerUserId: row.owner_user_id,
      machineLabel: row.machine_label ?? undefined,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms)
    };
  }

  async listAgentOwnershipByAccount(accountId: string): Promise<AgentOwnership[]> {
    const result = await this.pool.query(
      `SELECT agent_id, account_id, owner_user_id, machine_label, created_at_ms, updated_at_ms
       FROM agent_ownership WHERE account_id = $1 ORDER BY updated_at_ms DESC`,
      [accountId]
    );
    return result.rows.map((row) => ({
      agentId: row.agent_id,
      accountId: row.account_id,
      ownerUserId: row.owner_user_id,
      machineLabel: row.machine_label ?? undefined,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms)
    }));
  }

  async listAccountsByUser(userId: string): Promise<CreditAccount[]> {
    const result = await this.pool.query(
      `SELECT ca.account_id, ca.display_name, ca.owner_user_id, ca.created_at_ms
       FROM credit_accounts ca
       INNER JOIN account_memberships am ON am.account_id = ca.account_id
       WHERE am.user_id = $1
       ORDER BY ca.created_at_ms DESC`,
      [userId]
    );
    return result.rows.map((row) => ({
      accountId: row.account_id,
      displayName: row.display_name,
      ownerUserId: row.owner_user_id,
      createdAtMs: Number(row.created_at_ms)
    }));
  }

  async upsertOllamaRollout(record: OllamaRolloutRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO ollama_rollouts (
        rollout_id, target_type, target_id, provider, model, auto_install, status,
        requested_by, requested_at_ms, updated_at_ms, error
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (rollout_id) DO UPDATE SET
        provider = EXCLUDED.provider,
        model = EXCLUDED.model,
        auto_install = EXCLUDED.auto_install,
        status = EXCLUDED.status,
        updated_at_ms = EXCLUDED.updated_at_ms,
        error = EXCLUDED.error`,
      [
        record.rolloutId,
        record.targetType,
        record.targetId,
        record.provider,
        record.model,
        record.autoInstall,
        record.status,
        record.requestedBy,
        record.requestedAtMs,
        record.updatedAtMs,
        record.error ?? null
      ]
    );
  }

  async listOllamaRollouts(limit = 100): Promise<OllamaRolloutRecord[]> {
    const result = await this.pool.query(
      `SELECT rollout_id, target_type, target_id, provider, model, auto_install, status,
              requested_by, requested_at_ms, updated_at_ms, error
       FROM ollama_rollouts
       ORDER BY updated_at_ms DESC
       LIMIT $1`,
      [limit]
    );
    return result.rows.map((row) => ({
      rolloutId: row.rollout_id,
      targetType: row.target_type,
      targetId: row.target_id,
      provider: row.provider,
      model: row.model,
      autoInstall: Boolean(row.auto_install),
      status: row.status,
      requestedBy: row.requested_by,
      requestedAtMs: Number(row.requested_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
      error: row.error ?? undefined
    }));
  }

  /**
   * Remote model control audit (src/swarm/coordinator/model-control.ts): one row per owner command,
   * kept in ollama_rollouts with target_type "model-control" (provider = the action, model = its
   * arguments, requested_by = the owning account).
   */
  async upsertModelControlAudit(row: {
    commandId: string;
    agentId: string;
    action: string;
    args: string;
    status: string;
    accountId: string;
    requestedAtMs: number;
    updatedAtMs: number;
    error?: string;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO ollama_rollouts (
        rollout_id, target_type, target_id, provider, model, auto_install, status,
        requested_by, requested_at_ms, updated_at_ms, error
      ) VALUES ($1,'model-control',$2,$3,$4,false,$5,$6,$7,$8,$9)
      ON CONFLICT (rollout_id) DO UPDATE SET
        status = EXCLUDED.status,
        updated_at_ms = EXCLUDED.updated_at_ms,
        error = EXCLUDED.error
      WHERE ollama_rollouts.target_type = 'model-control' AND ollama_rollouts.target_id = EXCLUDED.target_id`,
      [row.commandId, row.agentId, row.action, row.args, row.status, row.accountId, row.requestedAtMs, row.updatedAtMs, row.error ?? null]
    );
  }

  async listModelControlAudit(agentId: string, limit = 25): Promise<Array<{
    commandId: string;
    agentId: string;
    action: string;
    args: string;
    status: string;
    accountId: string;
    requestedAtMs: number;
    updatedAtMs: number;
    error?: string;
  }>> {
    const result = await this.pool.query(
      `SELECT rollout_id, target_id, provider, model, status, requested_by, requested_at_ms, updated_at_ms, error
       FROM ollama_rollouts
       WHERE target_type = 'model-control' AND target_id = $1
       ORDER BY requested_at_ms DESC
       LIMIT $2`,
      [agentId, limit]
    );
    return result.rows.map((row) => ({
      commandId: row.rollout_id,
      agentId: row.target_id,
      action: row.provider,
      args: row.model,
      status: row.status,
      accountId: row.requested_by,
      requestedAtMs: Number(row.requested_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
      error: row.error ?? undefined
    }));
  }

  /* ── Staged Rollout Policies ──────────────────────────── */

  async upsertRolloutPolicy(policy: RolloutPolicy): Promise<void> {
    await this.pool.query(
      `INSERT INTO rollout_policies (
        rollout_id, model_id, target_provider, stage, canary_percent, batch_size,
        batch_interval_ms, health_check_required, auto_promote,
        rollback_on_failure_percent, created_at_ms, updated_at_ms
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      ON CONFLICT (rollout_id) DO UPDATE SET
        stage = EXCLUDED.stage,
        canary_percent = EXCLUDED.canary_percent,
        batch_size = EXCLUDED.batch_size,
        batch_interval_ms = EXCLUDED.batch_interval_ms,
        health_check_required = EXCLUDED.health_check_required,
        auto_promote = EXCLUDED.auto_promote,
        rollback_on_failure_percent = EXCLUDED.rollback_on_failure_percent,
        updated_at_ms = EXCLUDED.updated_at_ms`,
      [
        policy.rolloutId,
        policy.modelId,
        policy.targetProvider,
        policy.stage,
        policy.canaryPercent,
        policy.batchSize,
        policy.batchIntervalMs,
        policy.healthCheckRequired,
        policy.autoPromote,
        policy.rollbackOnFailurePercent,
        policy.createdAtMs,
        policy.updatedAtMs
      ]
    );
  }

  async getRolloutPolicy(rolloutId: string): Promise<RolloutPolicy | null> {
    const result = await this.pool.query(
      `SELECT rollout_id, model_id, target_provider, stage, canary_percent, batch_size,
              batch_interval_ms, health_check_required, auto_promote,
              rollback_on_failure_percent, created_at_ms, updated_at_ms
       FROM rollout_policies WHERE rollout_id = $1`,
      [rolloutId]
    );
    if (result.rows.length === 0) return null;
    const row = result.rows[0];
    return {
      rolloutId: row.rollout_id,
      modelId: row.model_id,
      targetProvider: row.target_provider,
      stage: row.stage as RolloutStage,
      canaryPercent: Number(row.canary_percent),
      batchSize: Number(row.batch_size),
      batchIntervalMs: Number(row.batch_interval_ms),
      healthCheckRequired: Boolean(row.health_check_required),
      autoPromote: Boolean(row.auto_promote),
      rollbackOnFailurePercent: Number(row.rollback_on_failure_percent),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms)
    };
  }

  async listRolloutPolicies(limit = 100): Promise<RolloutPolicy[]> {
    const result = await this.pool.query(
      `SELECT rollout_id, model_id, target_provider, stage, canary_percent, batch_size,
              batch_interval_ms, health_check_required, auto_promote,
              rollback_on_failure_percent, created_at_ms, updated_at_ms
       FROM rollout_policies
       ORDER BY updated_at_ms DESC
       LIMIT $1`,
      [limit]
    );
    return result.rows.map((row) => ({
      rolloutId: row.rollout_id,
      modelId: row.model_id,
      targetProvider: row.target_provider,
      stage: row.stage as RolloutStage,
      canaryPercent: Number(row.canary_percent),
      batchSize: Number(row.batch_size),
      batchIntervalMs: Number(row.batch_interval_ms),
      healthCheckRequired: Boolean(row.health_check_required),
      autoPromote: Boolean(row.auto_promote),
      rollbackOnFailurePercent: Number(row.rollback_on_failure_percent),
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms)
    }));
  }

  async updateRolloutStage(rolloutId: string, stage: RolloutStage): Promise<void> {
    await this.pool.query(
      `UPDATE rollout_policies SET stage = $1, updated_at_ms = $2 WHERE rollout_id = $3`,
      [stage, Date.now(), rolloutId]
    );
  }

  /* ── Agent Rollout States ─────────────────────────────── */

  async upsertAgentRolloutState(state: AgentRolloutState): Promise<void> {
    await this.pool.query(
      `INSERT INTO agent_rollout_states (
        rollout_id, agent_id, status, model_version, updated_at_ms, error
      ) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (rollout_id, agent_id) DO UPDATE SET
        status = EXCLUDED.status,
        model_version = EXCLUDED.model_version,
        updated_at_ms = EXCLUDED.updated_at_ms,
        error = EXCLUDED.error`,
      [
        state.rolloutId,
        state.agentId,
        state.status,
        state.modelVersion,
        state.updatedAtMs,
        state.error ?? null
      ]
    );
  }

  async listAgentRolloutStates(rolloutId: string): Promise<AgentRolloutState[]> {
    const result = await this.pool.query(
      `SELECT rollout_id, agent_id, status, model_version, updated_at_ms, error
       FROM agent_rollout_states WHERE rollout_id = $1
       ORDER BY updated_at_ms DESC`,
      [rolloutId]
    );
    return result.rows.map((row) => ({
      rolloutId: row.rollout_id,
      agentId: row.agent_id,
      status: row.status as AgentRolloutStatus,
      modelVersion: row.model_version,
      updatedAtMs: Number(row.updated_at_ms),
      error: row.error ?? undefined
    }));
  }

  async upsertWalletAccount(wallet: WalletAccount): Promise<void> {
    await this.callbackPinStore().resetCallbackPins(wallet.accountId, wallet.payoutAddress ?? null);
    await this.pool.query(
      `INSERT INTO wallet_accounts (
        account_id, wallet_type, network, xpub, ln_node_pubkey, payout_address, encrypted_secret_ref, created_at_ms
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (account_id) DO UPDATE SET
        wallet_type = EXCLUDED.wallet_type,
        network = EXCLUDED.network,
        xpub = EXCLUDED.xpub,
        ln_node_pubkey = EXCLUDED.ln_node_pubkey,
        payout_address = EXCLUDED.payout_address,
        encrypted_secret_ref = EXCLUDED.encrypted_secret_ref,
        payout_invalidated_at_ms = CASE WHEN EXCLUDED.payout_address IS NULL THEN wallet_accounts.payout_invalidated_at_ms ELSE NULL END`,
      [
        wallet.accountId,
        wallet.walletType,
        wallet.network,
        wallet.xpub ?? null,
        wallet.lnNodePubkey ?? null,
        wallet.payoutAddress ?? null,
        wallet.encryptedSecretRef ?? null,
        wallet.createdAtMs
      ]
    );
  }

  async getWalletAccount(accountId: string): Promise<WalletAccount | null> {
    const result = await this.pool.query(
      `SELECT account_id, wallet_type, network, xpub, ln_node_pubkey, payout_address, encrypted_secret_ref, created_at_ms, payout_invalidated_at_ms
       FROM wallet_accounts WHERE account_id = $1`,
      [accountId]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      accountId: row.account_id,
      walletType: row.wallet_type,
      network: row.network,
      xpub: row.xpub ?? undefined,
      lnNodePubkey: row.ln_node_pubkey ?? undefined,
      payoutAddress: row.payout_address ?? undefined,
      encryptedSecretRef: row.encrypted_secret_ref ?? undefined,
      createdAtMs: Number(row.created_at_ms),
      payoutInvalidatedAtMs: row.payout_invalidated_at_ms ? Number(row.payout_invalidated_at_ms) : undefined
    };
  }

  async upsertPaymentIntent(intent: PaymentIntent): Promise<void> {
    await this.pool.query(
      `INSERT INTO payment_intents (
        intent_id, account_id, coordinator_id, wallet_type, network, invoice_ref, amount_sats,
        coordinator_fee_bps, coordinator_fee_sats, net_sats, quoted_credits, status, created_at_ms,
        settled_at_ms, tx_ref, payment_hash
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
      ON CONFLICT (intent_id) DO UPDATE SET
        -- never move a settled intent back (settlement goes through settlePaymentIntentAtomic)
        status = CASE WHEN payment_intents.status = 'settled' THEN payment_intents.status ELSE EXCLUDED.status END,
        settled_at_ms = COALESCE(payment_intents.settled_at_ms, EXCLUDED.settled_at_ms),
        tx_ref = COALESCE(payment_intents.tx_ref, EXCLUDED.tx_ref),
        payment_hash = COALESCE(payment_intents.payment_hash, EXCLUDED.payment_hash)`,
      [
        intent.intentId,
        intent.accountId,
        intent.coordinatorId,
        intent.walletType,
        intent.network,
        intent.invoiceRef,
        intent.amountSats,
        intent.coordinatorFeeBps,
        intent.coordinatorFeeSats,
        intent.netSats,
        intent.quotedCredits,
        intent.status,
        intent.createdAtMs,
        intent.settledAtMs ?? null,
        intent.txRef ?? null,
        intent.paymentHash ?? null
      ]
    );
  }

  /**
   * #42: atomic settle. Status CAS (created -> settled) and the
   * `credit_purchase:<intentId>` credit row are written in one transaction, so
   * concurrent webhook/reconcile/confirm calls (or a replay after restart)
   * credit at most once. `fromExpired` (late-settlement recovery) also moves an intent marked
   * expired whose invoice the node reports paid: still once, as the status CAS, the unique payment
   * hash per intent and the unique credit_purchase reason all hold.
   */
  async settlePaymentIntentAtomic(
    intentId: string,
    txRef: string,
    paymentHash?: string,
    opts?: { fromExpired?: boolean }
  ): Promise<{ status: "settled" | "already"; intent?: PaymentIntent }> {
    const client = await this.pool.connect();
    const now = Date.now();
    try {
      await client.query("BEGIN");
      const upd = await client.query(
        `UPDATE payment_intents
            SET status = 'settled', settled_at_ms = $2, tx_ref = $3, payment_hash = COALESCE(payment_hash, $4)
          WHERE intent_id = $1 AND (status = 'created' OR ($5::boolean AND status = 'expired'))
          RETURNING account_id, quoted_credits`,
        [intentId, now, txRef, paymentHash ?? null, opts?.fromExpired === true]
      );
      if ((upd.rowCount ?? 0) === 0) {
        await client.query("COMMIT");
        return { status: "already", intent: (await this.getPaymentIntent(intentId)) ?? undefined };
      }
      // #155: credit the account and amount stored on the intent (quoted_credits stays NUMERIC
      // end to end), never caller-supplied values. A zero quote settles without a credit row.
      const { account_id: accountId, quoted_credits: credits } = upd.rows[0];
      await client.query(
        `INSERT INTO credit_transactions (
           tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms
         ) SELECT $1,$2,'earn',$3::numeric,$4,NULL,$5 WHERE $3::numeric > 0`,
        [randomUUID(), accountId, credits, `credit_purchase:${intentId}`, now]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    return { status: "settled", intent: (await this.getPaymentIntent(intentId)) ?? undefined };
  }

  async getPaymentIntent(intentId: string): Promise<PaymentIntent | null> {
    const result = await this.pool.query(
      `SELECT intent_id, account_id, coordinator_id, wallet_type, network, invoice_ref, amount_sats,
              coordinator_fee_bps, coordinator_fee_sats, net_sats, quoted_credits, status, created_at_ms,
              settled_at_ms, tx_ref, payment_hash
       FROM payment_intents WHERE intent_id = $1`,
      [intentId]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      intentId: row.intent_id,
      accountId: row.account_id,
      coordinatorId: row.coordinator_id,
      walletType: row.wallet_type,
      network: row.network,
      invoiceRef: row.invoice_ref,
      amountSats: Number(row.amount_sats),
      coordinatorFeeBps: Number(row.coordinator_fee_bps),
      coordinatorFeeSats: Number(row.coordinator_fee_sats),
      netSats: Number(row.net_sats),
      quotedCredits: Number(row.quoted_credits),
      status: row.status,
      createdAtMs: Number(row.created_at_ms),
      settledAtMs: row.settled_at_ms ? Number(row.settled_at_ms) : undefined,
      txRef: row.tx_ref ?? undefined,
      paymentHash: row.payment_hash ?? undefined
    };
  }

  async listPaymentIntentsByAccount(accountId: string, limit = 50): Promise<PaymentIntent[]> {
    const result = await this.pool.query(
      `SELECT intent_id, account_id, coordinator_id, wallet_type, network, invoice_ref, amount_sats,
              coordinator_fee_bps, coordinator_fee_sats, net_sats, quoted_credits, status, created_at_ms,
              settled_at_ms, tx_ref
       FROM payment_intents
       WHERE account_id = $1
       ORDER BY created_at_ms DESC
       LIMIT $2`,
      [accountId, limit]
    );
    return result.rows.map((row) => ({
      intentId: row.intent_id,
      accountId: row.account_id,
      coordinatorId: row.coordinator_id,
      walletType: row.wallet_type,
      network: row.network,
      invoiceRef: row.invoice_ref,
      amountSats: Number(row.amount_sats),
      coordinatorFeeBps: Number(row.coordinator_fee_bps),
      coordinatorFeeSats: Number(row.coordinator_fee_sats),
      netSats: Number(row.net_sats),
      quotedCredits: Number(row.quoted_credits),
      status: row.status,
      createdAtMs: Number(row.created_at_ms),
      settledAtMs: row.settled_at_ms ? Number(row.settled_at_ms) : undefined,
      txRef: row.tx_ref ?? undefined
    }));
  }

  async upsertPriceEpoch(record: PriceEpochRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO price_epochs (
        epoch_id, coordinator_id, resource_class, price_per_compute_unit_sats, supply_index,
        demand_index, negotiated_with_json, signature, created_at_ms
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (epoch_id) DO NOTHING`,
      [
        record.epochId,
        record.coordinatorId,
        record.resourceClass,
        record.pricePerComputeUnitSats,
        record.supplyIndex,
        record.demandIndex,
        JSON.stringify(record.negotiatedWith),
        record.signature,
        record.createdAtMs
      ]
    );
  }

  /** Daily rate oracle epochs (sats per CPU/GPU hour from market data). Full epoch kept as JSON. */
  async upsertRateEpoch(epoch: RateEpoch): Promise<void> {
    await this.pool.query(
      `INSERT INTO rate_epochs (
         epoch_id, created_at_ms, btc_usd, usd_per_cpu_hour, usd_per_gpu_hour, sats_per_cpu_hour,
         sats_per_gpu_hour, msat_per_credit, markup_bps, status, payload_json
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (epoch_id) DO NOTHING`,
      [
        epoch.epochId,
        epoch.createdAtMs,
        epoch.btcUsd,
        epoch.usdPerCpuHour,
        epoch.usdPerGpuHour,
        epoch.satsPerCpuHour,
        epoch.satsPerGpuHour,
        epoch.msatPerCredit,
        epoch.markupBps,
        epoch.status,
        JSON.stringify(epoch)
      ]
    );
  }

  async latestRateEpoch(): Promise<RateEpoch | null> {
    const result = await this.pool.query(`SELECT payload_json FROM rate_epochs ORDER BY created_at_ms DESC LIMIT 1`);
    const row = result.rows[0];
    return row ? (row.payload_json as RateEpoch) : null;
  }

  async listRateEpochs(limit = 30): Promise<RateEpoch[]> {
    const result = await this.pool.query(`SELECT payload_json FROM rate_epochs ORDER BY created_at_ms DESC LIMIT $1`, [limit]);
    return result.rows.map((r) => r.payload_json as RateEpoch);
  }

  // ── Payouts ──
  /** Sats (msat) the node received from settled purchases (gross; the fee share is credited to the fee pool separately). */
  async receivedPurchaseMsat(): Promise<number> {
    const r = await this.pool.query(`SELECT COALESCE(SUM(amount_sats), 0) AS sats FROM payment_intents WHERE status = 'settled'`);
    return Number(r.rows[0]?.sats ?? 0) * 1000;
  }

  async payoutsTotalMsat(filter: { accountId?: string; statuses: Array<PayoutRecord["status"]> }): Promise<number> {
    const params: unknown[] = [filter.statuses];
    let where = `status = ANY($1)`;
    if (filter.accountId) {
      params.push(filter.accountId);
      where += ` AND account_id = $2`;
    }
    const r = await this.pool.query(`SELECT COALESCE(SUM(amount_msat + fee_msat), 0) AS msat FROM payouts WHERE ${where}`, params);
    return Number(r.rows[0]?.msat ?? 0);
  }

  /**
   * Reserve a payout atomically: under the payout locks and the account's credit lock, recheck
   * payable (earned − paid/pending, capped at the credit balance) against amount + fee cap and the
   * coordinator's capacity, then insert the pending row and its credit debit together.
   * A duplicate payment hash is rejected by the unique index, so one invoice is never paid twice.
   * Earned counts only rows matured at `maturedAtOrBeforeMs` (earnings hold; undefined = all).
   */
  async reservePayout(
    payout: PayoutRecord,
    capacityMsat: (paidOrPendingAllMsat: number) => number,
    limits?: ReservationLimits,
    maturedAtOrBeforeMs?: number
  ): Promise<ReserveResult> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Global first, then per account (fixed order, no deadlock). The global lock makes the capacity
      // and 24 h cap sums exact across concurrent requests and coordinators sharing this database.
      await client.query("SELECT pg_advisory_xact_lock($1, $2)", [PAYOUT_LOCK_NAMESPACE, PAYOUT_GLOBAL_LOCK_KEY]);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`payout:${payout.accountId}`]);
      // The account's credit lock last (debitCredits and applyBleTransfer take only this one), so a
      // spend cannot slip between the balance read below and the payout's debit row.
      await client.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [CREDIT_LOCK_NAMESPACE, payout.accountId]);
      const earned = await client.query(EARNED_MSAT_SQL, [payout.accountId, maturedAtOrBeforeMs ?? null]);
      const spent = await client.query(`SELECT COALESCE(SUM(${OUTFLOW_SQL}), 0) AS msat FROM payouts WHERE account_id = $1 AND status IN ('paid','pending')`, [payout.accountId]);
      // Bought cSats only: plan cSats are spent on the network, never withdrawn (src/db/plan-ledger.ts).
      const bal = await client.query(BOUGHT_BALANCE_SQL, [payout.accountId]);
      const held = await client.query(HELD_EARN_CREDITS_SQL, [payout.accountId, maturedAtOrBeforeMs ?? null]);
      const payable = withdrawableMsat(Number(earned.rows[0]?.msat ?? 0), Number(spent.rows[0]?.msat ?? 0), Number(bal.rows[0]?.bought ?? 0), Number(held.rows[0]?.credits ?? 0));
      // Amount and the routing-fee cap both come out of payable, as the debit row below takes both.
      if (payout.amountMsat + payout.maxFeeMsat > payable) {
        await client.query("ROLLBACK");
        return { ok: false, code: "insufficient_payable", payableMsat: Math.max(0, payable) };
      }
      const all = await client.query(`SELECT COALESCE(SUM(amount_msat + fee_msat), 0) AS msat FROM payouts WHERE status IN ('paid','pending')`);
      if (payout.amountMsat + payout.maxFeeMsat > capacityMsat(Number(all.rows[0]?.msat ?? 0))) {
        await client.query("ROLLBACK");
        return { ok: false, code: "coordinator_capacity" };
      }
      if (limits) {
        const w = await client.query(
          `SELECT COALESCE(SUM(${OUTFLOW_SQL}) FILTER (WHERE account_id = $2), 0) AS account_msat, COALESCE(SUM(${OUTFLOW_SQL}), 0) AS global_msat
           FROM payouts WHERE status IN ('paid','pending') AND created_at_ms >= $1`,
          [limits.sinceMs, payout.accountId]
        );
        const violation = limits.check({ accountWindowMsat: Number(w.rows[0]?.account_msat ?? 0), globalWindowMsat: Number(w.rows[0]?.global_msat ?? 0) });
        if (violation) {
          await client.query("ROLLBACK");
          return { ok: false, code: violation.code, violation };
        }
      }
      const ins = await client.query(
        `INSERT INTO payouts (payout_id, account_id, coordinator_id, kind, bolt11, payment_hash, amount_msat, fee_msat, max_fee_msat, status, destination, created_at_ms, batch_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,'pending',$9,$10,$11) ON CONFLICT (payment_hash) DO NOTHING RETURNING payout_id`,
        [payout.payoutId, payout.accountId, payout.coordinatorId, payout.kind, payout.bolt11, payout.paymentHash, payout.amountMsat, payout.maxFeeMsat, payout.destination ?? null, payout.createdAtMs, payout.batchId ?? null]
      );
      if ((ins.rowCount ?? 0) === 0) {
        await client.query("ROLLBACK");
        return { ok: false, code: "duplicate_invoice" };
      }
      // The withdrawal consumes the credit balance (amount + fee cap) in the same transaction;
      // settlePayout gives back what the payout did not use. msat stays NULL: the payouts row is
      // already what lowers earned-minus-paid, so the sats are not counted out twice.
      await client.query(
        `INSERT INTO credit_transactions (tx_id, account_id, tx_type, credits, reason, timestamp_ms)
         VALUES ($1,$2,'spend',$3,$4,$5)`,
        [payoutDebitTxId(payout.payoutId), payout.accountId, msatToCredits(payout.amountMsat + payout.maxFeeMsat), payoutDebitTxId(payout.payoutId), payout.createdAtMs]
      );
      await client.query("COMMIT");
      return { ok: true };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Settle a pending payout and, in the same transaction, give back the part of its reservation
   * debit it did not use (all of it on failure, the unused fee cap when paid). Only a row that is
   * still pending changes, and the adjustment rows have fixed tx ids, so a repeat is a no-op.
   * Rows reserved before payouts debited credits have no debit row and get no adjustment.
   */
  async settlePayout(payoutId: string, outcome: { status: "paid"; feeMsat: number; preimage?: string } | { status: "failed"; error: string }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const now = Date.now();
      const feeMsat = outcome.status === "paid" ? Math.max(0, Math.floor(outcome.feeMsat)) : 0;
      const upd =
        outcome.status === "paid"
          ? await client.query(
              `UPDATE payouts SET status = 'paid', fee_msat = $2, preimage = $3, settled_at_ms = $4, error = NULL WHERE payout_id = $1 AND status = 'pending' RETURNING account_id, amount_msat`,
              [payoutId, feeMsat, outcome.preimage ?? null, now]
            )
          : await client.query(
              `UPDATE payouts SET status = 'failed', error = $2, settled_at_ms = $3 WHERE payout_id = $1 AND status = 'pending' RETURNING account_id, amount_msat`,
              [payoutId, outcome.error.slice(0, 500), now]
            );
      const row = upd.rows[0];
      if (row) {
        const debit = await client.query(`SELECT credits FROM credit_transactions WHERE tx_id = $1 AND tx_type = 'spend'`, [payoutDebitTxId(payoutId)]);
        if (debit.rows[0]) {
          const debitMsat = creditsToMsat(Number(debit.rows[0].credits));
          const back = payoutSettlementRefundMsat(
            debitMsat,
            outcome.status === "paid" ? { status: "paid", amountMsat: Number(row.amount_msat), feeMsat } : { status: "failed" }
          );
          if (back !== 0) {
            const txId = back > 0 ? payoutRefundTxId(payoutId) : payoutFeeExcessTxId(payoutId);
            await client.query(
              `INSERT INTO credit_transactions (tx_id, account_id, tx_type, credits, reason, timestamp_ms)
               VALUES ($1,$2,$3,$4,$1,$5) ON CONFLICT (tx_id) DO NOTHING`,
              [txId, row.account_id, back > 0 ? "earn" : "spend", msatToCredits(Math.abs(back)), now]
            );
          }
        }
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async listPayouts(accountId: string, limit = 50): Promise<PayoutRecord[]> {
    const r = await this.pool.query(`SELECT * FROM payouts WHERE account_id = $1 ORDER BY created_at_ms DESC LIMIT $2`, [accountId, limit]);
    return r.rows.map(rowToPayout);
  }

  /**
   * Paid payouts settled in [fromMs, toMs), each with the BTC/USD of the latest rate epoch at or
   * before it settled (src/economy/payout-annual.ts). Read-only; for host tax reporting.
   */
  async annualPayoutRows(fromMs: number, toMs: number, accountId?: string): Promise<AnnualPayoutRow[]> {
    const r = await this.pool.query(
      `SELECT p.payout_id, p.account_id, p.kind, p.amount_msat, COALESCE(p.settled_at_ms, p.created_at_ms) AS at_ms, e.btc_usd
       FROM payouts p
       LEFT JOIN LATERAL (
         SELECT re.btc_usd FROM rate_epochs re WHERE re.created_at_ms <= COALESCE(p.settled_at_ms, p.created_at_ms) ORDER BY re.created_at_ms DESC LIMIT 1
       ) e ON true
       WHERE p.status = 'paid' AND COALESCE(p.settled_at_ms, p.created_at_ms) >= $1 AND COALESCE(p.settled_at_ms, p.created_at_ms) < $2
         AND ($3::text IS NULL OR p.account_id = $3)
       ORDER BY at_ms`,
      [fromMs, toMs, accountId ?? null]
    );
    return r.rows.map((row) => ({
      payoutId: String(row.payout_id),
      accountId: String(row.account_id),
      kind: String(row.kind),
      amountMsat: Number(row.amount_msat),
      settledAtMs: Number(row.at_ms),
      btcUsd: row.btc_usd === null || row.btc_usd === undefined ? null : Number(row.btc_usd)
    }));
  }

  // ── Payout safeguards: kill switch, fee-pool lock, reconciliation reads ──
  async getPayoutPause(): Promise<PayoutPauseState | null> {
    const r = await this.pool.query(`SELECT value_json FROM payout_controls WHERE control_key = 'pause'`);
    return (r.rows[0]?.value_json as PayoutPauseState | undefined) ?? null;
  }

  async setPayoutPause(state: PayoutPauseState): Promise<void> {
    await this.pool.query(
      `INSERT INTO payout_controls (control_key, value_json, updated_at_ms) VALUES ('pause', $1, $2)
       ON CONFLICT (control_key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at_ms = EXCLUDED.updated_at_ms`,
      [JSON.stringify(state), Date.now()]
    );
  }

  /** payout-reconcile.ts: the last reconciliation snapshot, shared by every coordinator on this database. */
  async loadReconcileSnapshot(): Promise<ReconcileSnapshot | null> {
    const r = await this.pool.query(`SELECT value_json FROM payout_controls WHERE control_key = 'reconcile_snapshot'`);
    const v = r.rows[0]?.value_json as ReconcileSnapshot | undefined;
    return v && Number.isFinite(v.atMs) && Number.isFinite(v.nodeTotalMsat) && Number.isFinite(v.outflowMsat) && Number.isFinite(v.receivedMsat) ? v : null;
  }

  async saveReconcileSnapshot(snapshot: ReconcileSnapshot): Promise<void> {
    await this.pool.query(
      `INSERT INTO payout_controls (control_key, value_json, updated_at_ms) VALUES ('reconcile_snapshot', $1, $2)
       ON CONFLICT (control_key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at_ms = EXCLUDED.updated_at_ms
       WHERE payout_controls.updated_at_ms <= EXCLUDED.updated_at_ms`,
      [JSON.stringify(snapshot), snapshot.atMs]
    );
  }

  /** payout-schedule.ts: claim a periodic payout job run (one row per key in payout_controls). */
  async claimPayoutRun(key: string, nowMs: number, minIntervalMs: number): Promise<boolean> {
    const r = await this.pool.query(
      `INSERT INTO payout_controls (control_key, value_json, updated_at_ms) VALUES ($1, $2, $3)
       ON CONFLICT (control_key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at_ms = EXCLUDED.updated_at_ms
       WHERE payout_controls.updated_at_ms <= $4
       RETURNING control_key`,
      [`run:${key}`, JSON.stringify({ lastRunAtMs: nowMs }), nowMs, nowMs - minIntervalMs]
    );
    return (r.rowCount ?? 0) > 0;
  }

  /**
   * Session advisory lock on a dedicated connection; try-lock, so a second coordinator returns at
   * once instead of queueing a duplicate run. Released in finally (and by Postgres if the connection dies).
   */
  /** billing-sweep.ts: session try-lock per coordinator id, so two instances never sweep its billing together. */
  async withTaskBillingSweepLock<T>(coordinatorId: string, fn: () => Promise<T>): Promise<{ acquired: true; value: T } | { acquired: false }> {
    const client = await this.pool.connect();
    let held = false;
    try {
      const r = await client.query("SELECT pg_try_advisory_lock($1, hashtext($2)) AS got", [TASK_BILLING_SWEEP_LOCK_NAMESPACE, coordinatorId]);
      held = r.rows[0]?.got === true;
      if (!held) return { acquired: false };
      return { acquired: true, value: await fn() };
    } finally {
      if (held) await client.query("SELECT pg_advisory_unlock($1, hashtext($2))", [TASK_BILLING_SWEEP_LOCK_NAMESPACE, coordinatorId]).catch(() => undefined);
      client.release();
    }
  }

  async withFeePoolLock<T>(fn: () => Promise<T>): Promise<FeePoolLockResult<T>> {
    const client = await this.pool.connect();
    let held = false;
    try {
      const r = await client.query("SELECT pg_try_advisory_lock($1, $2) AS got", [FEE_POOL_LOCK_NAMESPACE, FEE_POOL_LOCK_KEY]);
      held = r.rows[0]?.got === true;
      if (!held) return { acquired: false };
      return { acquired: true, value: await fn() };
    } finally {
      if (held) await client.query("SELECT pg_advisory_unlock($1, $2)", [FEE_POOL_LOCK_NAMESPACE, FEE_POOL_LOCK_KEY]).catch(() => undefined);
      client.release();
    }
  }

  /**
   * #115: run the periodic ledger reconciliation for one window at most once across every
   * coordinator on this database: a session try-lock serialises runs, and the window row makes a
   * second coordinator (or a later timer tick in the same window) skip instead of alerting again.
   */
  async withLedgerVerifyWindow<T extends { ok: boolean; mismatches: number }>(
    windowStartMs: number,
    coordinatorId: string,
    fn: () => Promise<T>
  ): Promise<{ ran: false; reason: "locked" | "already_ran" } | { ran: true; value: T }> {
    const client = await this.pool.connect();
    let held = false;
    try {
      const r = await client.query("SELECT pg_try_advisory_lock($1, $2) AS got", [LEDGER_VERIFY_LOCK_NAMESPACE, LEDGER_VERIFY_LOCK_KEY]);
      held = r.rows[0]?.got === true;
      if (!held) return { ran: false, reason: "locked" };
      const claimed = await client.query(
        `INSERT INTO ledger_verifications (window_start_ms, coordinator_id, started_at_ms) VALUES ($1, $2, $3) ON CONFLICT (window_start_ms) DO NOTHING`,
        [windowStartMs, coordinatorId, Date.now()]
      );
      if ((claimed.rowCount ?? 0) === 0) return { ran: false, reason: "already_ran" };
      const value = await fn();
      await client.query(
        `UPDATE ledger_verifications SET finished_at_ms = $2, ok = $3, mismatches = $4, summary_json = $5 WHERE window_start_ms = $1`,
        [windowStartMs, Date.now(), value.ok, value.mismatches, JSON.stringify(value)]
      );
      return { ran: true, value };
    } finally {
      if (held) await client.query("SELECT pg_advisory_unlock($1, $2)", [LEDGER_VERIFY_LOCK_NAMESPACE, LEDGER_VERIFY_LOCK_KEY]).catch(() => undefined);
      client.release();
    }
  }

  /**
   * #115: everything the ledger reconciliation (src/ledger/reconcile.ts) reads, in one
   * REPEATABLE READ READ ONLY snapshot so concurrent accruals can't show up half-written.
   */
  async ledgerReconcileInput(feePoolAccountId: string): Promise<ReconcileInput> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const balances = await client.query(
        `SELECT account_id,
                COALESCE(SUM(CASE WHEN tx_type = 'spend' THEN 0 ELSE credits END), 0)::text AS earned,
                COALESCE(SUM(CASE WHEN tx_type = 'spend' THEN credits ELSE 0 END), 0)::text AS spent,
                COUNT(*)::int AS rows,
                COALESCE(SUM(CASE WHEN tx_type = 'spend' THEN -credits ELSE credits END) FILTER (WHERE bucket = 'plan'), 0)::text AS plan
           FROM credit_transactions GROUP BY account_id`
      );
      const reports = await client.query(`SELECT report_id, account_id, task_id FROM compute_contribution_reports`);
      const accruals = await client.query(
        `SELECT id, subtask_id, task_id, actor_id, coordinator_id, payload_json FROM stats_ledger_records WHERE event_type = 'earnings_accrual'`
      );
      const earn = await client.query(
        `SELECT account_id, related_task_id, COUNT(*)::int AS rows, SUM(credits)::text AS credits,
                SUM(msat)::text AS msat, COUNT(msat)::int AS msat_rows
           FROM credit_transactions
          WHERE tx_type = 'earn' AND reason = 'compute_contribution'
          GROUP BY account_id, related_task_id`
      );
      const fees = await client.query(
        `SELECT substring(reason FROM 13) AS task_id, COUNT(*)::int AS rows, SUM(msat)::text AS msat
           FROM credit_transactions
          WHERE account_id = $1 AND tx_type = 'earn' AND reason LIKE 'network\_fee:%'
          GROUP BY reason`,
        [feePoolAccountId]
      );
      const routing = await client.query(
        `SELECT related_task_id AS task_id, COUNT(*)::int AS rows, SUM(msat)::text AS msat
           FROM credit_transactions
          WHERE tx_type = 'earn' AND reason LIKE 'routing\_fee:%' AND related_task_id IS NOT NULL
          GROUP BY related_task_id`
      );
      const projections = await client.query(`SELECT account_id, total_credits FROM coordinator_earnings_projection`);
      // Per task with a reserve: reserved vs paid out (work + network fee) vs refunded.
      const taskReserves = await client.query(
        `WITH reserve AS (
           SELECT related_task_id AS task_id, SUM(credits) AS reserved FROM credit_transactions
            WHERE tx_type = 'spend' AND reason IN ('task_reserve', 'inference_reserve') AND related_task_id IS NOT NULL GROUP BY 1),
         work AS (
           SELECT COALESCE(related_task_id, substring(reason FROM 13)) AS task_id, SUM(credits) AS paid FROM credit_transactions
            WHERE tx_type = 'earn' AND (reason = 'compute_contribution' OR reason LIKE 'network\\_fee:%' OR reason LIKE 'routing\\_fee:%') GROUP BY 1),
         refund AS (
           SELECT substring(reason FROM 20) AS task_id, SUM(credits) AS refunded FROM credit_transactions
            WHERE tx_type = 'earn' AND reason LIKE 'task\\_submit\\_refund:%' GROUP BY 1)
         SELECT r.task_id, r.reserved::text AS reserved, COALESCE(w.paid, 0)::text AS paid, COALESCE(f.refunded, 0)::text AS refunded
           FROM reserve r LEFT JOIN work w ON w.task_id = r.task_id LEFT JOIN refund f ON f.task_id = r.task_id`
      );
      const reservations = await client.query(
        `SELECT reservation_id, record_json FROM compute_reservations WHERE record_json->>'status' = 'ended'`
      );
      const chainCount = await client.query(`SELECT COUNT(*)::int AS n FROM ledger_records`);
      const forks = await client.query(
        `SELECT prev_hash, COUNT(*)::int AS n FROM ledger_records WHERE prev_hash <> 'GENESIS' GROUP BY prev_hash HAVING COUNT(*) > 1 LIMIT 1000`
      );
      const dupHashes = await client.query(`SELECT hash, COUNT(*)::int AS n FROM ledger_records GROUP BY hash HAVING COUNT(*) > 1 LIMIT 1000`);
      const breaks = await client.query(
        `SELECT r.id, r.sequence, p.sequence AS prev_sequence
           FROM ledger_records r JOIN ledger_records p ON p.hash = r.prev_hash
          WHERE r.sequence <> p.sequence + 1 LIMIT 1000`
      );
      const gaps = await client.query(
        `SELECT COUNT(*)::int AS n FROM ledger_records r
          WHERE r.prev_hash <> 'GENESIS' AND NOT EXISTS (SELECT 1 FROM ledger_records p WHERE p.hash = r.prev_hash)`
      );
      await client.query("COMMIT");
      return {
        balances: balances.rows.map((r) => ({ accountId: r.account_id, earned: r.earned, spent: r.spent, rows: r.rows, plan: r.plan })),
        reports: reports.rows.map((r) => ({ reportId: r.report_id, accountId: r.account_id, taskId: r.task_id })),
        accrualRecords: accruals.rows.map((r) => ({
          id: r.id,
          subtaskId: r.subtask_id ?? null,
          taskId: r.task_id,
          actorId: r.actor_id,
          coordinatorId: r.coordinator_id ?? null,
          payload: r.payload_json && typeof r.payload_json === "object" ? (r.payload_json as Record<string, unknown>) : null
        })),
        earnRows: earn.rows.map((r) => ({ accountId: r.account_id, taskId: r.related_task_id ?? null, rows: r.rows, credits: r.credits, msat: r.msat ?? null, msatRows: r.msat_rows })),
        feeRows: fees.rows.map((r) => ({ taskId: r.task_id, rows: r.rows, msat: r.msat ?? null })),
        routingRows: routing.rows.map((r) => ({ taskId: r.task_id, rows: r.rows, msat: r.msat ?? null })),
        taskReserves: taskReserves.rows.map((r) => ({ taskId: r.task_id, reserved: r.reserved, paid: r.paid, refunded: r.refunded })),
        projections: projections.rows.map((r) => ({ accountId: r.account_id, totalCredits: r.total_credits })),
        reservations: reservations.rows.flatMap((r) => {
          const rec = r.record_json as { agentAccountId?: unknown; usedMsat?: unknown };
          return typeof rec?.agentAccountId === "string" ? [{ id: r.reservation_id, agentAccountId: rec.agentAccountId, usedMsat: Number(rec.usedMsat ?? 0) }] : [];
        }),
        chain: {
          records: chainCount.rows[0]?.n ?? 0,
          forks: forks.rows.map((r) => ({ prevHash: r.prev_hash, count: r.n })),
          duplicateHashes: dupHashes.rows.map((r) => ({ hash: r.hash, count: r.n })),
          sequenceBreaks: breaks.rows.map((r) => ({ id: r.id, sequence: Number(r.sequence), prevSequence: Number(r.prev_sequence) })),
          gaps: gaps.rows[0]?.n ?? 0
        }
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async lastPoolDistributionMs(accountId: string): Promise<number | null> {
    const r = await this.pool.query(
      `SELECT MAX(timestamp_ms) AS ts FROM credit_transactions WHERE account_id = $1 AND tx_type = 'spend' AND reason LIKE 'fee_pool_distribution%'`,
      [accountId]
    );
    const ts = r.rows[0]?.ts;
    return ts === null || ts === undefined ? null : Number(ts);
  }

  async payoutsByPaymentHash(hashes: string[]): Promise<Map<string, PayoutRecord>> {
    const out = new Map<string, PayoutRecord>();
    if (hashes.length === 0) return out;
    const r = await this.pool.query(`SELECT * FROM payouts WHERE payment_hash = ANY($1)`, [hashes.map((h) => h.toLowerCase())]);
    for (const row of r.rows) out.set(String(row.payment_hash).toLowerCase(), rowToPayout(row));
    return out;
  }

  async payoutsOutflowMsat(): Promise<number> {
    const r = await this.pool.query(`SELECT COALESCE(SUM(${OUTFLOW_SQL}), 0) AS msat FROM payouts WHERE status IN ('paid','pending')`);
    return Number(r.rows[0]?.msat ?? 0);
  }

  /** Σ earn msat − Σ spend msat (pool distributions) − paid/pending payouts: sats the ledger still owes. */
  /**
   * An account's income from earn rows whose reason starts with `reasonPrefix` (the fee pool's
   * `network_fee:` rows): all-time total and count, and per UTC day since `sinceMs`
   * (day = floor(timestamp_ms / 86 400 000)).
   */
  async earnIncome(accountId: string, reasonPrefix: string, sinceMs: number): Promise<{ totalMsat: number; count: number; days: Array<{ day: number; msat: number; count: number }> }> {
    const like = `${reasonPrefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const [total, days] = await Promise.all([
      this.pool.query(
        `SELECT COALESCE(SUM(msat), 0) AS msat, COUNT(*)::int AS n FROM credit_transactions WHERE account_id = $1 AND tx_type = 'earn' AND reason LIKE $2`,
        [accountId, like]
      ),
      this.pool.query(
        `SELECT FLOOR(timestamp_ms / 86400000)::bigint AS day, COALESCE(SUM(msat), 0) AS msat, COUNT(*)::int AS n
           FROM credit_transactions WHERE account_id = $1 AND tx_type = 'earn' AND reason LIKE $2 AND timestamp_ms >= $3
          GROUP BY 1 ORDER BY 1`,
        [accountId, like, sinceMs]
      )
    ]);
    return {
      totalMsat: Number(total.rows[0]?.msat ?? 0),
      count: Number(total.rows[0]?.n ?? 0),
      days: days.rows.map((r) => ({ day: Number(r.day), msat: Number(r.msat ?? 0), count: Number(r.n ?? 0) }))
    };
  }

  async liabilitiesMsat(): Promise<number> {
    const r = await this.pool.query(
      `SELECT (SELECT COALESCE(SUM(CASE WHEN tx_type = 'earn' THEN msat ELSE -msat END), 0) FROM credit_transactions WHERE msat IS NOT NULL)
            - (SELECT COALESCE(SUM(amount_msat + fee_msat), 0) FROM payouts WHERE status IN ('paid','pending')) AS msat`
    );
    return Math.max(0, Number(r.rows[0]?.msat ?? 0));
  }

  /**
   * Solvency inputs for reconciliation: Σ credit balances of every account except the fee pool
   * (cSats as msat; a withdrawal's debit already sits in them) plus the pool's undistributed sats
   * (purchase fees reach it as sats with no cSats), and the cSats admins granted (faucet).
   * The pool's own payouts (EdgeCoder withdrawing its revenue, /admin/revenue/withdraw) leave it
   * through payout debit / refund / fee-excess rows that carry cSats but no msat: those count at
   * their cSats, like any account's withdrawal, so a revenue withdrawal leaves the gap unchanged.
   * `feePoolAccountId` is NETWORK_FEE_POOL_ACCOUNT in src/credits/store.ts.
   */
  async solvencyMsat(feePoolAccountId = "network:fee_pool"): Promise<SolvencyInputs> {
    const r = await this.pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN account_id <> $1 THEN (CASE WHEN tx_type = 'spend' THEN -credits ELSE credits END) ELSE 0 END), 0) * 1000 AS accounts_msat,
         COALESCE(SUM(CASE WHEN account_id = $1 THEN (CASE WHEN tx_type = 'spend' THEN -1 ELSE 1 END)
           * COALESCE(msat, CASE WHEN split_part(reason, ':', 1) IN ('payout', 'payout_refund', 'payout_fee_excess') THEN credits * 1000 ELSE 0 END)
           ELSE 0 END), 0) AS pool_msat,
         COALESCE(SUM(CASE WHEN tx_type = 'earn' AND reason = 'faucet' THEN credits ELSE 0 END), 0) * 1000 AS granted_msat,
         COALESCE(SUM(CASE WHEN tx_type = 'earn' AND bucket = 'plan' AND reason LIKE 'plan\\_bonus:%' THEN credits ELSE 0 END), 0) * 1000 AS plan_granted_msat
       FROM credit_transactions`,
      [feePoolAccountId]
    );
    const row = r.rows[0] ?? {};
    return {
      outstandingMsat: Math.round(Number(row.accounts_msat ?? 0)) + Math.max(0, Math.round(Number(row.pool_msat ?? 0))),
      grantedMsat: Math.round(Number(row.granted_msat ?? 0)),
      planGrantedMsat: Math.round(Number(row.plan_granted_msat ?? 0))
    };
  }

  /**
   * Proof of reserves (src/economy/proof-of-reserves.ts): totals only, nothing per account leaves
   * the query. Account balances are summed per account first so no negative balance offsets
   * another; the fee pool is valued at its sats as in solvencyMsat(); held = cSats reserved for
   * tasks whose billing hasn't settled (task_billing.settled_at_ms IS NULL) less what they paid out.
   */
  async reserveLiabilitiesMsat(feePoolAccountId = "network:fee_pool"): Promise<{ accountBalancesMsat: number; feePoolMsat: number; heldForJobsMsat: number }> {
    const r = await this.pool.query(
      `WITH per AS (
         SELECT account_id, SUM(CASE WHEN tx_type = 'spend' THEN -credits ELSE credits END) AS bal
           FROM credit_transactions WHERE account_id <> $1 GROUP BY account_id),
       pool AS (
         SELECT COALESCE(SUM((CASE WHEN tx_type = 'spend' THEN -1 ELSE 1 END)
           * COALESCE(msat, CASE WHEN split_part(reason, ':', 1) IN ('payout', 'payout_refund', 'payout_fee_excess') THEN credits * 1000 ELSE 0 END)), 0) AS msat
           FROM credit_transactions WHERE account_id = $1),
       open AS (SELECT task_id FROM task_billing WHERE settled_at_ms IS NULL),
       reserve AS (
         SELECT related_task_id AS task_id, SUM(credits) AS reserved FROM credit_transactions
          WHERE tx_type = 'spend' AND reason IN ('task_reserve', 'inference_reserve') AND related_task_id IN (SELECT task_id FROM open) GROUP BY 1),
       paid AS (
         SELECT related_task_id AS task_id, SUM(credits) AS paid FROM credit_transactions
          WHERE tx_type = 'earn' AND (reason = 'compute_contribution' OR reason LIKE 'network\\_fee:%') AND related_task_id IN (SELECT task_id FROM open) GROUP BY 1)
       SELECT
         (SELECT COALESCE(SUM(GREATEST(bal, 0)), 0) * 1000 FROM per) AS accounts_msat,
         (SELECT GREATEST(msat, 0) FROM pool) AS pool_msat,
         (SELECT COALESCE(SUM(GREATEST(r.reserved - COALESCE(p.paid, 0), 0)), 0) * 1000 FROM reserve r LEFT JOIN paid p ON p.task_id = r.task_id) AS held_msat`,
      [feePoolAccountId]
    );
    const row = r.rows[0] ?? {};
    return {
      accountBalancesMsat: Math.round(Number(row.accounts_msat ?? 0)),
      feePoolMsat: Math.round(Number(row.pool_msat ?? 0)),
      heldForJobsMsat: Math.round(Number(row.held_msat ?? 0))
    };
  }

  async listPendingPayouts(limit = 100): Promise<PayoutRecord[]> {
    const r = await this.pool.query(`SELECT * FROM payouts WHERE status = 'pending' ORDER BY created_at_ms ASC LIMIT $1`, [limit]);
    return r.rows.map(rowToPayout);
  }

  /** Accounts that registered a Lightning address (wallet payout_address or infrastructure host) for automatic payouts. */
  async listAutoPayoutAccounts(): Promise<Array<{ accountId: string; lightningAddress: string }>> {
    const r = await this.pool.query(
      `SELECT account_id, payout_address AS addr FROM wallet_accounts WHERE payout_address IS NOT NULL AND (payout_address LIKE '%@%' OR payout_address LIKE 'https://%')
       UNION SELECT account_id, lightning_address AS addr FROM infrastructure_hosts WHERE lightning_address IS NOT NULL`
    );
    return r.rows.map((row) => ({ accountId: row.account_id, lightningAddress: row.addr }));
  }

  // ── Infrastructure hosts ──
  async upsertInfrastructureHost(host: InfrastructureHost): Promise<void> {
    await this.pool.query(
      `INSERT INTO infrastructure_hosts (host_id, account_id, coordinator_url, region, services_json, lightning_address, first_seen_ms, last_seen_ms, heartbeats_in_window)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (host_id) DO UPDATE SET
         account_id = EXCLUDED.account_id,
         coordinator_url = COALESCE(EXCLUDED.coordinator_url, infrastructure_hosts.coordinator_url),
         region = COALESCE(EXCLUDED.region, infrastructure_hosts.region),
         services_json = EXCLUDED.services_json,
         lightning_address = COALESCE(EXCLUDED.lightning_address, infrastructure_hosts.lightning_address),
         last_seen_ms = GREATEST(EXCLUDED.last_seen_ms, infrastructure_hosts.last_seen_ms)`,
      [host.hostId, host.accountId, host.coordinatorUrl ?? null, host.region ?? null, JSON.stringify(host.services), host.lightningAddress ?? null, host.firstSeenMs, host.lastSeenMs, host.heartbeatsInWindow]
    );
  }

  async recordHostHeartbeat(hostId: string, nowMs: number): Promise<void> {
    await this.pool.query(`UPDATE infrastructure_hosts SET last_seen_ms = GREATEST(last_seen_ms, $2), heartbeats_in_window = heartbeats_in_window + 1 WHERE host_id = $1`, [hostId, nowMs]);
  }

  /**
   * One heartbeat, atomically: upsert the host with its attested services and add one to the
   * window only if the last counted heartbeat is at least `minCountIntervalMs` old (the row lock
   * of ON CONFLICT serialises concurrent heartbeats, including from two seeds on this database).
   */
  async recordAttestedHostHeartbeat(host: InfrastructureHost, nowMs: number, minCountIntervalMs: number): Promise<{ counted: boolean; heartbeatsInWindow: number }> {
    const r = await this.pool.query(
      `INSERT INTO infrastructure_hosts (host_id, account_id, coordinator_url, region, services_json, lightning_address, first_seen_ms, last_seen_ms,
         heartbeats_in_window, declared_services_json, attested_at_ms, last_counted_ms, lightning_node_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7,1,$8,$9,$7,$10)
       ON CONFLICT (host_id) DO UPDATE SET
         account_id = EXCLUDED.account_id,
         coordinator_url = COALESCE(EXCLUDED.coordinator_url, infrastructure_hosts.coordinator_url),
         region = COALESCE(EXCLUDED.region, infrastructure_hosts.region),
         services_json = EXCLUDED.services_json,
         declared_services_json = EXCLUDED.declared_services_json,
         attested_at_ms = COALESCE(EXCLUDED.attested_at_ms, infrastructure_hosts.attested_at_ms),
         lightning_address = COALESCE(EXCLUDED.lightning_address, infrastructure_hosts.lightning_address),
         lightning_node_id = COALESCE(EXCLUDED.lightning_node_id, infrastructure_hosts.lightning_node_id),
         last_seen_ms = GREATEST(EXCLUDED.last_seen_ms, infrastructure_hosts.last_seen_ms),
         heartbeats_in_window = infrastructure_hosts.heartbeats_in_window
           + CASE WHEN infrastructure_hosts.last_counted_ms IS NULL OR EXCLUDED.last_seen_ms - infrastructure_hosts.last_counted_ms >= $11 THEN 1 ELSE 0 END,
         last_counted_ms = CASE WHEN infrastructure_hosts.last_counted_ms IS NULL OR EXCLUDED.last_seen_ms - infrastructure_hosts.last_counted_ms >= $11
           THEN EXCLUDED.last_seen_ms ELSE infrastructure_hosts.last_counted_ms END
       RETURNING heartbeats_in_window, last_counted_ms`,
      [
        host.hostId,
        host.accountId,
        host.coordinatorUrl ?? null,
        host.region ?? null,
        JSON.stringify(host.services),
        host.lightningAddress ?? null,
        nowMs,
        JSON.stringify(host.declaredServices ?? host.services),
        host.attestedAtMs ?? null,
        host.lightningNodeId ?? null,
        minCountIntervalMs
      ]
    );
    const row = r.rows[0] ?? {};
    return { counted: Number(row.last_counted_ms) === nowMs, heartbeatsInWindow: Number(row.heartbeats_in_window ?? 0) };
  }

  async resetHostHeartbeatWindow(): Promise<void> {
    await this.pool.query(`UPDATE infrastructure_hosts SET heartbeats_in_window = 0`);
  }

  async listInfrastructureHosts(): Promise<InfrastructureHost[]> {
    const r = await this.pool.query(`SELECT * FROM infrastructure_hosts ORDER BY first_seen_ms ASC`);
    return r.rows.map((row) => ({
      hostId: row.host_id,
      accountId: row.account_id,
      coordinatorUrl: row.coordinator_url ?? undefined,
      region: row.region ?? undefined,
      services: Array.isArray(row.services_json) ? row.services_json : [],
      declaredServices: Array.isArray(row.declared_services_json) ? row.declared_services_json : undefined,
      attestedAtMs: row.attested_at_ms != null ? Number(row.attested_at_ms) : undefined,
      lightningNodeId: row.lightning_node_id ?? undefined,
      lightningAddress: row.lightning_address ?? undefined,
      firstSeenMs: Number(row.first_seen_ms),
      lastSeenMs: Number(row.last_seen_ms),
      lastCountedMs: row.last_counted_ms != null ? Number(row.last_counted_ms) : undefined,
      heartbeatsInWindow: Number(row.heartbeats_in_window)
    }));
  }

  // ── Compute market history ──
  async persistMarketTick(t: MarketTick): Promise<void> {
    await this.pool.query(
      `INSERT INTO market_ticks (at_ms, compute_class, reference_msat, best_ask_msat, best_bid_msat, mid_msat, clearing_msat, agents, open_tasks)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (compute_class, at_ms) DO NOTHING`,
      [t.atMs, t.computeClass, t.referenceMsat, t.bestAskMsat ?? null, t.bestBidMsat ?? null, t.midMsat, t.clearingMsat, t.agents, t.openTasks]
    );
  }

  /** Rows under legacy class ids are mapped (and merged per minute) onto the current classes at read time; see market-history.ts. */
  async listMarketTicks(limitPerClass = 10_080): Promise<MarketTick[]> {
    const r = await this.pool.query(
      `SELECT * FROM (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY compute_class ORDER BY at_ms DESC) AS rn FROM market_ticks
       ) x WHERE rn <= $1 ORDER BY at_ms ASC`,
      [limitPerClass]
    );
    return normalizeLegacyTicks(r.rows.map((row) => ({
      atMs: Number(row.at_ms),
      computeClass: row.compute_class,
      referenceMsat: Number(row.reference_msat),
      bestAskMsat: row.best_ask_msat === null ? undefined : Number(row.best_ask_msat),
      bestBidMsat: row.best_bid_msat === null ? undefined : Number(row.best_bid_msat),
      midMsat: Number(row.mid_msat),
      clearingMsat: Number(row.clearing_msat),
      agents: Number(row.agents),
      openTasks: Number(row.open_tasks)
    })));
  }

  async persistMarketTrade(t: MarketTrade): Promise<void> {
    await this.pool.query(
      `INSERT INTO market_trades (subtask_id, task_id, agent_id, compute_class, msat_per_credit, credits, at_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (subtask_id) DO UPDATE SET credits = COALESCE(EXCLUDED.credits, market_trades.credits)`,
      [t.subtaskId, t.taskId, t.agentId, t.computeClass, t.msatPerCredit, t.credits ?? null, t.atMs]
    );
  }

  async listMarketTrades(limit = 5_000): Promise<MarketTrade[]> {
    const r = await this.pool.query(`SELECT * FROM market_trades ORDER BY at_ms DESC LIMIT $1`, [limit]);
    return normalizeLegacyTrades(r.rows.reverse().map((row) => ({
      subtaskId: row.subtask_id,
      taskId: row.task_id,
      agentId: row.agent_id,
      computeClass: row.compute_class,
      msatPerCredit: Number(row.msat_per_credit),
      credits: row.credits === null ? undefined : Number(row.credits),
      atMs: Number(row.at_ms)
    })));
  }

  async upsertMarketOrder(o: MarketOrder): Promise<void> {
    await this.pool.query(
      `INSERT INTO market_orders (account_id, side, compute_class, msat_per_credit, updated_at_ms) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (account_id, side) DO UPDATE SET compute_class = EXCLUDED.compute_class, msat_per_credit = EXCLUDED.msat_per_credit, updated_at_ms = EXCLUDED.updated_at_ms`,
      [o.accountId, o.side, o.computeClass, o.msatPerCredit, o.updatedAtMs]
    );
  }

  async listMarketOrders(): Promise<MarketOrder[]> {
    const r = await this.pool.query(`SELECT * FROM market_orders`);
    return r.rows
      .map((row) => normalizeLegacyOrder({ accountId: row.account_id, side: row.side, computeClass: row.compute_class, msatPerCredit: Number(row.msat_per_credit), updatedAtMs: Number(row.updated_at_ms) }))
      .filter((o): o is MarketOrder => o !== undefined);
  }

  // ── Hardware verification ──
  async upsertHardwareVerification(r: HardwareVerificationRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO hardware_verifications (agent_id, record_json, updated_at_ms) VALUES ($1,$2,$3)
       ON CONFLICT (agent_id) DO UPDATE SET record_json = EXCLUDED.record_json, updated_at_ms = EXCLUDED.updated_at_ms
       WHERE hardware_verifications.updated_at_ms <= EXCLUDED.updated_at_ms`,
      [r.agentId, JSON.stringify(r), r.updatedAtMs]
    );
  }

  async listHardwareVerifications(limit = 100_000): Promise<HardwareVerificationRecord[]> {
    const r = await this.pool.query(`SELECT record_json FROM hardware_verifications ORDER BY updated_at_ms DESC LIMIT $1`, [limit]);
    return r.rows.map((row) => (typeof row.record_json === "string" ? JSON.parse(row.record_json) : row.record_json) as HardwareVerificationRecord);
  }

  // ── Result verification (#105, #162) ──
  /** Reputation of a reward account, or undefined when it has none stored yet. */
  async getVerificationReputation(accountId: string): Promise<number | undefined> {
    const r = await this.pool.query(`SELECT reputation FROM verification_reputation WHERE account_id = $1`, [accountId]);
    return r.rows[0] ? Number(r.rows[0].reputation) : undefined;
  }

  /**
   * Move a reward account's reputation by `delta` in one statement (a new account starts at
   * `initial`), clamped to [0, 1]; returns the stored value. Two coordinators adjusting the same
   * account at once both apply: the row lock serializes the read-modify-write.
   */
  async adjustVerificationReputation(accountId: string, delta: number, initial: number): Promise<number> {
    const r = await this.pool.query(
      `INSERT INTO verification_reputation (account_id, reputation, updated_at_ms)
       VALUES ($1, GREATEST(0, LEAST(1, $3::double precision + $2::double precision)), $4)
       ON CONFLICT (account_id) DO UPDATE
         SET reputation = GREATEST(0, LEAST(1, verification_reputation.reputation + $2::double precision)),
             updated_at_ms = EXCLUDED.updated_at_ms
       RETURNING reputation`,
      [accountId, delta, initial, Date.now()]
    );
    return Number(r.rows[0].reputation);
  }

  /** Save a held verification; a row held by another coordinator is left alone (returns false). */
  async upsertPendingVerification(coordinatorId: string, originalSubtaskId: string, state: unknown, startedAtMs: number): Promise<boolean> {
    const r = await this.pool.query(
      `INSERT INTO pending_verifications (original_subtask_id, coordinator_id, state_json, started_at_ms, updated_at_ms)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (original_subtask_id) DO UPDATE SET state_json = EXCLUDED.state_json, updated_at_ms = EXCLUDED.updated_at_ms
       WHERE pending_verifications.coordinator_id = EXCLUDED.coordinator_id`,
      [originalSubtaskId, coordinatorId, JSON.stringify(state), startedAtMs, Date.now()]
    );
    return (r.rowCount ?? 0) > 0;
  }

  async deletePendingVerification(coordinatorId: string, originalSubtaskId: string): Promise<boolean> {
    const r = await this.pool.query(`DELETE FROM pending_verifications WHERE original_subtask_id = $1 AND coordinator_id = $2`, [originalSubtaskId, coordinatorId]);
    return (r.rowCount ?? 0) > 0;
  }

  // ── Task billing (stress finding 2) ──
  /**
   * The task id's one billing row, network-wide (task_id is the primary key, shared by both seeds).
   * "inserted": this call wrote it. "same": a row for this task id already exists with the same
   * coordinator, account and kind (a retry here; the reserve debit's idempotency key decides).
   * "conflict": the id is billed elsewhere (another seed, account or kind): the caller must refuse
   * the task before debiting anything, or one task id would hold two reserves.
   */
  async insertTaskBilling(row: { taskId: string; coordinatorId: string; accountId: string; kind: "job" | "inference"; perSubtaskReserveMsat: number; createdAtMs: number }): Promise<"inserted" | "same" | "conflict"> {
    const ins = await this.pool.query(
      `INSERT INTO task_billing (task_id, coordinator_id, account_id, kind, per_subtask_reserve_msat, created_at_ms)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (task_id) DO NOTHING RETURNING task_id`,
      [row.taskId, row.coordinatorId, row.accountId, row.kind, Math.round(row.perSubtaskReserveMsat), row.createdAtMs]
    );
    if ((ins.rowCount ?? 0) > 0) return "inserted";
    const existing = await this.pool.query(`SELECT coordinator_id, account_id, kind FROM task_billing WHERE task_id = $1`, [row.taskId]);
    const e = existing.rows[0];
    if (!e) return "conflict"; // deleted between the two statements: refuse rather than guess
    return e.coordinator_id === row.coordinatorId && e.account_id === row.accountId && e.kind === row.kind ? "same" : "conflict";
  }

  async setTaskBillingSubtasks(taskId: string, subtaskIds: string[]): Promise<void> {
    await this.pool.query(`UPDATE task_billing SET subtask_ids = $2 WHERE task_id = $1`, [taskId, JSON.stringify(subtaskIds)]);
  }

  /** With `coordinatorId`, only that coordinator's row (a seed never settles the other seed's billing). */
  async markTaskBillingSettled(taskId: string, atMs: number, coordinatorId?: string): Promise<void> {
    await this.pool.query(
      `UPDATE task_billing SET settled_at_ms = $2 WHERE task_id = $1 AND settled_at_ms IS NULL AND ($3::text IS NULL OR coordinator_id = $3)`,
      [taskId, atMs, coordinatorId ?? null]
    );
  }

  async listOpenTaskBilling(coordinatorId: string): Promise<Array<{ taskId: string; accountId: string; kind: string; perSubtaskReserveMsat: number; subtaskIds: string[] | null; createdAtMs: number }>> {
    const r = await this.pool.query(
      `SELECT task_id, account_id, kind, per_subtask_reserve_msat, subtask_ids, created_at_ms FROM task_billing
        WHERE coordinator_id = $1 AND settled_at_ms IS NULL ORDER BY created_at_ms ASC`,
      [coordinatorId]
    );
    return r.rows.map((row) => ({
      taskId: row.task_id,
      accountId: row.account_id,
      kind: row.kind,
      perSubtaskReserveMsat: Number(row.per_subtask_reserve_msat),
      subtaskIds: Array.isArray(row.subtask_ids) ? (row.subtask_ids as string[]) : typeof row.subtask_ids === "string" ? (JSON.parse(row.subtask_ids) as string[]) : null,
      createdAtMs: Number(row.created_at_ms)
    }));
  }

  /**
   * Per task, from the ledger (msat): what its requester set aside (the reserve spends of the
   * billing row's own account and kind: task_reserve for a job, inference_reserve for a model
   * call), what was paid for its work (compute_contribution + network fee earns) and refunded (the
   * one refund row, by its deterministic tx id, to that account). Filtering by account and kind
   * means a reserve some other account or kind wrote under the same task id is never counted (or
   * refunded) here.
   */
  async taskLedgerTotals(tasks: Array<{ taskId: string; refundTxId: string; accountId: string; kind: string }>): Promise<Map<string, { reservedMsat: number; paidMsat: number; refundedMsat: number }>> {
    return taskTotalsOn(this.pool, tasks);
  }

  // ── Ledger service (src/ledger-service, phase 4) ──
  // Outside coordinators bill network calls through the seeds: the same rows, locks and dedupe as a
  // seed's own billing (reserveTaskBillingDebit, persistContributionWithOverflow, the refund's
  // deterministic tx id), plus per-coordinator caps and a ledger_service_tasks row per task.

  /** One outside coordinator's ledger-service state here (null: never seen). */
  async ledgerServiceMember(peerId: string): Promise<{ peerId: string; suspendedAtMs: number | null; suspendedReason: string | null; disputes: number; disputesSinceMs: number | null } | null> {
    const r = await this.pool.query(`SELECT * FROM ledger_service_members WHERE peer_id = $1`, [peerId]);
    const row = r.rows[0];
    if (!row) return null;
    return {
      peerId,
      suspendedAtMs: row.suspended_at_ms === null ? null : Number(row.suspended_at_ms),
      suspendedReason: row.suspended_reason ?? null,
      disputes: Number(row.disputes ?? 0),
      disputesSinceMs: row.disputes_since_ms === null ? null : Number(row.disputes_since_ms)
    };
  }

  /** Stop billing for a coordinator here (anomaly or admin). Keeps the first reason while suspended. */
  async ledgerServiceSuspend(peerId: string, reason: string, nowMs: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO ledger_service_members (peer_id, suspended_at_ms, suspended_reason, updated_at_ms) VALUES ($1, $2, $3, $2)
       ON CONFLICT (peer_id) DO UPDATE SET
         suspended_reason = CASE WHEN ledger_service_members.suspended_at_ms IS NULL THEN EXCLUDED.suspended_reason ELSE ledger_service_members.suspended_reason END,
         suspended_at_ms = COALESCE(ledger_service_members.suspended_at_ms, EXCLUDED.suspended_at_ms),
         updated_at_ms = EXCLUDED.updated_at_ms`,
      [peerId, nowMs, reason.slice(0, 500)]
    );
  }

  /** Lift a suspension here and clear the dispute count (admin only). */
  async ledgerServiceReinstate(peerId: string, nowMs: number): Promise<void> {
    await this.pool.query(
      `UPDATE ledger_service_members SET suspended_at_ms = NULL, suspended_reason = NULL, disputes = 0, disputes_since_ms = NULL, updated_at_ms = $2 WHERE peer_id = $1`,
      [peerId, nowMs]
    );
  }

  /** Count one refused call toward the dispute limit (a window of `windowMs`); returns the count in the window. */
  async ledgerServiceNoteDispute(peerId: string, nowMs: number, windowMs: number): Promise<number> {
    const r = await this.pool.query(
      `INSERT INTO ledger_service_members (peer_id, disputes, disputes_since_ms, updated_at_ms) VALUES ($1, 1, $2, $2)
       ON CONFLICT (peer_id) DO UPDATE SET
         disputes = CASE WHEN ledger_service_members.disputes_since_ms IS NULL OR ledger_service_members.disputes_since_ms < $2 - $3 THEN 1 ELSE ledger_service_members.disputes + 1 END,
         disputes_since_ms = CASE WHEN ledger_service_members.disputes_since_ms IS NULL OR ledger_service_members.disputes_since_ms < $2 - $3 THEN $2 ELSE ledger_service_members.disputes_since_ms END,
         updated_at_ms = $2
       RETURNING disputes`,
      [peerId, nowMs, windowMs]
    );
    return Number(r.rows[0]?.disputes ?? 1);
  }

  /** True the first time `key` is claimed (until it expires); every seed on this database shares the set. */
  async ledgerServiceClaimNonce(key: string, expiresAtMs: number): Promise<boolean> {
    const r = await this.pool.query(`INSERT INTO ledger_service_nonces (nonce_key, expires_at_ms) VALUES ($1, $2) ON CONFLICT (nonce_key) DO NOTHING RETURNING nonce_key`, [key, expiresAtMs]);
    return (r.rowCount ?? 0) > 0;
  }

  async ledgerServicePruneNonces(nowMs: number): Promise<number> {
    const r = await this.pool.query(`DELETE FROM ledger_service_nonces WHERE expires_at_ms < $1`, [nowMs]);
    return r.rowCount ?? 0;
  }

  /** What a coordinator holds open and reserved over the last hour (msat). */
  async ledgerServiceUsage(peerId: string, nowMs: number, q: Pick<Pool, "query"> | PoolClient = this.pool): Promise<{ openReserves: number; openReserveMsat: number; lastHourMsat: number }> {
    const r = await q.query(
      `SELECT COUNT(*) FILTER (WHERE closed_at_ms IS NULL)::int AS open_count,
              COALESCE(SUM(reserved_msat) FILTER (WHERE closed_at_ms IS NULL), 0)::text AS open_msat,
              COALESCE(SUM(reserved_msat) FILTER (WHERE created_at_ms > $2), 0)::text AS hour_msat
         FROM ledger_service_tasks WHERE peer_id = $1 AND (closed_at_ms IS NULL OR created_at_ms > $2)`,
      [peerId, nowMs - 3_600_000]
    );
    const row = r.rows[0] ?? {};
    return { openReserves: Number(row.open_count ?? 0), openReserveMsat: Number(row.open_msat ?? 0), lastHourMsat: Number(row.hour_msat ?? 0) };
  }

  /** A task's ledger-service row (null: not reserved through the service). */
  async ledgerServiceTask(taskId: string): Promise<{ taskId: string; peerId: string; accountId: string; kind: "job" | "inference"; reservedMsat: number; overflowCapMsat: number; createdAtMs: number; closedAtMs: number | null } | null> {
    const r = await this.pool.query(`SELECT * FROM ledger_service_tasks WHERE task_id = $1`, [taskId]);
    const row = r.rows[0];
    if (!row) return null;
    return {
      taskId,
      peerId: row.peer_id,
      accountId: row.account_id,
      kind: row.kind === "job" ? "job" : "inference",
      reservedMsat: Number(row.reserved_msat),
      overflowCapMsat: Number(row.overflow_cap_msat),
      createdAtMs: Number(row.created_at_ms),
      closedAtMs: row.closed_at_ms === null ? null : Number(row.closed_at_ms)
    };
  }

  /** The coordinator (peer id) of each of these ledger-service tasks (wallet views name who routed a call). */
  async ledgerServiceTaskPeers(taskIds: string[]): Promise<Map<string, string>> {
    if (taskIds.length === 0) return new Map();
    const r = await this.pool.query(`SELECT task_id, peer_id FROM ledger_service_tasks WHERE task_id = ANY($1::text[])`, [taskIds]);
    return new Map(r.rows.map((row) => [String(row.task_id), String(row.peer_id)]));
  }

  /** Open ledger-service tasks reserved before `createdBeforeMs` (the expiry sweep). */
  async ledgerServiceExpiredTasks(createdBeforeMs: number, limit = 200): Promise<Array<{ taskId: string; peerId: string }>> {
    const r = await this.pool.query(
      `SELECT task_id, peer_id FROM ledger_service_tasks WHERE closed_at_ms IS NULL AND created_at_ms < $1 ORDER BY created_at_ms LIMIT $2`,
      [createdBeforeMs, limit]
    );
    return r.rows.map((row) => ({ taskId: row.task_id, peerId: row.peer_id }));
  }

  /**
   * An outside coordinator's reserve (or top-up of its own open task): under the coordinator's lock
   * the caps are checked, then reserveTaskBillingDebit's batch runs in the same transaction (the
   * buyer's credit lock, balance check, billing row and debit under the reserve's idempotency key),
   * and the ledger_service_tasks row records the amount. Anything refused writes nothing.
   */
  async ledgerServiceReserve(input: {
    peerId: string;
    row: { taskId: string; accountId: string; kind: "job" | "inference"; perSubtaskReserveMsat: number; createdAtMs: number };
    tx: CreditTransaction;
    reserveMsat: number;
    overflowCapMsat: number;
    caps: LedgerServiceCaps;
    nowMs: number;
  }): Promise<LedgerServiceReserveOutcome> {
    const { peerId, row, tx } = input;
    const reserveMsat = Math.round(input.reserveMsat);
    if (!(reserveMsat > 0)) throw new Error("invalid_reserve_amount");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [LEDGER_SERVICE_LOCK_NAMESPACE, peerId]);
      const member = await client.query(`SELECT suspended_at_ms, suspended_reason FROM ledger_service_members WHERE peer_id = $1`, [peerId]);
      if (member.rows[0] && member.rows[0].suspended_at_ms !== null) {
        await client.query("ROLLBACK");
        return { status: "suspended", reason: String(member.rows[0].suspended_reason ?? "suspended") };
      }
      const existing = await client.query(`SELECT peer_id, account_id, kind, closed_at_ms FROM ledger_service_tasks WHERE task_id = $1 FOR UPDATE`, [row.taskId]);
      const ex = existing.rows[0];
      if (ex && (ex.peer_id !== peerId || ex.account_id !== row.accountId || ex.kind !== row.kind)) {
        await client.query("ROLLBACK");
        return { status: "conflict" };
      }
      if (ex && ex.closed_at_ms !== null) {
        await client.query("ROLLBACK");
        return { status: "closed" };
      }
      const usage = await this.ledgerServiceUsage(peerId, input.nowMs, client);
      const checks: Array<[keyof LedgerServiceCaps, number, number]> = [
        ["maxOpenReserves", input.caps.maxOpenReserves, usage.openReserves + (ex ? 0 : 1)],
        ["maxOpenReserveMsat", input.caps.maxOpenReserveMsat, usage.openReserveMsat + reserveMsat],
        ["maxReserveMsatPerHour", input.caps.maxReserveMsatPerHour, usage.lastHourMsat + reserveMsat]
      ];
      for (const [cap, limit, value] of checks) {
        if (value > limit) {
          await client.query("ROLLBACK");
          return { status: "over_cap", cap, limit, value };
        }
      }
      const results = (await client.query(this.reserveTaskBillingDebitSql({ ...row, coordinatorId: peerId }, tx))) as unknown as Array<{ rows: Array<Record<string, unknown>> }>;
      const r = this.reserveTaskBillingDebitResult(results, tx);
      if (r.billing === "conflict") {
        await client.query("ROLLBACK");
        return { status: "conflict" };
      }
      if (r.debit !== "applied") {
        await client.query("ROLLBACK");
        return r.debit === "duplicate" ? { status: "duplicate" } : { status: "insufficient", balance: r.balance };
      }
      await client.query(
        `INSERT INTO ledger_service_tasks (task_id, peer_id, account_id, kind, reserved_msat, overflow_cap_msat, created_at_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (task_id) DO UPDATE SET reserved_msat = ledger_service_tasks.reserved_msat + EXCLUDED.reserved_msat,
           overflow_cap_msat = GREATEST(ledger_service_tasks.overflow_cap_msat, EXCLUDED.overflow_cap_msat)`,
        [row.taskId, peerId, row.accountId, row.kind, reserveMsat, Math.max(0, Math.round(input.overflowCapMsat)), input.nowMs]
      );
      await client.query("COMMIT");
      return { status: "applied", billing: r.billing === "inserted" ? "inserted" : "same", balance: r.balance };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * An outside coordinator's charge for one execution of its task (persistContributionWithOverflow
   * with a guard): the report row first (an id already recorded charges nothing: "duplicate"), then
   * under the buyer's credit lock the task must be this coordinator's and open, the base cost must
   * fit what its reserve still holds and the overflow what the task's cost cap still allows, all
   * counted from the ledger. Then the overflow spend and the earn rows `build` returns.
   */
  async ledgerServiceSettle(input: {
    peerId: string;
    taskId: string;
    report: ComputeContributionReport;
    sourceAgentId: string;
    baseCostMsat: number;
    overflowWantMsat: number;
    overflowTxId: string;
    refundTxId: string;
    build: (coveredMsat: number) => { tx: CreditTransaction; feeTx?: CreditTransaction; extraTxs?: CreditTransaction[] };
  }): Promise<LedgerServiceSettleOutcome> {
    const task = await this.ledgerServiceTask(input.taskId);
    if (!task) return { status: "refused", error: "task_not_found" };
    if (task.peerId !== input.peerId) return { status: "refused", error: "not_your_task" };
    const base = Math.max(0, Math.round(input.baseCostMsat));
    const want = Math.max(0, Math.floor(input.overflowWantMsat));
    let seen = { reservedMsat: 0, paidBeforeMsat: 0 };
    try {
      const r = await this.persistContributionWithOverflow(
        { report: input.report, accountId: input.report.agentId, sourceAgentId: input.sourceAgentId, reliabilityScore: input.report.success ? 1 : 0.75, weightedContribution: Number((input.report.gpuSeconds + input.report.cpuSeconds).toFixed(6)) },
        input.build,
        want > 0 ? { accountId: task.accountId, wantMsat: want, txId: input.overflowTxId, reason: reserveReasonForKind(task.kind), relatedTaskId: input.taskId, timestampMs: input.report.timestampMs } : undefined,
        {
          lockAccountId: task.accountId,
          check: async (q) => {
            const cur = await q.query(
              `SELECT ls.closed_at_ms, ls.overflow_cap_msat, tb.settled_at_ms, tb.coordinator_id FROM ledger_service_tasks ls JOIN task_billing tb ON tb.task_id = ls.task_id WHERE ls.task_id = $1`,
              [input.taskId]
            );
            const c = cur.rows[0];
            if (!c || c.coordinator_id !== input.peerId) throw new LedgerSettleRefusal("not_your_task");
            if (c.closed_at_ms !== null || c.settled_at_ms !== null) throw new LedgerSettleRefusal("task_closed");
            const totals = (await taskTotalsOn(q, [{ taskId: input.taskId, refundTxId: input.refundTxId, accountId: task.accountId, kind: task.kind }])).get(input.taskId)!;
            seen = { reservedMsat: totals.reservedMsat, paidBeforeMsat: totals.paidMsat };
            const left = totals.reservedMsat - totals.paidMsat - totals.refundedMsat;
            // 1 msat of slack: credits are stored to 6 places (a whole msat), costs are rounded per row.
            if (base > left + 1) throw new LedgerSettleRefusal("over_reserve", { baseCostMsat: base, leftMsat: left });
            if (want > 0) {
              const capLeft = task.kind === "inference" ? Math.max(0, Number(c.overflow_cap_msat) - totals.paidMsat - base) : 0;
              if (want > capLeft + 1) throw new LedgerSettleRefusal("over_overflow_cap", { overflowWantMsat: want, capLeftMsat: capLeft });
            }
          }
        }
      );
      if (!r.inserted) return { status: "duplicate" };
      return { status: "settled", coveredMsat: r.coveredMsat, ...seen };
    } catch (err) {
      if (err instanceof LedgerSettleRefusal) return { status: "refused", error: err.error, ...(err.detail ? { detail: err.detail } : {}) };
      throw err;
    }
  }

  /**
   * Close an outside coordinator's task: under the buyer's credit lock, what its reserve holds and
   * was not paid out (or refunded) goes back to the buyer as the one refund row (deterministic tx
   * id), and the billing rows are marked settled. Idempotent: a closed task refunds nothing more.
   */
  async ledgerServiceRefund(input: { peerId: string; taskId: string; refundTxId: string; nowMs: number }): Promise<
    { status: "refunded" | "already_closed"; refundMsat: number; reservedMsat: number; paidMsat: number } | { status: "task_not_found" | "not_your_task" }
  > {
    const task = await this.ledgerServiceTask(input.taskId);
    if (!task) return { status: "task_not_found" };
    if (task.peerId !== input.peerId) return { status: "not_your_task" };
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [CREDIT_LOCK_NAMESPACE, task.accountId]);
      const cur = await client.query(`SELECT closed_at_ms FROM ledger_service_tasks WHERE task_id = $1 FOR UPDATE`, [input.taskId]);
      const totals = (await taskTotalsOn(client, [{ taskId: input.taskId, refundTxId: input.refundTxId, accountId: task.accountId, kind: task.kind }])).get(input.taskId)!;
      if (cur.rows[0]?.closed_at_ms !== null && cur.rows[0]?.closed_at_ms !== undefined) {
        await client.query("ROLLBACK");
        return { status: "already_closed", refundMsat: totals.refundedMsat, reservedMsat: totals.reservedMsat, paidMsat: totals.paidMsat };
      }
      const unused = Math.max(0, totals.reservedMsat - totals.paidMsat - totals.refundedMsat);
      if (unused > 0) {
        const ins = await client.query(
          `INSERT INTO credit_transactions (tx_id, account_id, tx_type, credits, reason, related_task_id, timestamp_ms)
           VALUES ($1, $2, 'earn', $3, $4, NULL, $5) ON CONFLICT (tx_id) DO NOTHING`,
          [input.refundTxId, task.accountId, (unused / 1000).toFixed(3), `task_submit_refund:${input.taskId}`, input.nowMs]
        );
        // The unused part that came from the plan goes back to it (src/db/plan-ledger.ts).
        if ((ins.rowCount ?? 0) > 0) await client.query(planReturnSql({ accountId: task.accountId, refundTxId: input.refundTxId, link: input.taskId, refundCredits: unused / 1000, nowMs: input.nowMs }));
      }
      await client.query(`UPDATE task_billing SET settled_at_ms = $2 WHERE task_id = $1 AND settled_at_ms IS NULL AND coordinator_id = $3`, [input.taskId, input.nowMs, input.peerId]);
      await client.query(`UPDATE ledger_service_tasks SET closed_at_ms = $2 WHERE task_id = $1`, [input.taskId, input.nowMs]);
      await client.query("COMMIT");
      return { status: "refunded", refundMsat: totals.refundedMsat + unused, reservedMsat: totals.reservedMsat, paidMsat: totals.paidMsat };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Queue rows of these subtasks with no recorded result (a restart resumes them). */
  async listUnfinishedSubtasks(subtaskIds: string[]): Promise<Array<{ subtask: Subtask; claimedBy: string | null; claimedAtMs: number | null; attempts: number }>> {
    if (subtaskIds.length === 0) return [];
    const r = await this.pool.query(
      `SELECT q.subtask_id, q.payload_json, q.claimed_by, q.claimed_at_ms, q.attempts FROM queue_tasks q
        WHERE q.subtask_id = ANY($1::text[]) AND NOT EXISTS (SELECT 1 FROM queue_results r WHERE r.subtask_id = q.subtask_id)`,
      [subtaskIds]
    );
    const out: Array<{ subtask: Subtask; claimedBy: string | null; claimedAtMs: number | null; attempts: number }> = [];
    for (const row of r.rows) {
      let subtask: Subtask;
      try {
        // Plaintext rows (written before encryption at rest) read as they are.
        subtask = this.dataCodec.decodeJson<Subtask>(row.payload_json, `queue_tasks:${row.subtask_id}`);
      } catch {
        // Encrypted under a key this coordinator does not have (another coordinator's derived key):
        // skipped, as if the row were not there.
        continue;
      }
      out.push({
        subtask,
        claimedBy: row.claimed_by ?? null,
        claimedAtMs: row.claimed_at_ms === null || row.claimed_at_ms === undefined ? null : Number(row.claimed_at_ms),
        attempts: Number(row.attempts ?? 0)
      });
    }
    return out;
  }

  /** A stored result's output, decrypted (plaintext rows read as they are); null when there is none. */
  async getResultOutput(subtaskId: string): Promise<string | null> {
    const r = await this.pool.query(`SELECT output FROM queue_results WHERE subtask_id = $1`, [subtaskId]);
    const row = r.rows[0];
    return row ? this.dataCodec.decodeText(String(row.output), `queue_results:${subtaskId}`) : null;
  }

  /**
   * Retention (QUEUE_RETENTION_DAYS): delete the results recorded before `cutoffMs` and their
   * subtask rows, i.e. the user's input and the agent's output of finished work. Billing, ledger and
   * receipt rows are separate and kept. Batched so no single statement runs long. Returns the
   * number of subtasks removed.
   */
  async sweepQueueRetention(cutoffMs: number, batchSize = 1_000): Promise<number> {
    let removed = 0;
    for (;;) {
      const r = await this.pool.query(
        `WITH done AS (
           DELETE FROM queue_results
            WHERE subtask_id IN (SELECT subtask_id FROM queue_results WHERE created_at_ms < $1 LIMIT $2)
           RETURNING subtask_id
         ), tasks AS (
           DELETE FROM queue_tasks q USING done WHERE q.subtask_id = done.subtask_id RETURNING q.subtask_id
         )
         SELECT (SELECT COUNT(*) FROM done)::int AS n`,
        [cutoffMs, batchSize]
      );
      const n = Number(r.rows[0]?.n ?? 0);
      removed += n;
      if (n < batchSize) return removed;
    }
  }

  /** Which of these subtasks have a recorded result. */
  async subtasksWithResults(subtaskIds: string[]): Promise<Set<string>> {
    if (subtaskIds.length === 0) return new Set();
    const r = await this.pool.query(`SELECT subtask_id FROM queue_results WHERE subtask_id = ANY($1::text[])`, [subtaskIds]);
    return new Set(r.rows.map((row) => row.subtask_id as string));
  }

  /** The verifications this coordinator held before a restart, oldest first. */
  async listPendingVerifications<S = unknown>(coordinatorId: string): Promise<S[]> {
    const r = await this.pool.query(`SELECT state_json FROM pending_verifications WHERE coordinator_id = $1 ORDER BY started_at_ms ASC`, [coordinatorId]);
    return r.rows.map((row) => (typeof row.state_json === "string" ? JSON.parse(row.state_json) : row.state_json) as S);
  }

  // ── Reserved capacity ──
  async upsertReservation(r: Reservation): Promise<void> {
    await this.pool.query(
      `INSERT INTO compute_reservations (reservation_id, account_id, record_json, updated_at_ms) VALUES ($1,$2,$3,$4)
       ON CONFLICT (reservation_id) DO UPDATE SET record_json = EXCLUDED.record_json, updated_at_ms = EXCLUDED.updated_at_ms`,
      [r.id, r.accountId, JSON.stringify(r), Date.now()]
    );
  }

  async insertUsage(r: UsageRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO usage_records (usage_id, account_id, at_ms, record_json) VALUES ($1,$2,$3,$4) ON CONFLICT (usage_id) DO UPDATE SET record_json = EXCLUDED.record_json`,
      [r.id, r.accountId, r.atMs, JSON.stringify(r)]
    );
  }

  async listUsage(accountId: string, sinceMs: number, limit = 20_000): Promise<UsageRecord[]> {
    const r = await this.pool.query(`SELECT record_json FROM usage_records WHERE account_id = $1 AND at_ms >= $2 ORDER BY at_ms DESC LIMIT $3`, [accountId, sinceMs, limit]);
    return r.rows.map((row) => (typeof row.record_json === "string" ? JSON.parse(row.record_json) : row.record_json) as UsageRecord);
  }

  async getReservation(id: string): Promise<Reservation | null> {
    const r = await this.pool.query(`SELECT record_json FROM compute_reservations WHERE reservation_id = $1`, [id]);
    const row = r.rows[0];
    if (!row) return null;
    return (typeof row.record_json === "string" ? JSON.parse(row.record_json) : row.record_json) as Reservation;
  }

  /**
   * Compare-and-set end of a lease: writes `ended` only while the stored row is still active (or
   * missing). Coordinators sharing this database race here; exactly one gets true and settles.
   */
  async endReservationIfActive(ended: Reservation): Promise<boolean> {
    const r = await this.pool.query(
      `INSERT INTO compute_reservations (reservation_id, account_id, record_json, updated_at_ms) VALUES ($1,$2,$3,$4)
       ON CONFLICT (reservation_id) DO UPDATE SET record_json = EXCLUDED.record_json, updated_at_ms = EXCLUDED.updated_at_ms
       WHERE compute_reservations.record_json->>'status' = 'active'
       RETURNING reservation_id`,
      [ended.id, ended.accountId, JSON.stringify(ended), Date.now()]
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** Newest heartbeat any coordinator on this database recorded per agent (agent_registry). */
  async agentLastSeenMs(agentIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (agentIds.length === 0) return out;
    const r = await this.pool.query(`SELECT agent_id, last_seen_ms FROM agent_registry WHERE agent_id = ANY($1::text[])`, [agentIds]);
    for (const row of r.rows) out.set(row.agent_id, Number(row.last_seen_ms));
    return out;
  }

  /** Active leases and those ended in the last week. */
  async listReservations(): Promise<Reservation[]> {
    const r = await this.pool.query(`SELECT record_json FROM compute_reservations WHERE updated_at_ms > $1`, [Date.now() - 7 * 24 * 3_600_000]);
    return r.rows.map((row) => (typeof row.record_json === "string" ? JSON.parse(row.record_json) : row.record_json) as Reservation);
  }

  async latestPriceEpoch(resourceClass: "cpu" | "gpu"): Promise<PriceEpochRecord | null> {
    const result = await this.pool.query(
      `SELECT epoch_id, coordinator_id, resource_class, price_per_compute_unit_sats, supply_index,
              demand_index, negotiated_with_json, signature, created_at_ms
       FROM price_epochs
       WHERE resource_class = $1
       ORDER BY created_at_ms DESC
       LIMIT 1`,
      [resourceClass]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      epochId: row.epoch_id,
      coordinatorId: row.coordinator_id,
      resourceClass: row.resource_class,
      pricePerComputeUnitSats: Number(row.price_per_compute_unit_sats),
      supplyIndex: Number(row.supply_index),
      demandIndex: Number(row.demand_index),
      negotiatedWith: Array.isArray(row.negotiated_with_json) ? row.negotiated_with_json : [],
      signature: row.signature,
      createdAtMs: Number(row.created_at_ms)
    };
  }

  async persistCoordinatorFeeEvent(event: CoordinatorFeeEvent): Promise<void> {
    await this.pool.query(
      `INSERT INTO coordinator_fee_events (
        event_id, coordinator_id, intent_id, fee_wallet_account_id, fee_sats, created_at_ms
      ) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (event_id) DO NOTHING`,
      [event.eventId, event.coordinatorId, event.intentId, event.feeWalletAccountId, event.feeSats, event.createdAtMs]
    );
  }

  /** One account's purchases created since `sinceMs` (the open-invoice count). */
  async listPaymentIntentsForAccountSince(accountId: string, sinceMs: number): Promise<Array<Pick<PaymentIntent, "accountId" | "amountSats" | "quotedCredits" | "status" | "createdAtMs">>> {
    const result = await this.pool.query(
      `SELECT account_id, amount_sats, quoted_credits, status, created_at_ms
       FROM payment_intents
       WHERE account_id = $1 AND created_at_ms >= $2`,
      [accountId, sinceMs]
    );
    return result.rows.map((row) => ({
      accountId: row.account_id,
      amountSats: Number(row.amount_sats),
      quotedCredits: Number(row.quoted_credits),
      status: row.status,
      createdAtMs: Number(row.created_at_ms)
    }));
  }

  /**
   * Intents marked expired that were created at or after `sinceMs` (late-settlement recovery),
   * oldest first, one page after the (createdAtMs, intentId) cursor.
   */
  async listExpiredPaymentIntentsSince(sinceMs: number, limit = 500, after?: { createdAtMs: number; intentId: string }): Promise<PaymentIntent[]> {
    const result = await this.pool.query(
      `SELECT intent_id, account_id, coordinator_id, wallet_type, network, invoice_ref, amount_sats,
              coordinator_fee_bps, coordinator_fee_sats, net_sats, quoted_credits, status, created_at_ms,
              settled_at_ms, tx_ref, payment_hash
       FROM payment_intents
       WHERE status = 'expired' AND created_at_ms >= $1
         AND ($3::bigint IS NULL OR (created_at_ms, intent_id) > ($3::bigint, $4::text))
       ORDER BY created_at_ms ASC, intent_id ASC
       LIMIT $2`,
      [sinceMs, limit, after?.createdAtMs ?? null, after?.intentId ?? null]
    );
    return result.rows.map((row) => ({
      intentId: row.intent_id,
      accountId: row.account_id,
      coordinatorId: row.coordinator_id,
      walletType: row.wallet_type,
      network: row.network,
      invoiceRef: row.invoice_ref,
      amountSats: Number(row.amount_sats),
      coordinatorFeeBps: Number(row.coordinator_fee_bps),
      coordinatorFeeSats: Number(row.coordinator_fee_sats),
      netSats: Number(row.net_sats),
      quotedCredits: Number(row.quoted_credits),
      status: row.status,
      createdAtMs: Number(row.created_at_ms),
      settledAtMs: row.settled_at_ms ? Number(row.settled_at_ms) : undefined,
      txRef: row.tx_ref ?? undefined,
      paymentHash: row.payment_hash ?? undefined
    }));
  }

  /**
   * Run `fn` holding one account's purchase lock across every coordinator on this database, so a
   * buy's cap check and invoice creation are serialised network-wide (both seeds). Waits up to
   * `waitMs` for the lock, then throws `purchase_lock_busy`.
   */
  async withAccountPurchaseLock<T>(accountId: string, fn: () => Promise<T>, waitMs = 20_000): Promise<T> {
    const client = await this.pool.connect();
    let held = false;
    try {
      const deadline = Date.now() + waitMs;
      for (;;) {
        const r = await client.query("SELECT pg_try_advisory_lock($1, hashtext($2)) AS got", [PURCHASE_LOCK_NAMESPACE, accountId]);
        held = r.rows[0]?.got === true;
        if (held) break;
        if (Date.now() >= deadline) throw new Error("purchase_lock_busy");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return await fn();
    } finally {
      if (held) await client.query("SELECT pg_advisory_unlock($1, hashtext($2))", [PURCHASE_LOCK_NAMESPACE, accountId]).catch(() => undefined);
      client.release();
    }
  }

  async listPendingPaymentIntents(limit = 200): Promise<PaymentIntent[]> {
    const result = await this.pool.query(
      `SELECT intent_id, account_id, coordinator_id, wallet_type, network, invoice_ref, amount_sats,
              coordinator_fee_bps, coordinator_fee_sats, net_sats, quoted_credits, status, created_at_ms,
              settled_at_ms, tx_ref, payment_hash
       FROM payment_intents
       WHERE status = 'created'
       ORDER BY created_at_ms ASC
       LIMIT $1`,
      [limit]
    );
    return result.rows.map((row) => ({
      intentId: row.intent_id,
      accountId: row.account_id,
      coordinatorId: row.coordinator_id,
      walletType: row.wallet_type,
      network: row.network,
      invoiceRef: row.invoice_ref,
      amountSats: Number(row.amount_sats),
      coordinatorFeeBps: Number(row.coordinator_fee_bps),
      coordinatorFeeSats: Number(row.coordinator_fee_sats),
      netSats: Number(row.net_sats),
      quotedCredits: Number(row.quoted_credits),
      status: row.status,
      createdAtMs: Number(row.created_at_ms),
      settledAtMs: row.settled_at_ms ? Number(row.settled_at_ms) : undefined,
      txRef: row.tx_ref ?? undefined,
      paymentHash: row.payment_hash ?? undefined
    }));
  }

  async upsertTreasuryPolicy(policy: TreasuryPolicy): Promise<void> {
    await this.pool.query(
      `INSERT INTO treasury_policies (
        policy_id, treasury_account_id, multisig_descriptor, quorum_threshold, total_custodians,
        approved_coordinator_ids_json, key_rotation_days, status, created_at_ms, updated_at_ms
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT (policy_id) DO UPDATE SET
        multisig_descriptor = EXCLUDED.multisig_descriptor,
        quorum_threshold = EXCLUDED.quorum_threshold,
        total_custodians = EXCLUDED.total_custodians,
        approved_coordinator_ids_json = EXCLUDED.approved_coordinator_ids_json,
        key_rotation_days = EXCLUDED.key_rotation_days,
        status = EXCLUDED.status,
        updated_at_ms = EXCLUDED.updated_at_ms`,
      [
        policy.policyId,
        policy.treasuryAccountId,
        policy.multisigDescriptor,
        policy.quorumThreshold,
        policy.totalCustodians,
        JSON.stringify(policy.approvedCoordinatorIds),
        policy.keyRotationDays,
        policy.status,
        policy.createdAtMs,
        policy.updatedAtMs
      ]
    );
  }

  async latestTreasuryPolicy(): Promise<TreasuryPolicy | null> {
    const result = await this.pool.query(
      `SELECT policy_id, treasury_account_id, multisig_descriptor, quorum_threshold, total_custodians,
              approved_coordinator_ids_json, key_rotation_days, status, created_at_ms, updated_at_ms
       FROM treasury_policies
       ORDER BY updated_at_ms DESC
       LIMIT 1`
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      policyId: row.policy_id,
      treasuryAccountId: row.treasury_account_id,
      multisigDescriptor: row.multisig_descriptor,
      quorumThreshold: Number(row.quorum_threshold),
      totalCustodians: Number(row.total_custodians),
      approvedCoordinatorIds: Array.isArray(row.approved_coordinator_ids_json) ? row.approved_coordinator_ids_json : [],
      keyRotationDays: Number(row.key_rotation_days),
      status: row.status,
      createdAtMs: Number(row.created_at_ms),
      updatedAtMs: Number(row.updated_at_ms)
    };
  }

  async persistKeyCustodyEvent(event: KeyCustodyEvent): Promise<void> {
    await this.pool.query(
      `INSERT INTO key_custody_events (event_id, policy_id, actor_id, action, details, signature, created_at_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (event_id) DO NOTHING`,
      [event.eventId, event.policyId, event.actorId, event.action, event.details, event.signature, event.createdAtMs]
    );
  }

  async listKeyCustodyEvents(policyId: string, limit = 200): Promise<KeyCustodyEvent[]> {
    const result = await this.pool.query(
      `SELECT event_id, policy_id, actor_id, action, details, signature, created_at_ms
       FROM key_custody_events
       WHERE policy_id = $1
       ORDER BY created_at_ms DESC
       LIMIT $2`,
      [policyId, limit]
    );
    return result.rows.map((row) => ({
      eventId: row.event_id,
      policyId: row.policy_id,
      actorId: row.actor_id,
      action: row.action,
      details: row.details,
      signature: row.signature,
      createdAtMs: Number(row.created_at_ms)
    }));
  }
}


/* ------------------------------------------------------------------ */
/*  Work receipts + Merkle epochs (architecture step 2)                */
/* ------------------------------------------------------------------ */

const RECEIPT_EPOCH_COLUMNS =
  "epoch_id, coordinator_id, from_ms, to_ms, count, merkle_root, previous_root, signature, closed_at_ms, anchor_tx_ref, anchor_network";

export class PostgresReceiptStore implements ReceiptStore {
  constructor(private readonly pool: Pool) {}

  private static receiptFromRow(row: Record<string, any>): WorkReceipt {
    const json = row.receipt_json;
    return (typeof json === "string" ? JSON.parse(json) : json) as WorkReceipt;
  }

  private static epochFromRow(row: Record<string, any>): ReceiptEpoch {
    return {
      epochId: row.epoch_id,
      coordinatorId: row.coordinator_id,
      fromMs: Number(row.from_ms),
      toMs: Number(row.to_ms),
      count: Number(row.count),
      merkleRoot: row.merkle_root,
      previousRoot: row.previous_root ?? null,
      signature: row.signature,
      closedAtMs: Number(row.closed_at_ms),
      anchorTxRef: row.anchor_tx_ref ?? undefined,
      anchorNetwork: row.anchor_network ?? undefined
    };
  }

  async append(receipt: WorkReceipt): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO work_receipts (
         receipt_id, task_id, subtask_id, agent_id, coordinator_id, compute_class, credits, msat, msat_per_credit,
         started_at_ms, finished_at_ms, result_hash, receipt_json, epoch_id, stored_at_ms
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NULL,$14)
       ON CONFLICT (receipt_id) DO NOTHING`,
      [
        receipt.receiptId,
        receipt.taskId,
        receipt.subtaskId,
        receipt.agentId,
        receipt.coordinatorId,
        receipt.computeClass,
        receipt.credits,
        receipt.msat,
        receipt.msatPerCredit,
        receipt.startedAtMs,
        receipt.finishedAtMs,
        receipt.resultHash,
        JSON.stringify(receipt),
        Date.now()
      ]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async get(receiptId: string): Promise<WorkReceipt | null> {
    const result = await this.pool.query(`SELECT receipt_json FROM work_receipts WHERE receipt_id = $1`, [receiptId]);
    const row = result.rows[0];
    return row ? PostgresReceiptStore.receiptFromRow(row) : null;
  }

  async listSince(cursor: string | null, limit?: number): Promise<ReceiptPage> {
    const after = parseCursor(cursor);
    const result = await this.pool.query(
      `SELECT seq, receipt_json FROM work_receipts WHERE seq > $1 ORDER BY seq ASC LIMIT $2`,
      [after, clampLimit(limit)]
    );
    const receipts = result.rows.map((row) => PostgresReceiptStore.receiptFromRow(row));
    const last = result.rows.length > 0 ? String(result.rows[result.rows.length - 1].seq) : String(after);
    return { receipts, nextCursor: last };
  }

  async listUnassigned(coordinatorId: string, untilMs: number, limit?: number): Promise<WorkReceipt[]> {
    const result = await this.pool.query(
      `SELECT receipt_json FROM work_receipts
       WHERE coordinator_id = $1 AND epoch_id IS NULL AND finished_at_ms < $2
       ORDER BY seq ASC LIMIT $3`,
      [coordinatorId, untilMs, clampLimit(limit, 10_000)]
    );
    return result.rows.map((row) => PostgresReceiptStore.receiptFromRow(row));
  }

  async listByEpoch(epochId: string): Promise<WorkReceipt[]> {
    const result = await this.pool.query(
      `SELECT receipt_json FROM work_receipts WHERE epoch_id = $1 ORDER BY seq ASC`,
      [epochId]
    );
    return result.rows.map((row) => PostgresReceiptStore.receiptFromRow(row));
  }

  async epochIdForReceipt(receiptId: string): Promise<string | null> {
    const result = await this.pool.query(`SELECT epoch_id FROM work_receipts WHERE receipt_id = $1`, [receiptId]);
    return result.rows[0]?.epoch_id ?? null;
  }

  async latestEpoch(coordinatorId: string): Promise<ReceiptEpoch | null> {
    const result = await this.pool.query(
      `SELECT ${RECEIPT_EPOCH_COLUMNS} FROM receipt_epochs WHERE coordinator_id = $1
       ORDER BY to_ms DESC, closed_at_ms DESC LIMIT 1`,
      [coordinatorId]
    );
    const row = result.rows[0];
    return row ? PostgresReceiptStore.epochFromRow(row) : null;
  }

  async getEpoch(epochId: string): Promise<ReceiptEpoch | null> {
    const result = await this.pool.query(`SELECT ${RECEIPT_EPOCH_COLUMNS} FROM receipt_epochs WHERE epoch_id = $1`, [epochId]);
    const row = result.rows[0];
    return row ? PostgresReceiptStore.epochFromRow(row) : null;
  }

  async persistEpoch(epoch: ReceiptEpoch, receiptIds?: string[]): Promise<void> {
    await this.pool.query(
      `INSERT INTO receipt_epochs (${RECEIPT_EPOCH_COLUMNS})
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (epoch_id) DO UPDATE SET
         anchor_tx_ref = COALESCE(EXCLUDED.anchor_tx_ref, receipt_epochs.anchor_tx_ref),
         anchor_network = COALESCE(EXCLUDED.anchor_network, receipt_epochs.anchor_network)`,
      [
        epoch.epochId,
        epoch.coordinatorId,
        epoch.fromMs,
        epoch.toMs,
        epoch.count,
        epoch.merkleRoot,
        epoch.previousRoot ?? null,
        epoch.signature,
        epoch.closedAtMs,
        epoch.anchorTxRef ?? null,
        epoch.anchorNetwork ?? null
      ]
    );
    if (receiptIds && receiptIds.length > 0) {
      await this.pool.query(`UPDATE work_receipts SET epoch_id = $1 WHERE receipt_id = ANY($2::text[])`, [epoch.epochId, receiptIds]);
    }
  }
}

/** Durable, cross-instance replay protection for signed agent requests (`request_nonces`). */
export class PostgresNonceStore implements NonceStore {
  constructor(private readonly pool: Pool) {}

  async exists(nonce: string): Promise<boolean> {
    const r = await this.pool.query(`SELECT 1 FROM request_nonces WHERE nonce = $1 AND expires_at_ms >= $2`, [nonce, Date.now()]);
    return (r.rowCount ?? 0) > 0;
  }

  async insert(nonce: string, sourceId: string, expiresAtMs: number): Promise<void> {
    await this.insertIfAbsent(nonce, sourceId, expiresAtMs);
  }

  /** One statement: a fresh nonce inserts (or takes over an expired row); a live duplicate does not. */
  async insertIfAbsent(nonce: string, sourceId: string, expiresAtMs: number): Promise<boolean> {
    const r = await this.pool.query(
      `INSERT INTO request_nonces (nonce, source_id, expires_at_ms) VALUES ($1, $2, $3)
       ON CONFLICT (nonce) DO UPDATE SET source_id = EXCLUDED.source_id, expires_at_ms = EXCLUDED.expires_at_ms
         WHERE request_nonces.expires_at_ms < $4
       RETURNING nonce`,
      [nonce, sourceId, expiresAtMs, Date.now()]
    );
    return (r.rowCount ?? 0) > 0;
  }

  async prune(): Promise<void> {
    await this.pool.query(`DELETE FROM request_nonces WHERE expires_at_ms < $1`, [Date.now()]);
  }
}

function rowToCallbackPin(row: any): CallbackPin {
  return {
    accountId: row.account_id,
    destination: row.destination,
    origin: row.callback_origin,
    pinnedAtMs: Number(row.pinned_at_ms),
    ...(row.changed_origin ? { changedOrigin: row.changed_origin, changedAtMs: Number(row.changed_at_ms) } : {}),
    ...(row.notified_at_ms != null ? { notifiedAtMs: Number(row.notified_at_ms) } : {})
  };
}

const PIN_COLUMNS = "account_id, destination, callback_origin, pinned_at_ms, changed_origin, changed_at_ms, notified_at_ms";

/** LNURL callback pins (`payout_callback_pins`), shared by every coordinator on this database. */
export class PostgresCallbackPinStore implements CallbackPinStore {
  constructor(private readonly pool: Pool) {}

  async getCallbackPin(accountId: string, destination: string): Promise<CallbackPin | null> {
    const r = await this.pool.query(`SELECT ${PIN_COLUMNS} FROM payout_callback_pins WHERE account_id = $1 AND destination = $2`, [accountId, destination]);
    return r.rows[0] ? rowToCallbackPin(r.rows[0]) : null;
  }

  async listCallbackPins(accountId: string): Promise<CallbackPin[]> {
    const r = await this.pool.query(`SELECT ${PIN_COLUMNS} FROM payout_callback_pins WHERE account_id = $1 ORDER BY pinned_at_ms`, [accountId]);
    return r.rows.map(rowToCallbackPin);
  }

  async pinCallbackOrigin(accountId: string, destination: string, origin: string, nowMs: number): Promise<CallbackPin> {
    await this.pool.query(
      `INSERT INTO payout_callback_pins (account_id, destination, callback_origin, pinned_at_ms) VALUES ($1,$2,$3,$4)
       ON CONFLICT (account_id, destination) DO NOTHING`,
      [accountId, destination, origin, nowMs]
    );
    return (await this.getCallbackPin(accountId, destination))!;
  }

  async markCallbackChanged(accountId: string, destination: string, changedOrigin: string, nowMs: number): Promise<void> {
    await this.pool.query(
      `UPDATE payout_callback_pins SET changed_origin = $3, changed_at_ms = $4, notified_at_ms = NULL
       WHERE account_id = $1 AND destination = $2 AND changed_origin IS DISTINCT FROM $3`,
      [accountId, destination, changedOrigin, nowMs]
    );
  }

  async claimCallbackNotification(accountId: string, destination: string, nowMs: number): Promise<CallbackPin | null> {
    const r = await this.pool.query(
      `UPDATE payout_callback_pins SET notified_at_ms = $3
       WHERE account_id = $1 AND destination = $2 AND changed_origin IS NOT NULL AND notified_at_ms IS NULL
       RETURNING ${PIN_COLUMNS}`,
      [accountId, destination, nowMs]
    );
    return r.rows[0] ? rowToCallbackPin(r.rows[0]) : null;
  }

  async releaseCallbackNotification(accountId: string, destination: string): Promise<void> {
    await this.pool.query(`UPDATE payout_callback_pins SET notified_at_ms = NULL WHERE account_id = $1 AND destination = $2`, [accountId, destination]);
  }

  async confirmCallbackChange(accountId: string, destination: string, changedOrigin: string, nowMs: number): Promise<boolean> {
    const r = await this.pool.query(
      `UPDATE payout_callback_pins SET callback_origin = changed_origin, pinned_at_ms = $4, changed_origin = NULL, changed_at_ms = NULL, notified_at_ms = NULL
       WHERE account_id = $1 AND destination = $2 AND changed_origin = $3`,
      [accountId, destination, changedOrigin, nowMs]
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** Infrastructure-host addresses of the same account keep their pins (they did not change). */
  async resetCallbackPins(accountId: string, keepDestination: string | null): Promise<void> {
    await this.pool.query(
      `DELETE FROM payout_callback_pins WHERE account_id = $1 AND destination IS DISTINCT FROM $2
         AND destination NOT IN (SELECT lightning_address FROM infrastructure_hosts WHERE account_id = $1 AND lightning_address IS NOT NULL)`,
      [accountId, keepDestination]
    );
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapIssuanceEpochRow(row: any): IssuanceEpochRecord {
  return {
    issuanceEpochId: row.issuance_epoch_id,
    coordinatorId: row.coordinator_id,
    windowStartMs: Number(row.window_start_ms),
    windowEndMs: Number(row.window_end_ms),
    loadIndex: Number(row.load_index),
    dailyPoolTokens: Number(row.daily_pool_tokens),
    hourlyTokens: Number(row.hourly_tokens),
    totalWeightedContribution: Number(row.total_weighted_contribution),
    contributionCount: Number(row.contribution_count),
    finalized: Boolean(row.finalized),
    createdAtMs: Number(row.created_at_ms)
  };
}

const BLACKLIST_COLUMNS = `event_id, agent_id, reason_code, reason, evidence_hash_sha256, reporter_id,
  reporter_public_key_pem, reporter_signature, evidence_signature_verified, evidence_ref,
  source_coordinator_id, reported_by, timestamp_ms, expires_at_ms, prev_event_hash,
  event_hash, coordinator_signature`;

function blacklistRow(row: Record<string, any>): BlacklistRecord {
  return {
    eventId: row.event_id,
    agentId: row.agent_id,
    reasonCode: row.reason_code,
    reason: row.reason,
    evidenceHashSha256: row.evidence_hash_sha256,
    reporterId: row.reporter_id,
    reporterPublicKeyPem: row.reporter_public_key_pem ?? undefined,
    reporterSignature: row.reporter_signature ?? undefined,
    evidenceSignatureVerified: Boolean(row.evidence_signature_verified),
    evidenceRef: row.evidence_ref ?? undefined,
    sourceCoordinatorId: row.source_coordinator_id,
    reportedBy: row.reported_by,
    timestampMs: Number(row.timestamp_ms),
    expiresAtMs: row.expires_at_ms ? Number(row.expires_at_ms) : undefined,
    prevEventHash: row.prev_event_hash,
    eventHash: row.event_hash,
    coordinatorSignature: row.coordinator_signature
  };
}
