// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Request schemas for agent registration, heartbeat, tasks and results.
 */
import { localWebCapabilitySchema } from "../../web-tool/local-web.js";
import { z } from "zod";
import type { ExecutionPolicy } from "../../common/types.js";
import {
  ACCEPTED_COMPUTE_CLASS_IDS,
  COMPUTE_CLASS_IDS,
  normalizeComputeClass,
  type ComputeClassId
} from "../../economy/compute-classes.js";
import { agentReceiptClaimSchema } from "../../receipts/issue.js";
import { isValidSnapshotRef } from "../snapshot-resolver.js";
import { spendOriginSchema } from "../../common/spend-origin.js";
// Imported for load order only: this module is set up after the app, as in coordinator.ts.
import "./app.js";

export const defaultPolicy: ExecutionPolicy = {
  cpuCapPercent: 50,
  memoryLimitMb: 2048,
  idleOnly: true,
  maxConcurrentTasks: 1,
  allowedHours: { startHourUtc: 22, endHourUtc: 6 }
};

const hardwareProfileSchema = z.object({
  cpuCores: z.number().int().min(1).max(4096).optional(),
  cpuModel: z.string().max(128).optional(),
  ramGb: z.number().min(0).max(65536).optional(),
  arch: z.string().max(16).optional(),
  platform: z.string().max(16).optional(),
  gpu: z
    .object({
      vendor: z.string().max(32).optional(),
      model: z.string().max(128).optional(),
      vramGb: z.number().min(0).max(8192).optional(),
      datacenter: z.boolean().optional(),
      count: z.number().int().min(1).max(64).optional()
    })
    .optional(),
  benchmarkScore: z.number().min(0).optional(),
  overridden: z.boolean().optional(),
  // A cloud host (src/cloud-host/): admitted only from CLOUD_HOST_OWNER_EMAILS (routes/agents.ts).
  cloud: z.object({ provider: z.string().min(1).max(32) }).optional()
});

/** The agent's self-benchmark (src/swarm/benchmark.ts). Plausibility evidence only; a malformed one is dropped, never a 400. */
const benchmarkReportSchema = z
  .object({
    version: z.literal(1),
    ranAtMs: z.number().nonnegative(),
    durationMs: z.number().nonnegative().max(3_600_000),
    cpu: z
      .object({
        workUnitsPerSec: z.number().nonnegative().max(1e9),
        threads: z.number().int().min(1).max(4096),
        processed: z.number().int().nonnegative(),
        elapsedMs: z.number().nonnegative(),
        digest: z.string().max(64)
      })
      .optional(),
    gpu: z
      .object({
        model: z.string().max(128),
        tokensPerSec: z.number().nonnegative().max(1e6),
        evalTokens: z.number().int().nonnegative().max(1e7),
        weightsGb: z.number().nonnegative().max(4096).optional(),
        bandwidthGbps: z.number().nonnegative().max(1e6).optional()
      })
      .optional(),
    loaded: z.object({ model: z.string().max(128), vramGb: z.number().nonnegative().max(8192) }).optional(),
    errors: z.array(z.string().max(120)).max(8).optional()
  })
  .optional()
  .catch(undefined);
/** Challenge kinds the agent can answer; absent (older agents) = none, so they stay at base tier. */
const challengeKindsSchema = z.array(z.string().max(16)).max(8).optional().catch(undefined);

/**
 * The agent's memory (src/swarm/memory-budget.ts MemoryTelemetry), for admission control
 * (memory-admission.ts). Lenient: a malformed report is dropped, never a rejected heartbeat.
 */
export const memoryTelemetrySchema = z
  .object({
    totalBytes: z.number().nonnegative(),
    availableBytes: z.number().nonnegative().optional(),
    pressure: z.enum(["normal", "warning", "critical"]),
    budgetBytes: z.number().nonnegative(),
    usedBytes: z.number().nonnegative(),
    loadedModels: z.array(z.object({ name: z.string().min(1).max(200), bytes: z.number().nonnegative() })).max(32),
    models: z.array(z.object({ name: z.string().min(1).max(200), bytes: z.number().nonnegative(), contextWindow: z.number().int().positive(), slots: z.number().int().min(1).max(64) })).max(64),
    paused: z.boolean().optional(),
    /** Installed models not served on the network (owner-only), with their estimated bytes. */
    ownerModels: z.array(z.object({ name: z.string().min(1).max(200), bytes: z.number().nonnegative() })).max(64).optional().catch(undefined),
    atMs: z.number()
  })
  .optional()
  .catch(undefined);

