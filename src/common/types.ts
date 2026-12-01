// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

export type Language = "python" | "javascript";

export type QueueReasonCode =
  | "outside_subset"
  | "timeout"
  | "model_limit"
  | "manual";

export interface RunResult {
  language: Language;
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  queueForCloud: boolean;
  queueReason?: QueueReasonCode;
  /**
   * The program itself ran and ended (an exit status, a time or output limit it hit). False or
   * absent: it never ran or the runner failed (sandbox missing or broken, Docker error, aborted, a
   * timeout before it printed anything). Tells a program that failed apart from an agent that did.
   */
  executed?: boolean;
}

export interface IterationRecord {
  iteration: number;
  plan: string;
  code: string;
  runResult: RunResult;
}

export interface AgentExecution {
  plan: string;
  generatedCode: string;
  runResult: RunResult;
  iterations: number;
  history: IterationRecord[];
  escalated: boolean;
  escalationReason?: string;
}

export interface ExecutionPolicy {
  cpuCapPercent: number;
  memoryLimitMb: number;
  idleOnly: boolean;
  maxConcurrentTasks: number;
  allowedHours: {
    startHourUtc: number;
    endHourUtc: number;
  };
}

export type AgentMode = "swarm-only" | "ide-enabled";

export interface AgentRegistration {
  agentId: string;
  os: "debian" | "ubuntu" | "windows" | "macos" | "ios";
  version: string;
  mode: AgentMode;
  walletAccountId?: string;
}

export interface Subtask {
  id: string;
  taskId: string;
  kind: "micro_loop" | "single_step" | "inference";
  language: Language;
  input: string;
  timeoutMs: number;
  snapshotRef: string;
  projectMeta: TaskProjectMeta;
  requestedModel?: string;
  dependsOn?: string[];
  subtaskIndex?: number;
}

/** Why a job the agent did execute failed (see SubtaskResult.programError). */
export type ProgramErrorReason = "exit_nonzero" | "timeout" | "output_limit" | "outside_subset";

export interface SubtaskResult {
  subtaskId: string;
  taskId: string;
  agentId: string;
  /** The job succeeded: for code kinds, the program exited 0. */
  ok: boolean;
  output: string;
  error?: string;
  durationMs: number;
  /**
   * Code kinds, agents from this change on: the agent did its part. true when the program ran to an
   * end in the sandbox (or the sandbox policy refused the generated code); a failure is then the
   * job's, named by programError. false when the agent failed: model, sandbox, crash, or a timeout
   * before the program printed anything. Absent: an older agent (the coordinator judges !ok as an
   * agent failure, under the per-submitter cap; docs/security/agent-threat-model.md).
   */
  executed?: boolean;
  /** The program's exit status, when it ran. */
  exitCode?: number;
  /** With executed and !ok: why the job failed. */
  programError?: ProgramErrorReason;
  snapshotRef?: string;
  reportNonce?: string;
  reportSignature?: string;
}

export interface LocalModelManifest {
  modelId: string;
  sourceUrl: string;
  checksumSha256: string;
  signature: string;
  provider: "edgecoder-local" | "ollama-local";
}

export type ResourceClass = "cpu" | "gpu";
export type NetworkMode = "public_mesh" | "enterprise_overlay";

export interface TaskProjectMeta {
  projectId: string;
  tenantId?: string;
  resourceClass: ResourceClass;
  priority: number;
  /** Compute class the requester wants: cpu | apple | gpu | gpu.dc, or "any" (legacy ids are mapped on the way in). */
  computeClass?: string;
  /** Requester's maximum price in msat per credit; an agent may claim only if its ask is at or below it. */
  maxBidMsatPerCredit?: number;
  /** Capability constraints: only an agent with at least this much discrete GPU VRAM (GB) may claim. */
  minVramGb?: number;
  /** Capability constraints: only an agent with at least this much system / unified memory (GB) may claim. */
  minMemoryGb?: number;
  /** Only an agent whose rolling reliability score (0..1) is at least this may claim. */
  minReliability?: number;
  /** Run only on an agent owned by this account (your own machines; not billed). */
  onlyAccountId?: string;
  /** Run on the agent this reserved-capacity lease holds (src/economy/reservations.ts; the lease pays). */
  reservationId?: string;
}

export interface MeshPeerIdentity {
  peerId: string;
  publicKeyPem: string;
  coordinatorUrl: string;
  networkMode: NetworkMode;
}

