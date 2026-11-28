// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * #54: which models an agent may be routed work for.
 *
 * An agent that reports its Ollama models (`installedModels`, read from /api/tags, in a signed
 * /register or /heartbeat) has a *reported* catalog. Only a reported catalog makes an agent
 * eligible for work that names a model: the coordinator's assumed default (older agents that
 * don't report) and models announced over unsigned mesh gossip never do. Older agents keep
 * working for tasks that don't name a model.
 */

import { isFrontierModelId } from "../inference-api/frontier-models.js";

export interface ModelCapability {
  activeModel?: string;
  localModelCatalog?: string[];
  /** True once the agent reported its installed models in a signed request. */
  modelsReported?: boolean;
  /** Installed models the agent keeps off the network: its owner's own calls only. */
  ownerModels?: string[];
}

/** Placeholder catalog entry for agents without a local Ollama; never a routable model. */
export const DEFAULT_CATALOG_ENTRY = "edgecoder-default";

/** Normalized model list from an agent report: trimmed, de-duplicated, placeholder dropped. */
export function normalizeReportedModels(models: readonly string[] | undefined): string[] {
  const out = new Set<string>();
  for (const m of models ?? []) {
    const t = typeof m === "string" ? m.trim() : "";
    // Frontier models run only on their owner's own key, in their own IDE provider: never network work.
    if (t && t !== DEFAULT_CATALOG_ENTRY && !isFrontierModelId(t)) out.add(t);
  }
  return [...out];
}

/** Models this agent may serve a model-named job for (inference: any installed model). */
export function routableModels(cap: ModelCapability | undefined): string[] {
  if (!cap?.modelsReported) return [];
  return (cap.localModelCatalog ?? []).filter((m) => m && m !== DEFAULT_CATALOG_ENTRY && !isFrontierModelId(m));
}

/**
 * /portal/models `swarm`: how many recently seen agents serve each model. Counts every model an agent
 * reports it can serve (a cloud host with glm-5.3 and deepseek-v4.1-flash counts for both), falling
 * back to its active model for an agent that reports no list. Agents not heard from in `staleMs` are skipped.
 */
export function swarmModelCounts(
  caps: Iterable<ModelCapability & { activeModel?: string; lastSeenMs?: number }>,
  nowMs: number,
  staleMs = 3 * 60_000
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const cap of caps) {
    if (cap.lastSeenMs !== undefined && nowMs - cap.lastSeenMs > staleMs) continue;
    const served = new Set(routableModels(cap));
    if (served.size === 0 && cap.activeModel) served.add(cap.activeModel);
    for (const model of served) counts[model] = (counts[model] ?? 0) + 1;
  }
  return counts;
}

/** The agent has `model` installed (reported). Inference runs any installed model by name. */
export function agentHasModel(cap: ModelCapability | undefined, model: string | undefined): boolean {
  if (!model) return false;
  return routableModels(cap).includes(model);
}

/**
 * Installed models only the agent's owner may run there ("My machines"): the agent keeps them off
 * the network (too big for its memory budget). Never routable for another account's work.
 */
export function ownerOnlyModels(cap: ModelCapability | undefined): string[] {
  const network = new Set(routableModels(cap));
  return (cap?.ownerModels ?? []).filter((m) => m && m !== DEFAULT_CATALOG_ENTRY && !isFrontierModelId(m) && !network.has(m));
}

/** The owner's own call ("My machines") may run `model` there: served on the network, or owner-only. */
export function agentHasModelForOwner(cap: ModelCapability | undefined, model: string | undefined): boolean {
  if (!model) return false;
  return agentHasModel(cap, model) || ownerOnlyModels(cap).includes(model);
}

/**
 * The agent runs `model` for a code subtask: code work runs on the agent's active model, so it must
 * be that model, and installed.
 */
export function agentRunsModel(cap: ModelCapability | undefined, model: string | undefined): boolean {
  return Boolean(model) && cap?.activeModel === model && agentHasModel(cap, model);
}

/**
 * Claim gate: a subtask that names a model goes only to an agent that has (inference) or runs (code) it.
 * `owner`: the call is the agent owner's own (onlyAccountId matching it), which may also run an
 * owner-only model; the caller checks the account.
 */
export function subtaskModelEligible(cap: ModelCapability | undefined, subtask: { kind?: string; requestedModel?: string }, opts: { owner?: boolean } = {}): boolean {
  if (!subtask.requestedModel) return true;
  if (subtask.kind !== "inference") return agentRunsModel(cap, subtask.requestedModel);
  return opts.owner ? agentHasModelForOwner(cap, subtask.requestedModel) : agentHasModel(cap, subtask.requestedModel);
}

/**
 * Result check: an agent that says which model produced the result (newer agents, inside the signed
 * request) must name the requested one. Absent = older agent; the claim gate already applied.
 */
export function resultModelMismatch(requestedModel: string | undefined, reportedModel: string | undefined): boolean {
  return Boolean(requestedModel) && reportedModel !== undefined && reportedModel !== requestedModel;
}