export const registerSchema = z.object({
  // Bounded: an agent id is copied into audit records, logs and every registry map.
  agentId: z.string().min(1).max(128).regex(/^[^\u0000-\u001f\u007f]+$/),
  deviceId: z.string().min(3).max(128).optional(),
  os: z.string().min(2),
  version: z.string(),
  mode: z.enum(["swarm-only", "ide-enabled"]),
  registrationToken: z.string().max(512).optional(),
  localModelProvider: z.enum(["edgecoder-local", "ollama-local"]).default("edgecoder-local"),
  /** Models installed in the agent's Ollama (network inference runs only on agents that have the model). */
  installedModels: z.array(z.string().min(1).max(200)).max(200).optional(),
  /** Installed models this host keeps off the network (too big for its memory budget): only its owner's own calls run them. */
  ownerModels: z.array(z.string().min(1).max(200)).max(200).optional().catch(undefined),
  activeModel: z.string().min(1).max(200).optional(),
  /** The engine that runs the agent's model (src/inference-api/openai-engine.ts); unset = Ollama. Unknown values are dropped. */
  inferenceEngine: z.enum(["ollama", "vllm", "mlx"]).optional().catch(undefined),
  /** vLLM / MLX: the served weights (HF repo id) behind activeModel, e.g. an AWQ or 4-bit MLX quant. */
  engineModel: z.string().min(1).max(200).optional().catch(undefined),
  clientType: z.string().min(1).max(64).default("edgecoder-native"),
  /** Hosting region code the agent runs in (FLY_REGION or AGENT_REGION), shown coarsely in GET /network/world. */
  region: z.string().regex(/^[a-z0-9-]{2,24}$/).optional().catch(undefined),
  /**
   * The agent's private IPv4 addresses with prefix ("192.168.1.23/24"), for LAN proximity between
   * the owner's own machines (src/swarm/lan-proximity.ts). Shared only with the owner's desktop app.
   */
  lanAddresses: z.array(z.string().max(18)).max(16).optional().catch(undefined),
  maxConcurrentTasks: z.number().int().min(1).max(64).default(1),
  powerTelemetry: z
    .object({
      onExternalPower: z.boolean().optional(),
      batteryLevelPct: z.number().min(0).max(100).optional(),
      lowPowerMode: z.boolean().optional(),
      updatedAtMs: z.number().optional(),
      onACPower: z.boolean().optional(),
      batteryPct: z.number().min(0).max(100).optional(),
      thermalState: z.enum(["nominal", "fair", "serious", "critical"]).optional(),
      cpuUsagePct: z.number().min(0).max(100).optional(),
      memoryUsagePct: z.number().min(0).max(100).optional(),
      deviceType: z.enum(["desktop", "laptop", "phone", "tablet", "server"]).optional()
    })
    .optional(),
  publicKeyPem: z.string().optional(),
  x25519PublicKey: z.string().optional(),
  /** Agents on Node 24.7+: ML-KEM-768 envelope key (base64 of 1184 bytes), for hybrid post-quantum envelopes. */
  mlkem768PublicKey: z.string().length(1580).regex(/^[A-Za-z0-9+/]+=*$/).optional(),
  sandboxMode: z.enum(["none", "docker", "vm"]).default("none"),
  /** Hardware the agent runs on; classified into a compute class that prices its seconds. */
  hardwareProfile: hardwareProfileSchema.optional(),
  /** Minimum price the agent will work for (msat per credit). Omit to track the class reference. */
  askMsatPerCredit: z.number().positive().max(1e9).optional(),
  benchmark: benchmarkReportSchema,
  challengeKinds: challengeKindsSchema,
  memory: memoryTelemetrySchema,
  binaryIntegrity: z
    .object({
      distHash: z.string(),
      releaseVersion: z.string(),
      releaseSignature: z.string(),
      distributionChannel: z.string(),
    })
    .optional()
});