export type MeshMessageType =
  | "peer_announce"
  | "queue_summary"
  | "task_offer"
  | "task_claim"
  | "result_announce"
  | "ordering_snapshot"
  | "blacklist_update"
  | "issuance_proposal"
  | "issuance_vote"
  | "issuance_commit"
  | "issuance_checkpoint"
  | "capability_summary"
  | "peer_exchange"
  | "capability_announce";

export type MeshPeerRole = "coordinator" | "agent" | "phone";

export interface PeerExchangePayload {
  peers: Array<{
    peerId: string;
    publicKeyPem: string;
    peerUrl: string;
    networkMode: NetworkMode;
    role: MeshPeerRole;
    lastSeenMs: number;
  }>;
}

export interface CapabilityAnnouncePayload {
  peerId: string;
  role: MeshPeerRole;
  models: string[];
  maxConcurrentTasks: number;
  currentLoad: number;
  deviceType: "server" | "laptop" | "phone";
}

export interface MeshMessage {
  id: string;
  type: MeshMessageType;
  fromPeerId: string;
  issuedAtMs: number;
  ttlMs: number;
  payload: Record<string, unknown>;
  signature: string;
}

export interface QueueEventRecord {
  id: string;
  eventType:
    | "task_enqueue"
    | "task_claim"
    | "task_complete"
    | "task_requeue"
    | "node_approval"
    | "node_validation"
    | "earnings_accrual"
    | "network_fee"
    | "payout_settled"
    | "fee_pool_distribution"
    | "payouts_pause_changed"
    | "stats_checkpoint_proposal"
    | "stats_checkpoint_signature"
    | "stats_checkpoint_commit";
  taskId: string;
  subtaskId?: string;
  actorId: string;
  sequence: number;
  issuedAtMs: number;
  prevHash: string;
  coordinatorId?: string;
  checkpointHeight?: number;
  checkpointHash?: string;
  payloadJson?: string;
  hash: string;
  signature: string;
}

export interface OrderingProof {
  recordId: string;
  hash: string;
  prevHash: string;
  sequence: number;
  signerPeerId: string;
}

export interface ComputeContributionReport {
  reportId: string;
  agentId: string;
  sourceAgentId?: string;
  taskId: string;
  resourceClass: ResourceClass;
  cpuSeconds: number;
  gpuSeconds: number;
  success: boolean;
  qualityScore: number;
  timestampMs: number;
  /** Parameter count (billions) of the model that served the task; sizes the credit rate (0/undefined = plain code execution). */
  modelParamSizeB?: number;
  /**
   * Credits per measured second of the agent's hardware tier (src/economy/compute-classes.ts).
   * Set by the coordinator; replaces the cpu/gpu base rate so credits × the class's flat price per
   * credit is the tier's hour price. Undefined (BLE mesh, older callers) keeps the base rate.
   */
  hardwareWeight?: number;
}

export interface CreditTransaction {
  txId: string;
  accountId: string;
  type: "earn" | "spend" | "adjust" | "held";
  credits: number;
  reason: string;
  timestampMs: number;
  relatedTaskId?: string;
  /**
   * Sats value (millisatoshi) locked when the row was written: for earn rows the payable
   * amount at the rate-oracle quote of that moment, for purchase rows the net sats paid.
   * Payouts are made against the sum of earn msat, never against credits × today's price.
   */
  msat?: number;
  /** Plans (src/db/plan-ledger.ts): "plan" allowance or "bought" cSats; absent = bought. */
  bucket?: "plan" | "bought";
  /** Plan grant rows: when what is left of them lapses (one period of rollover). */
  expiresAtMs?: number;
}

/** A Lightning payment from the coordinator's node to an account's wallet (worker or infrastructure host). */
export interface PayoutRecord {
  payoutId: string;
  accountId: string;
  coordinatorId: string;
  /** withdraw / auto: Lightning. onchain: an output of a batched on-chain payout (src/economy/onchain-payouts.ts). */
  kind: "withdraw" | "auto" | "onchain";
  /** The BOLT11 invoice paid; empty for an on-chain payout. */
  bolt11: string;
  /**
   * Hex payment hash from the invoice; unique, so a retried withdrawal can't pay twice. An on-chain
   * payout has no invoice: `onchain:<payoutId>` keeps the column unique.
   */
  paymentHash: string;
  amountMsat: number;
  feeMsat: number;
  maxFeeMsat: number;
  status: "pending" | "paid" | "failed";
  preimage?: string;
  error?: string;
  /** Lightning address or LNURL the auto payout used, or the Bitcoin address of an on-chain payout. */
  destination?: string;
  /** On-chain: the batch this payout is an output of, and its transaction once broadcast. */
  batchId?: string;
  txid?: string;
  createdAtMs: number;
  settledAtMs?: number;
}

