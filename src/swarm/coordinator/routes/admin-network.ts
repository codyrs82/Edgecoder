// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * GET /admin/network: the live state of this coordinator's part of the network for the portal's
 * admin page (Settings > Network): agents with their account, models, slots and claims; the queue;
 * dispatch and model-call latency; gaps (models asked for that nobody holds, models with no free
 * slot, agents gone quiet); and a time series sampled every 15 s, served over 1 h, 6 h, 24 h or 7 d.
 * The series carries the gaps too (#340): unmet requests and free slots per model, saturated models,
 * stale agents and live agents by region, so the page charts them over time.
 *
 * Gate: the admin token (x-admin-token, authorizeAdmin), exactly like /admin/revenue. The route is
 * registered in its own plugin with the same onRequest check, so it cannot be reached without it
 * (coordinator.ts skips the mesh-token check for every /admin/* path).
 *
 * Observation is additive: an onSend hook watches /inference/submit and /inference/chunks answers
 * (it never changes them), and a 15 s sampler reads state the coordinator already keeps. All of it
 * is in memory and bounded (src/swarm/network-observer.ts). The time series is also written to
 * Postgres once a minute and read back at start, so a deploy does not empty the graphs
 * (src/swarm/network-history.ts); without a database it is memory only.
 */
import { z } from "zod";
import { app, type CoordinatorApp } from "../app.js";
import { queue, reservations, identity, CC } from "../context.js";
import { pgStore } from "../../../db/store.js";
import { PostgresNetworkHistoryStore } from "../../../db/network-history-store.js";
import { NetworkHistory } from "../../network-history.js";
import { PostgresRoutingDecisionStore } from "../../../db/routing-decision-store.js";
import { RoutingHistory } from "../../routing-history.js";
import { agentMemoryRecord, agentUnavailable, circuitState, memoryLimited, MEMORY_FRESH_MS } from "../memory-admission.js";
import { accountsFor } from "../agent-accounts.js";
import { coordinatorRegion } from "../coordinator-region.js";
import { agentCapabilities, activeBlacklistRecord, AGENT_CONNECTED_WINDOW_MS } from "../agent-state.js";
import { authorizeAdmin } from "../auth.js";
import { agentContextWindow, agentLastPullMs, agentLoadReport, agentSocketConnected, freeModelSlots, pickupStats } from "../dispatch.js";
import { agentSocketLost } from "../agent-liveness.js";
import { promptCacheAffinity } from "../prompt-cache-affinity.js";
import { effectiveHardware, hardwareVerifier } from "../economy.js";
import { routableModels } from "../../model-catalog.js";
import { noteCallEnded, noteDecodeRate, noteServiceTime } from "../start-eta.js";
import { noteFinishedOutput } from "../expected-output.js";
import { requesterCancelled } from "../inference-cancel.js";
import { noteAgentSteal } from "../host-steal.js";
import { inferenceCancelledForCapacity, inferenceStreams } from "./inference.js";
import { bestFitConfig, complexityWeights, noteRoutedChunk, recentDecisions, restoreDecisions, ROUTING_LOG_SIZE, setCallDurationSource, setDecisionSink, storedDecision } from "../routing.js";
import {
  InferenceTracker,
  MAX_SERIES_KEYS,
  RingBuffer,
  SAMPLE_CAPACITY,
  SAMPLE_INTERVAL_MS,
  SERIES_RANGES,
  capKeys,
  downsample,
  seriesBucketMs,
  type CallOutcome,
  type NetworkSample,
  type SeriesRange,
  type SlotCount
} from "../../network-observer.js";

/** Latency and model counts are reported over this recent window. */
export const LATENCY_WINDOW_MS = 15 * 60_000;
/** Gaps (models asked for with no capacity) are reported over this window. */
export const GAP_WINDOW_MS = 60 * 60_000;
/** Account lookups (agent -> owner account) are cached this long. */

export const inferenceTracker = new InferenceTracker();
// Typical call duration here, for /inference/models `load` (the portal's latency-aware coordinator choice).
setCallDurationSource(() => {
  const p = inferenceTracker.duration.percentiles(Date.now() - LATENCY_WINDOW_MS);
  return p.count ? p.p50 : null;
});
export const networkSamples = new RingBuffer<NetworkSample>(SAMPLE_CAPACITY);
/** Persists networkSamples to the coordinator's Postgres (memory only without DATABASE_URL). */
export const networkHistory = new NetworkHistory({
  store: pgStore ? pgStore.withPool((pool) => new PostgresNetworkHistoryStore(pool)) : null,
  coordinatorId: identity.peerId,
  ring: networkSamples,
  retentionDays: CC.NETWORK_HISTORY_DAYS,
  log: { info: (o, m) => app.log.info(o, m), warn: (o, m) => app.log.warn(o, m) }
});

/** Persists the "Routing decisions" log the same way (table routing_decisions; memory only without DATABASE_URL). */
export const routingHistory = new RoutingHistory({
  store: pgStore ? pgStore.withPool((pool) => new PostgresRoutingDecisionStore(pool)) : null,
  coordinatorId: identity.peerId,
  retentionDays: CC.NETWORK_HISTORY_DAYS,
  restoreLimit: ROUTING_LOG_SIZE,
  restoreInto: restoreDecisions,
  serialize: storedDecision,
  log: { info: (o, m) => app.log.info(o, m), warn: (o, m) => app.log.warn(o, m) }
});

/** Owner account per agent; moved to agent-accounts.ts (routing needs it too), kept here for importers. */
export { accountsFor };

type Capability = NonNullable<ReturnType<typeof agentCapabilities.get>>;

function isConnected(agentId: string, cap: Capability, nowMs: number): boolean {
  // #524: a closed socket with nothing heard since is gone at once, not after the 2-minute window.
  return nowMs - cap.lastSeenMs < AGENT_CONNECTED_WINDOW_MS && !agentSocketLost(agentId, nowMs);
}

/**
 * This coordinator's hosting region (e.g. "ord", "cdg"): INFRA_HOST_REGION, COORDINATOR_REGION,
 * Fly's own FLY_REGION, then the geolocation of its address, as in GET /network/world (../coordinator-region.ts).
 */
export { coordinatorRegion };

/** Where an agent runs: the region it reported (AGENT_REGION / FLY_REGION), else its coordinator's. */
export function agentRegion(cap: Pick<Capability, "region">): string {
  return cap.region || coordinatorRegion() || "unknown";
}

/** Live, routable agents: connected and not blacklisted. */
function liveAgents(nowMs: number): Array<[string, Capability]> {
  return [...agentCapabilities.entries()].filter(([id, cap]) => isConnected(id, cap, nowMs) && !activeBlacklistRecord(id));
}

function callOutcome(taskId: string, subtaskId: string): CallOutcome {
  if (inferenceCancelledForCapacity(taskId)) return "no_capacity";
  const result = queue.getResult(subtaskId);
  if (!result) return undefined;
  if (result.error === "no_capacity") return "no_capacity";
  return result.ok ? "ok" : "failed";
}

/**
 * An agent's memory as the admin page and load-test reports show it: the latest report (fresh or
 * not), pressure, budget and loaded models, plus the peaks seen since this coordinator started.
 */
function memoryView(agentId: string, nowMs: number) {
  const r = agentMemoryRecord(agentId);
  if (!r) return null;
  const t = r.telemetry;
  return {
    pressure: t.pressure,
    totalBytes: t.totalBytes,
    availableBytes: t.availableBytes ?? null,
    budgetBytes: t.budgetBytes,
    usedBytes: t.usedBytes,
    loadedModels: t.loadedModels,
    servedModels: t.models.map((m) => m.name),
    paused: t.paused === true,
    reportedAtMs: r.atMs,
    fresh: nowMs - r.atMs <= MEMORY_FRESH_MS,
    peakPressure: r.peakPressure,
    peakUsedBytes: r.peakUsedBytes,
    overBudget: r.overBudget,
    incidents: r.incidents
  };
}

/** Gauges every sample and the snapshot share. */
function gauges(nowMs: number) {
  const claims = queue.activeClaims();
  let busyAgents = 0;
  let totalSlots = 0;
  let freeSlots = 0;
  for (const [id] of liveAgents(nowMs)) {
    if ((claims.get(id)?.all ?? 0) > 0) busyAgents++;
    totalSlots += agentLoadReport(id)?.slots ?? 1;
    freeSlots += agentUnavailable(id, nowMs) ? 0 : freeModelSlots(id, claims);
  }
  let claimed = 0;
  for (const c of claims.values()) claimed += c.all;
  let waitingInference = 0;
  for (const n of queue.waitingInferenceByModel().values()) waitingInference += n;
  return { claims, connectedAgents: liveAgents(nowMs).length, busyAgents, totalSlots, freeSlots, queued: queue.status().queued, claimed, waitingInference };
}

/** The gap gauges each sample records (#340): slots per model, saturated models, stale agents, agents per region. */
function gapGauges(nowMs: number, claims: ReturnType<typeof queue.activeClaims>) {
  const slots: Record<string, SlotCount> = {};
  const regions: Record<string, number> = {};
  let memoryLimitedAgents = 0;
  for (const [id, cap] of liveAgents(nowMs)) {
    const total = agentLoadReport(id)?.slots ?? 1;
    // An agent out of memory (or with its circuit open) is saturated: no free slot, counted apart.
    const unavailable = agentUnavailable(id, nowMs);
    if (unavailable) memoryLimitedAgents++;
    const free = unavailable ? 0 : freeModelSlots(id, claims);
    for (const m of new Set(routableModels(cap))) {
      if (!m) continue;
      const e = (slots[m] ??= { free: 0, total: 0 });
      e.free += free;
      e.total += total;
    }
    const r = agentRegion(cap);
    regions[r] = (regions[r] ?? 0) + 1;
  }
  let staleAgents = 0;
  for (const [id, cap] of agentCapabilities) if (!isConnected(id, cap, nowMs) && !activeBlacklistRecord(id)) staleAgents++;
  const saturatedModels = Object.values(slots).filter((v) => v.total > 0 && v.free === 0).length;
  return {
    saturatedModels,
    modelSlots: capKeys(slots, MAX_SERIES_KEYS, (v) => v.total, (a, b) => ({ free: a.free + b.free, total: a.total + b.total })),
    staleAgents,
    memoryLimitedAgents,
    agentsByRegion: capKeys(regions, MAX_SERIES_KEYS)
  };
}

/** Take one sample: settle calls that ended, read gauges and the interval's counts. */
export function takeNetworkSample(nowMs = Date.now()): NetworkSample {
  inferenceTracker.sweep(callOutcome, nowMs);
  const g = gauges(nowMs);
  const counts = inferenceTracker.takeInterval();
  const pickup = pickupStats();
  const ttft = inferenceTracker.ttft.percentiles(nowMs - 5 * 60_000);
  const sample: NetworkSample = {
    atMs: nowMs,
    connectedAgents: g.connectedAgents,
    busyAgents: g.busyAgents,
    totalSlots: g.totalSlots,
    freeSlots: g.freeSlots,
    queued: g.queued,
    claimed: g.claimed,
    waitingInference: g.waitingInference,
    ...counts,
    pickupP50: pickup.count ? pickup.p50 : null,
    pickupP90: pickup.count ? pickup.p90 : null,
    ttftP50: ttft.count ? ttft.p50 : null,
    ttftP90: ttft.count ? ttft.p90 : null,
    ...gapGauges(nowMs, g.claims)
  };
  networkSamples.push(sample);
  networkHistory.record(sample);
  return sample;
}

/** The whole snapshot. `range` picks the series window (default 1 h). */
export async function networkSnapshot(range: SeriesRange = "1h", nowMs = Date.now()) {
  const g = gauges(nowMs);
  const claims = g.claims;
  const accounts = await accountsFor([...agentCapabilities.keys()], nowMs);
  const agents = [...agentCapabilities.entries()].map(([agentId, cap]) => {
    const load = agentLoadReport(agentId);
    const blacklist = activeBlacklistRecord(agentId);
    const hw = effectiveHardware(agentId, cap);
    const verification = hardwareVerifier.get(agentId);
    const held = claims.get(agentId);
    const connected = isConnected(agentId, cap, nowMs);
    const unavailable = agentUnavailable(agentId, nowMs);
    return {
      agentId,
      accountId: accounts.get(agentId) ?? null,
      ownerEmail: cap.ownerEmail ?? null,
      os: cap.os,
      clientType: cap.clientType,
      version: cap.version,
      mode: cap.mode,
      provider: cap.localModelProvider,
      // Engine running the model (register's inferenceEngine; unset = Ollama).
      engine: cap.inferenceEngine ?? "ollama",
      // Portal host approval: false = own work only (dispatch claimRule); null = no restriction known.
      hostApproved: cap.hostApproved ?? null,
      countryCode: cap.countryCode ?? null,
      // Hosting region the agent reported (null: unknown; the page then uses its coordinator's).
      region: cap.region ?? null,
      vpnDetected: cap.vpnDetected ?? null,
      computeClass: hw?.computeClass ?? cap.computeClass,
      tier: hw?.tier ?? null,
      claimedTier: cap.hardwareClass?.tier ?? null,
      verification: verification ? verification.status : null,
      modelsInstalled: routableModels(cap),
      modelsReported: cap.modelsReported === true,
      activeModel: cap.activeModel ?? null,
      slots: load?.slots ?? 1,
      slotsReported: load !== undefined,
      freeSlots: connected && !blacklist && !unavailable ? freeModelSlots(agentId, claims) : 0,
      contextWindow: agentContextWindow(agentId) ?? null,
      claims: held?.all ?? 0,
      inferenceClaims: held?.inference ?? 0,
      lastSeenMs: cap.lastSeenMs,
      lastPullMs: agentLastPullMs(agentId) ?? null,
      connected,
      socketConnected: agentSocketConnected(agentId),
      wake: load?.wake ?? false,
      reserved: reservations.isHeld(agentId, nowMs),
      blacklisted: Boolean(blacklist),
      blacklistReason: blacklist?.reason ?? null,
      // Host memory and the circuit breaker (coordinator/memory-admission.ts).
      memory: memoryView(agentId, nowMs),
      memoryLimited: memoryLimited(agentId, nowMs),
      circuit: circuitState(agentId, nowMs),
      status: blacklist ? "blacklisted" : !connected ? "stale" : (held?.all ?? 0) > 0 ? "busy" : "idle"
    };
  });

  // Models: holders among live agents, free slots, calls waiting and recent calls.
  const waitingByModel = queue.waitingInferenceByModel();
  const recent = inferenceTracker.models.counts(nowMs - LATENCY_WINDOW_MS);
  const gapCounts = inferenceTracker.models.counts(nowMs - GAP_WINDOW_MS);
  const dayCounts = inferenceTracker.models.counts(nowMs - SERIES_RANGES["24h"]);
  const byModel = new Map<string, { agents: number; idleAgents: number; slots: number; freeSlots: number }>();
  for (const a of agents) {
    if (a.status === "stale" || a.status === "blacklisted") continue;
    for (const m of new Set(a.modelsInstalled)) {
      const e = byModel.get(m) ?? { agents: 0, idleAgents: 0, slots: 0, freeSlots: 0 };
      e.agents++;
      if (a.claims === 0) e.idleAgents++;
      e.slots += a.slots;
      e.freeSlots += a.freeSlots;
      byModel.set(m, e);
    }
  }
  const modelNames = new Set([...byModel.keys(), ...waitingByModel.keys(), ...dayCounts.keys()]);
  modelNames.delete("");
  const models = [...modelNames]
    .map((model) => {
      const e = byModel.get(model) ?? { agents: 0, idleAgents: 0, slots: 0, freeSlots: 0 };
      const c = recent.get(model);
      const d = dayCounts.get(model);
      return {
        model,
        ...e,
        waiting: waitingByModel.get(model) ?? 0,
        callsWindow: c?.submitted ?? 0,
        completedWindow: c?.completed ?? 0,
        failedWindow: c?.failed ?? 0,
        calls24h: d?.submitted ?? 0,
        noAgentHasModel24h: d?.noAgentHasModel ?? 0,
        noCapacity24h: d?.noCapacity ?? 0
      };
    })
    .sort((a, b) => b.agents - a.agents || b.calls24h - a.calls24h || a.model.localeCompare(b.model));

  const missingModels = [...gapCounts.entries()]
    .filter(([, c]) => c.noAgentHasModel + c.noCapacity > 0)
    .map(([model, c]) => ({ model, noAgentHasModel: c.noAgentHasModel, noCapacity: c.noCapacity, holders: byModel.get(model)?.agents ?? 0 }))
    .sort((a, b) => b.noAgentHasModel + b.noCapacity - (a.noAgentHasModel + a.noCapacity));
  const saturatedModels = models.filter((m) => m.agents > 0 && m.freeSlots === 0).map((m) => ({ model: m.model, agents: m.agents, slots: m.slots, waiting: m.waiting }));
  const memoryLimitedAgents = agents
    .filter((a) => a.status !== "stale" && !a.blacklisted && (a.memoryLimited || a.circuit.open))
    .map((a) => ({ agentId: a.agentId, accountId: a.accountId, pressure: a.memory?.pressure ?? null, circuitOpen: a.circuit.open, loadedModels: a.memory?.loadedModels.map((m) => m.name) ?? [] }));
  const staleAgents = agents
    .filter((a) => a.status === "stale")
    .map((a) => ({ agentId: a.agentId, accountId: a.accountId, lastSeenMs: a.lastSeenMs }))
    .sort((a, b) => b.lastSeenMs - a.lastSeenMs);

  const pickup = pickupStats();
  const series = downsample(networkSamples.toArray(), range, nowMs);
  const lastFive = networkSamples.toArray().filter((s) => s.atMs > nowMs - 5 * 60_000);
  const perMin = (k: "started" | "completed") => (lastFive.length ? Math.round((lastFive.reduce((a, s) => a + s[k], 0) / Math.max(1, (lastFive.length * SAMPLE_INTERVAL_MS) / 60_000)) * 10) / 10 : 0);

  return {
    coordinator: {
      peerId: identity.peerId,
      url: CC.COORDINATOR_PUBLIC_URL,
      region: coordinatorRegion(),
      uptimeSeconds: Math.floor(process.uptime()),
      generatedAtMs: nowMs,
      sampleIntervalMs: SAMPLE_INTERVAL_MS,
      samplesKept: networkSamples.size
    },
    totals: {
      agentsKnown: agents.length,
      agentsConnected: g.connectedAgents,
      agentsBusy: g.busyAgents,
      agentsStale: staleAgents.length,
      agentsBlacklisted: agents.filter((a) => a.blacklisted).length,
      agentsMemoryLimited: memoryLimitedAgents.length,
      totalSlots: g.totalSlots,
      freeSlots: g.freeSlots,
      startedPerMin: perMin("started"),
      completedPerMin: perMin("completed")
    },
    agents,
    queue: {
      queued: g.queued,
      claimed: g.claimed,
      unclaimed: Math.max(0, g.queued - g.claimed),
      waitingInference: g.waitingInference,
      waitingByModel: [...waitingByModel.entries()].map(([model, waiting]) => ({ model, waiting })).sort((a, b) => b.waiting - a.waiting)
    },
    dispatch: { pickup: { count: pickup.count, p50: pickup.p50, p90: pickup.p90 }, nudges: pickup.nudges },
    latency: {
      windowMs: LATENCY_WINDOW_MS,
      pickup: { count: pickup.count, p50: pickup.p50, p90: pickup.p90 },
      ttft: inferenceTracker.ttft.percentiles(nowMs - LATENCY_WINDOW_MS),
      duration: inferenceTracker.duration.percentiles(nowMs - LATENCY_WINDOW_MS)
    },
    models,
    gaps: { windowMs: GAP_WINDOW_MS, missingModels, saturatedModels, staleAgents, memoryLimitedAgents },
    // Best-fit routing (model "auto"): recent decisions, estimate against what happened.
    routing: { decisions: recentDecisions(50), config: bestFitConfig, complexityWeights },
    series: { range, bucketMs: seriesBucketMs(range), points: series }
  };
}

export type NetworkSnapshot = Awaited<ReturnType<typeof networkSnapshot>>;

/** Read what /inference/submit and /inference/chunks answered; never changes the answer. */
export function observeInference(url: string | undefined, status: number, body: unknown, payload: unknown, nowMs = Date.now()): void {
  if (url !== "/inference/submit" && url !== "/inference/chunks") return;
  const b = (body ?? {}) as { model?: unknown; subtaskId?: unknown; done?: unknown; error?: unknown; promptTokens?: unknown; outputTokens?: unknown; cpuStealShare?: unknown; cpuThrottled?: unknown };
  const text = typeof payload === "string" ? payload : Buffer.isBuffer(payload) ? payload.toString("utf8") : "";
  if (url === "/inference/submit") {
    const model = typeof b.model === "string" ? b.model : "";
    if (status === 409 && text.includes('"no_agent_has_model"')) {
      inferenceTracker.refusedNoModel(model, nowMs);
      return;
    }
    if (status !== 200 || !text) return;
    const r = JSON.parse(text) as { taskId?: unknown; subtaskId?: unknown; model?: unknown };
    // model "auto" was resolved: count the model that runs.
    if (typeof r.taskId === "string" && typeof r.subtaskId === "string") inferenceTracker.submitted(r.taskId, r.subtaskId, typeof r.model === "string" ? r.model : model, nowMs);
    return;
  }
  if (status !== 200 || !text.includes('"ok"') || typeof b.subtaskId !== "string") return;
  const error = typeof b.error === "string" && b.error ? b.error : undefined;
  inferenceTracker.chunk(b.subtaskId, b.done === true, error, nowMs);
  const claim = queue.getClaim(b.subtaskId);
  // Run 7: the agent's CPU steal with the piece (host-steal.ts), before the speed sample below is judged by it.
  if (claim) noteAgentSteal(claim.claimedBy, b, nowMs);
  noteRoutedChunk(b.subtaskId, claim?.claimedBy, b.done === true, error, nowMs);
  // C9: how long the model holds a slot here (claim to last piece), for the start estimate at submit.
  // With the tokens it read and wrote (the model's counts, else estimated from the bytes: a timed-out
  // call has none), the sample also gives the class's speed, for the completion estimate.
  if (b.done === true && claim) {
    // Run 8: only a call that completed normally is a sample. A reply that ended with an error (cut at
    // its deadline, the engine failed) or that its requester cancelled stopped part way, so its time
    // over its tokens is not the host's speed (run 8's cancel test left lhr "measured" 2.3x slower
    // than it is). Its end still counts: a call beside it shared the host.
    if (error || requesterCancelled(b.subtaskId)) {
      noteCallEnded(claim.claimedBy, nowMs);
      return;
    }
    const read = sampleTokens(b, claim.subtask.input, inferenceStreams.replyBytes(b.subtaskId) ?? 0);
    // A prompt whose prefix this host had cached (its conversation's last call ran here) read only the
    // rest: the samples count that, or one cache hit (~31k tokens in 66 ms) reads as a ~10k tok/s prefill
    // and the next cold read of the same size is let in on it, or a cold rate refuses every cached turn.
    const cached = read ? Math.min(promptCacheAffinity.prefixFor(b.subtaskId, claim.claimedBy), read.promptTokens) : 0;
    const tokens = read && cached > 0 ? { ...read, promptTokens: read.promptTokens - cached } : read;
    // Run 7: the class's decode and prefill rates (first piece to last, claim to first piece).
    const running = claim.claimedBy ? queue.activeClaims().get(claim.claimedBy)?.inference ?? 1 : 1;
    noteServiceTime(claim.subtask.requestedModel, claim.claimedBy, claim.claimedAt, nowMs, tokens, running);
    noteDecodeRate(claim.subtask.requestedModel, claim.claimedBy, claim.claimedAt, inferenceStreams.firstPieceAt(b.subtaskId), nowMs, tokens, running);
    // Run 9: an Auto call's output length, for the reply later calls of its job type are judged on.
    noteFinishedOutput(b.subtaskId, tokens?.outputTokens, claim.claimedBy ? effectiveHardware(claim.claimedBy)?.computeClass ?? agentCapabilities.get(claim.claimedBy)?.computeClass : undefined, nowMs);
  }
}

/** A finished call's token counts for its speed sample: the reported ones, else ~4 bytes a token; none without output. */
export function sampleTokens(b: { promptTokens?: unknown; outputTokens?: unknown }, input: string, replyBytes: number): { promptTokens: number; outputTokens: number } | undefined {
  const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
  const outputTokens = count(b.outputTokens) ?? (replyBytes > 0 ? Math.ceil(replyBytes / 4) : undefined);
  if (outputTokens === undefined) return undefined;
  return { promptTokens: count(b.promptTokens) ?? Math.ceil(Buffer.byteLength(input, "utf8") / 4), outputTokens };
}

const querySchema = z.object({ range: z.enum(Object.keys(SERIES_RANGES) as [SeriesRange, ...SeriesRange[]]).default("1h") });

export function registerAdminNetworkRoutes(app: CoordinatorApp): void {
  app.addHook("onSend", async (req, reply, payload) => {
    try {
      observeInference(req.routeOptions?.url, reply.statusCode, req.body, payload);
    } catch {
      // Observation must never affect the answer.
    }
    return payload;
  });

  const timer = setInterval(() => {
    try {
      takeNetworkSample();
    } catch (err) {
      app.log.warn({ err }, "network_sample_failed");
    }
  }, SAMPLE_INTERVAL_MS);
  timer.unref?.();
  networkHistory.start();
  setDecisionSink((d) => routingHistory.record(d));
  routingHistory.start();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    await networkHistory.stop();
    setDecisionSink(undefined);
    await routingHistory.stop();
  });

  // Its own plugin with the admin gate, like routes/admin.ts (coordinator.ts lets /admin/* past the mesh check).
  app.register(async (admin) => {
    admin.addHook("onRequest", async (req, reply) => {
      if (!authorizeAdmin(req, reply)) return reply;
    });
    admin.get("/admin/network", async (req, reply) => {
      if (!authorizeAdmin(req, reply)) return reply;
      const parsed = querySchema.safeParse(req.query ?? {});
      if (!parsed.success) return reply.code(400).send({ error: "invalid_range", allowed: Object.keys(SERIES_RANGES) });
      reply.header("cache-control", "no-store");
      return networkSnapshot(parsed.data.range);
    });
    // Prompt cache affinity (prompt-cache-affinity.ts): hit rate and prefill time, hits against misses.
    admin.get("/admin/prompt-cache", async (req, reply) => {
      if (!authorizeAdmin(req, reply)) return reply;
      reply.header("cache-control", "no-store");
      return promptCacheAffinity.stats();
    });
  });
}