export const heartbeatSchema = z.object({
  agentId: z.string(),
  /** #51: renew claim leases only; don't drain tunnel invites/notices or offers. */
  leaseOnly: z.boolean().optional(),
  /**
   * BHV006: the agent is about to go offline (an app update or quit, the machine going to sleep,
   * the process stopping, or a drain before a restart). Its claims go back on the queue now, and
   * none of them counts as abandoned.
   */
  goingOffline: z.enum(["update", "quit", "sleep", "shutdown", "drain"]).optional(),
  powerTelemetry: z
    .object({
      onExternalPower: z.boolean().optional(),
      batteryLevelPct: z.number().min(0).max(100).optional(),
      lowPowerMode: z.boolean().optional(),
      updatedAtMs: z.number().optional(),
      onACPower: z.boolean().optional(),
      batteryPct: z.number().min(0).max(100).optional(),
      thermalState: z.enum(["nominal", "fair", "serious", "critical"]).optional(),
      cpuUsagePct: z.number().min(0).max(100).optional(),
      memoryUsagePct: z.number().min(0).max(100).optional(),
      deviceType: z.enum(["desktop", "laptop", "phone", "tablet", "server"]).optional()
    })
    .optional(),
  activeModel: z.string().optional(),
  activeModelParamSize: z.number().optional(),
  /** #54: models in the agent's Ollama (/api/tags); refreshes the catalog. Signed heartbeats only. */
  installedModels: z.array(z.string().min(1).max(200)).max(200).optional(),
  /** Installed models kept off the network: only the owner's own calls run them. Signed heartbeats only. */
  ownerModels: z.array(z.string().min(1).max(200)).max(200).optional().catch(undefined),
  modelSwapInProgress: z.boolean().optional(),
  sandboxMode: z.enum(["none", "docker", "vm"]).optional(),
  /** Update the agent's ask; omit to leave it, 0 to track the class reference again. */
  askMsatPerCredit: z.number().min(0).max(1e9).optional(),
  /** A new self-benchmark (periodic). */
  benchmark: benchmarkReportSchema,
  /** Memory, loaded models and budget (admission control). */
  memory: memoryTelemetrySchema,
  /** Web calls this machine does itself for its owner's chats (src/web-tool/local-web.ts). Signed heartbeats only; a bad value is ignored. */
  localWeb: localWebCapabilitySchema.optional().catch(undefined)
});
/** Answer to a benchmark challenge handed out in a heartbeat response. */
export const benchmarkResponseSchema = z.object({
  agentId: z.string(),
  challengeId: z.string().min(1).max(128),
  kind: z.enum(["cpu", "gpu"]),
  solutions: z.array(z.number().int().nonnegative()).max(4096).optional(),
  output: z.string().max(16_000).optional(),
  evalCount: z.number().nonnegative().max(1e7).optional(),
  evalDurationMs: z.number().nonnegative().max(3_600_000).optional(),
  elapsedMs: z.number().nonnegative().max(3_600_000),
  declined: z.string().max(120).optional()
});
export const diagnosticsSchema = z.object({
  agentId: z.string(),
  events: z
    .array(
      z.object({
        eventAtMs: z.number().optional(),
        message: z.string().min(1).max(500)
      })
    )
    .max(40),
  source: z.string().optional(),
  runtimeState: z.string().optional(),
  modelState: z.string().optional()
});

/**
 * API edge for a class parameter: the four current ids plus the nine legacy ones, which are mapped
 * (never rejected) so stale clients, scripts and bookmarked portal URLs keep working.
 */
export const classParam = z
  .string()
  .refine((v) => normalizeComputeClass(v) !== undefined, { message: `computeClass must be one of ${COMPUTE_CLASS_IDS.join(", ")}` })
  .transform((v) => normalizeComputeClass(v) as ComputeClassId);