/** A node hosting EdgeCoder infrastructure (coordinator, optionally a Bitcoin/Lightning node), paid from the network fee pool. */
export interface InfrastructureHost {
  hostId: string;
  /** Credit account that receives fee-pool distributions (defaults to host:<hostId>). */
  accountId: string;
  coordinatorUrl?: string;
  region?: string;
  /**
   * Services that count in the weight: the declared ones the receiving coordinator attested
   * (src/economy/host-attestation.ts). coordinator, bitcoind, lightning, electrs.
   */
  services: string[];
  /** What the host declared in its heartbeat, attested or not (display / diagnostics). */
  declaredServices?: string[];
  /** When `services` was last attested. */
  attestedAtMs?: number;
  /** Lightning node id the host declared (needed to attest the lightning service). */
  lightningNodeId?: string;
  lightningAddress?: string;
  firstSeenMs: number;
  lastSeenMs: number;
  /** Last heartbeat that counted toward uptime (at most one per heartbeat interval). */
  lastCountedMs?: number;
  /** Heartbeats observed in the current distribution window. */
  heartbeatsInWindow: number;
}

export interface CreditAccount {
  accountId: string;
  displayName: string;
  ownerUserId: string;
  createdAtMs: number;
}

export interface AccountMembership {
  accountId: string;
  userId: string;
  role: "owner" | "admin" | "member";
  createdAtMs: number;
}