/** Capability constraint (GB): positive and bounded. */
const minGbParam = z.number().positive().max(4096).optional();

export const taskSchema = z.object({
  taskId: z.string(),
  prompt: z.string().min(1),
  /** What sent it, for the usage page (a connection, "EdgeCoder chat", ...). */
  source: z.string().max(80).optional(),
  /** What spent it, on the buyer's own usage record only (src/common/spend-origin.ts). */
  origin: spendOriginSchema.optional(),
  language: z.enum(["python", "javascript"]).default("python"),
  snapshotRef: z.string().min(1).refine(isValidSnapshotRef, {
    message: "snapshotRef must be a 40-char hex commit hash or an https:// tarball URL"
  }),
  submitterAccountId: z.string().default("anonymous"),
  projectId: z.string().default("default"),
  tenantId: z.string().optional(),
  resourceClass: z.enum(["cpu", "gpu"]).default("cpu"),
  priority: z.number().min(0).max(100).default(50),
  requestedModel: z.string().optional(),
  sandboxRequired: z.boolean().default(false),
  /**
   * Which class-market should run it (cpu | apple | gpu | gpu.dc), or "any". A legacy id
   * (gpu.c24, ...) is mapped onto its class with the capability it implied (see /submit).
   */
  computeClass: z.enum([...(ACCEPTED_COMPUTE_CLASS_IDS as [string, ...string[]]), "any"]).default("any"),
  /** Requester's ceiling in msat per credit. Default: class reference × (1 + MARKET_DEFAULT_BID_PREMIUM_BPS). */
  maxBidMsatPerCredit: z.number().positive().max(1e9).optional(),
  /** Only agents with at least this much discrete GPU VRAM may claim (e.g. 24 for a 30B model). Default: no constraint. */
  minVramGb: minGbParam,
  /** Only agents with at least this much system / unified memory may claim. Default: no constraint. */
  minMemoryGb: minGbParam,
  /** Only agents with a rolling reliability score (0..1) at least this high may claim; agents without enough evidence never do. */
  minReliability: z.number().positive().max(1).optional()
});

export const pullSchema = z.object({
  agentId: z.string(),
  /** Parallel model calls the agent runs (AGENT_PARALLEL_INFERENCE) and how many are free now. */
  inferenceSlots: z.number().int().min(1).max(16).optional(),
  freeInferenceSlots: z.number().int().min(0).max(16).optional(),
  /**
   * The context window (tokens) the agent serves every model call with; longer calls go elsewhere.
   * Up to 2M: a cloud host (src/cloud-host/) serves hosted models with 1M-token windows.
   */
  contextWindow: z.number().int().min(2048).max(2_000_000).optional(),
  /** The agent pulls at once on a work_available frame over its mesh WebSocket (dispatch.ts). */
  wake: z.boolean().optional(),
  /** AGENT_ALLOW_RESTRICTED_MODELS=1: the owner lets this agent take restricted-model calls (counts only signed). */
  allowRestrictedModels: z.boolean().optional(),
  /** Run 7 (cpu-steal.ts, host-steal.ts): share of its busy CPU time stolen over its last reading, and whether its steal guard holds it back. */
  cpuStealShare: z.number().min(0).max(1).optional(),
  cpuThrottled: z.boolean().optional()
});
export const resultSchema = z.object({
  subtaskId: z.string(),
  taskId: z.string(),
  agentId: z.string(),
  ok: z.boolean(),
  output: z.string(),
  error: z.string().optional(),
  durationMs: z.number(),
  /** Code kinds: the agent ran the job; a failure is then the program's (src/swarm/result-outcome.ts). */
  executed: z.boolean().optional(),
  exitCode: z.number().int().optional(),
  programError: z.enum(["exit_nonzero", "timeout", "output_limit", "outside_subset"]).optional(),
  reportNonce: z.string().optional(),
  reportSignature: z.string().optional(),
  /** #54: the model that produced the result (newer agents; covered by the request signature). */
  model: z.string().min(1).max(200).optional(),
  receipt: agentReceiptClaimSchema.optional() // work receipt claim signed by the agent (src/receipts)
});