export interface AgentOwnership {
  agentId: string;
  accountId: string;
  ownerUserId: string;
  machineLabel?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface OllamaRolloutRecord {
  rolloutId: string;
  targetType: "coordinator" | "agent";
  targetId: string;
  provider: "edgecoder-local" | "ollama-local";
  model: string;
  autoInstall: boolean;
  status: "requested" | "in_progress" | "applied" | "failed";
  requestedBy: string;
  requestedAtMs: number;
  updatedAtMs: number;
  error?: string;
}

export type RolloutStage = "canary" | "batch" | "full" | "paused" | "rolled_back";

export interface RolloutPolicy {
  rolloutId: string;
  modelId: string;
  targetProvider: "ollama-local" | "edgecoder-local";
  stage: RolloutStage;
  canaryPercent: number;
  batchSize: number;
  batchIntervalMs: number;
  healthCheckRequired: boolean;
  autoPromote: boolean;
  rollbackOnFailurePercent: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export type AgentRolloutStatus = "pending" | "downloading" | "applied" | "healthy" | "failed";

export interface AgentRolloutState {
  rolloutId: string;
  agentId: string;
  status: AgentRolloutStatus;
  modelVersion: string;
  updatedAtMs: number;
  error?: string;
}

export type BitcoinNetwork = "bitcoin" | "testnet" | "signet" | "regtest";
export type WalletType = "lightning" | "onchain";

export interface WalletAccount {
  accountId: string;
  walletType: WalletType;
  network: BitcoinNetwork;
  xpub?: string;
  lnNodePubkey?: string;
  payoutAddress?: string;
  encryptedSecretRef?: string;
  createdAtMs: number;
  /** The old server-generated payout address was retired; the user must set a destination. */
  payoutInvalidatedAtMs?: number;
}

export interface PaymentIntent {
  intentId: string;
  accountId: string;
  coordinatorId: string;
  /** "zcash": a Zcash plan or top-up payment, written settled by the seed (src/economy/zcash-seed.ts). */
  walletType: WalletType | "zcash";
  network: BitcoinNetwork;
  invoiceRef: string;
  amountSats: number;
  coordinatorFeeBps: number;
  coordinatorFeeSats: number;
  netSats: number;
  quotedCredits: number;
  status: "created" | "settled" | "expired" | "cancelled";
  createdAtMs: number;
  settledAtMs?: number;
  txRef?: string;
  /** Lightning payment hash of the invoice (unique per intent). */
  paymentHash?: string;
}

export interface PriceEpochRecord {
  epochId: string;
  coordinatorId: string;
  resourceClass: ResourceClass;
  pricePerComputeUnitSats: number;
  supplyIndex: number;
  demandIndex: number;
  negotiatedWith: string[];
  signature: string;
  createdAtMs: number;
}

export interface RollingContributionShare {
  accountId: string;
  cpuSeconds: number;
  gpuSeconds: number;
  avgQualityScore: number;
  reliabilityScore: number;
  weightedContribution: number;
}

export interface IssuanceEpochRecord {
  issuanceEpochId: string;
  coordinatorId: string;
  windowStartMs: number;
  windowEndMs: number;
  loadIndex: number;
  dailyPoolTokens: number;
  hourlyTokens: number;
  totalWeightedContribution: number;
  contributionCount: number;
  finalized: boolean;
  createdAtMs: number;
}

export interface IssuanceAllocationRecord {
  allocationId: string;
  issuanceEpochId: string;
  accountId: string;
  weightedContribution: number;
  allocationShare: number;
  issuedTokens: number;
  createdAtMs: number;
}

export interface IssuancePayoutEvent {
  payoutEventId: string;
  issuanceEpochId: string;
  accountId: string;
  payoutType: "contributor" | "coordinator_service" | "reserve";
  tokens: number;
  sourceIntentId?: string;
  createdAtMs: number;
}

export interface QuorumVoteRecord {
  voterCoordinatorId: string;
  vote: "approve" | "reject";
  signature: string;
  votedAtMs: number;
}

export interface QuorumLedgerRecord {
  recordId: string;
  recordType: "issuance_proposal" | "issuance_vote" | "issuance_commit" | "issuance_checkpoint";
  epochId: string;
  coordinatorId: string;
  prevHash: string;
  hash: string;
  payloadJson: string;
  signature: string;
  createdAtMs: number;
}

export interface BitcoinAnchorRecord {
  anchorId: string;
  epochId: string;
  checkpointHash: string;
  anchorNetwork: BitcoinNetwork;
  txRef: string;
  /**
   * #46: "pending" = broadcast (real txid in txRef), below the required confirmation
   * depth or reorged out; "anchored" = at least the required confirmations on chain;
   * "broadcasting" = written just before broadcast, so a crash mid-broadcast is visible;
   * "needs_admin" = #103 reconciliation gave up after N attempts; an operator must resolve it.
   */
  status: "pending" | "anchored" | "failed" | "broadcasting" | "needs_admin";
  anchoredAtMs?: number;
  createdAtMs: number;
  /** #46: confirmations seen at the last check. */
  confirmations?: number;
  /** #46: block that included the tx at the last check (reorg detection). */
  blockHash?: string;
  blockHeight?: number;
  lastCheckedAtMs?: number;
  /** #103: failed reconciliation attempts (lookup errors) for broadcasting/stuck rows. */
  reconcileAttempts?: number;
  /**
   * #109 review: when reconciliation abandoned this row's tx (abandontransaction) and marked it
   * failed. The txid is kept and watched; if it confirms anyway the row is re-marked anchored.
   */
  abandonedAtMs?: number;
  /**
   * #46: provider that broadcast this row ("bitcoind" | "anchor-proxy" | "mock"). Unset on rows
   * written before the column existed. "mock" rows carry a made-up txid and are reported as
   * simulated at read time (anchor-status.ts).
   */
  anchorProvider?: string;
}

export interface CoordinatorFeeEvent {
  eventId: string;
  coordinatorId: string;
  intentId: string;
  feeWalletAccountId: string;
  feeSats: number;
  createdAtMs: number;
}

export interface TreasuryPolicy {
  policyId: string;
  treasuryAccountId: string;
  multisigDescriptor: string;
  quorumThreshold: number;
  totalCustodians: number;
  approvedCoordinatorIds: string[];
  keyRotationDays: number;
  status: "draft" | "active" | "retired";
  createdAtMs: number;
  updatedAtMs: number;
}

export interface KeyCustodyEvent {
  eventId: string;
  policyId: string;
  actorId: string;
  action: "create_policy" | "activate_policy" | "rotate_key" | "approve_release";
  details: string;
  signature: string;
  createdAtMs: number;
}

export interface BlacklistRecord {
  eventId: string;
  agentId: string;
  reason: string;
  reasonCode: BlacklistReasonCode;
  evidenceHashSha256: string;
  reporterId: string;
  reporterPublicKeyPem?: string;
  reporterSignature?: string;
  evidenceSignatureVerified: boolean;
  evidenceRef?: string;
  sourceCoordinatorId: string;
  reportedBy: string;
  timestampMs: number;
  expiresAtMs?: number;
  prevEventHash: string;
  eventHash: string;
  coordinatorSignature: string;
}

export type BlacklistReasonCode =
  | "abuse_spam"
  | "abuse_malware"
  | "policy_violation"
  | "credential_abuse"
  | "dos_behavior"
  | "forged_results"
  | "manual_review"
  | "tampered_binary"
  | "behavioral_anomaly";

export interface PaymentReceipt {
  intentId: string;
  accountId: string;
  creditsMinted: number;
  coordinatorSignature: string;
  timestampMs: number;
}

// --- BLE Local Mesh Types ---

export interface BLEPeerEntry {
  agentId: string;
  meshTokenHash: string;
  accountId: string;
  model: string;
  modelParamSize: number;
  memoryMB: number;
  batteryPct: number;
  currentLoad: number;
  deviceType: "phone" | "laptop" | "workstation";
  rssi: number;
  lastSeenMs: number;
  taskSuccessCount?: number;
  taskFailCount?: number;
  /** The X25519 seal key it publishes (base64; src/mesh/ble/ble-seal.ts); absent on older versions. */
  sealKey?: string;
  /** The pairing exchange it speaks (2: src/mesh/ble/ble-pair.ts); absent on older versions. */
  pair?: number;
}

export interface BLETaskRequest {
  requestId: string;
  requesterId: string;
  task: string;
  language: Language;
  failedCode?: string;
  errorHistory?: string[];
  requesterSignature: string;
}

export interface BLETaskResponse {
  requestId: string;
  providerId: string;
  status: "completed" | "failed";
  generatedCode?: string;
  output?: string;
  cpuSeconds: number;
  providerSignature: string;
  /** #63: the account the provider will sign as `providerAccountId` in the co-sign step. */
  providerAccountId?: string;
}

/**
 * #63: co-sign step. After a completed task the requester sends the final transaction (canonical v3
 * fields, see src/credits/ble-tx-v3.ts) to the provider over the task-request characteristic with
 * `type: "cosign"`; the provider checks it against what it served and answers on the task-response
 * characteristic with its signature over the canonical bytes.
 */
export interface BLECosignRequest {
  type: "cosign";
  requestId: string;
  tx: {
    txId: string;
    requesterId: string;
    requesterAccountId: string;
    providerId: string;
    providerAccountId: string;
    taskHash: string;
    cpuMillis: number;
    creditMillis: number;
  };
}

export interface BLECosignResponse {
  type: "cosign_result";
  requestId: string;
  txId: string;
  status: "signed" | "rejected";
  providerSignature: string;
  reason?: string;
}

export interface BLECreditTransaction {
  txId: string;
  requesterId: string;
  providerId: string;
  requesterAccountId: string;
  providerAccountId: string;
  credits: number;
  cpuSeconds: number;
  taskHash: string;
  timestamp: number;
  requesterSignature: string;
  providerSignature: string;
}

/* ── Model Catalog & Swap ──────────────────────────────── */

export interface ModelCatalogEntry {
  modelId: string;
  displayName: string;
  paramSize: number;
  quantization: string;
  fileSizeBytes: number;
  downloadUrl: string;
  checksumSha256: string;
  platform: "ios" | "node" | "all";
  languages: string[];
  minMemoryMB: number;
}

export interface ModelSwapRequest {
  model: string;
}

export interface ModelSwapResponse {
  previous: string;
  active: string;
  status: "ready" | "pulling" | "error";
  paramSize: number;
  progress?: number;
  error?: string;
}

export interface ModelStatusResponse {
  model: string;
  paramSize: number;
  status: "ready" | "loading" | "error" | "no_model";
  ollamaHealthy: boolean;
  pullProgress?: number;
}

export interface ModelListEntry {
  modelId: string;
  paramSize: number;
  quantization?: string;
  installed: boolean;
  active: boolean;
  source: "ollama" | "cdn";
}

export type SandboxMode = "none" | "docker" | "vm";

export interface SandboxPolicy {
  required: boolean;          // Whether sandbox is mandatory
  allowedModes: SandboxMode[]; // Which sandbox modes are acceptable
  maxMemoryMB?: number;       // Memory limit for sandboxed execution
  maxCpuPercent?: number;     // CPU limit
  networkAccess?: boolean;    // Whether sandboxed code can access network
  timeoutMs?: number;         // Execution timeout override
}

export interface CapabilitySummaryPayload {
  coordinatorId: string;
  agentCount: number;
  chatEnabled?: boolean;
  modelAvailability: {
    [modelName: string]: {
      agentCount: number;
      totalParamCapacity: number;
      avgLoad: number;
    };
  };
  timestamp: number;
}
