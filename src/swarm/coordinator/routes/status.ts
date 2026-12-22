// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Status routes: queue status, subtask results, runtime health, features, models and capacity.
 */
import { request } from "undici";
import { msatToCSats } from "../../../economy/job-pricing.js";
import { evaluateAgentPowerPolicy } from "../../power-policy.js";
import { agentPowerDecision, powerLimitReport } from "../power-limits.js";
import type { CoordinatorApp } from "../app.js";
import {
  queue,
  requestOrigin,
  taskBilling,
  settledBilling,
  OLLAMA_HOST,
  PROVIDER,
  networkMode,
  IOS_BATTERY_PULL_MIN_INTERVAL_MS,
  IOS_BATTERY_TASK_STOP_LEVEL_PCT
} from "../context.js";
import { mutable } from "../mutable-state.js";
import { coordinatorDrain } from "../drain.js";
import {
  agentCapabilities,
  lastTaskAssignedByAgent,
  agentOrchestration,
  activeBlacklistRecord,
  activeTunnels,
  directWorkById,
  blacklistByAgent,
  listsAsHost
} from "../agent-state.js";
import { agentSocketLost } from "../agent-liveness.js";
import { circuitOpen } from "../memory-admission.js";
import { powerRefuses } from "../power-limits.js";
import { diagnosticsByAgentId } from "../services.js";
import { agentAccount, agentSignatureAtGate, hasMeshToken, hasPortalServiceToken, isPortalCaller } from "../auth.js";
import { isFrontierModelId } from "../../../inference-api/frontier-models.js";

/**
 * /health/runtime is what the portal, the peer coordinators (production alerting) and Fly probe: a
 * slow or unreachable local Ollama must not hold the answer past their timeouts.
 */
/**
 * Who sees /health/runtime in full (EC-01): this machine, a peer coordinator (mesh token) or the
 * portal (a verified signature, or its service token while PORTAL_SERVICE_TOKEN_INBOUND accepts it).
 * isPortalCaller, not hasPortalServiceToken: a development coordinator without a portal token
 * configured must not take every anonymous caller as the portal.
 */
export function healthDetailAllowed(req: unknown, headers: Record<string, unknown>): boolean {
  return requestOrigin(req).loopback || hasMeshToken(headers) || isPortalCaller(headers);
}

const ollamaProbeLimits = () => ({ headersTimeout: 2_000, bodyTimeout: 2_000, signal: AbortSignal.timeout(2_500) });

export function registerStatusRoutes(app: CoordinatorApp): void {
  app.get("/status", async () => queue.status());

  /**
   * Requester-side result lookup for a submitted subtask (used by the IDE /run/swarm
   * route, which polls after POST /submit). Scoped to the submitter below.
   * 404 while the subtask is still queued/running or when the ids don't match.
   */
  app.get("/tasks/:taskId/subtasks/:subtaskId/result", async (req, reply) => {
    const { taskId, subtaskId } = req.params as { taskId: string; subtaskId: string };
    // D8: the submitter is also known once the task settled (settledBilling), not only while open.
    const billing = taskBilling.get(taskId) ?? settledBilling.get(taskId);
    const result = queue.getResult(subtaskId);
    // A coordinator (mesh token) or the portal reads any result; an agent (its signature, which is
    // how it passed the global hook) only results of tasks its own account submitted, or the result
    // it produced itself. A task whose submitter is no longer known is readable by that agent only.
    const headers = ((req as any).headers ?? {}) as Record<string, unknown>;
    if (!hasMeshToken(headers) && !hasPortalServiceToken(headers)) {
      const signer = agentSignatureAtGate(headers, "GET", String(req.url ?? "").split("?")[0]);
      if (!signer) return reply.code(401).send({ error: "mesh_unauthorized" });
      const owner = billing?.accountId;
      const producedIt = result !== undefined && result.agentId === signer;
      const submitted = owner !== undefined && (owner === "anonymous" || owner === signer || owner === (await agentAccount(signer)));
      if (!producedIt && !submitted) {
        return reply.code(404).send({ error: "result_not_ready", taskId, subtaskId });
      }
    }
    if (!result || result.taskId !== taskId) {
      return reply.code(404).send({ error: "result_not_ready", taskId, subtaskId });
    }
    return reply.send({
      taskId: result.taskId,
      subtaskId: result.subtaskId,
      ok: result.ok,
      output: result.output,
      error: result.error,
      durationMs: result.durationMs,
      // What /submit charged the submitter (0 once refunded or for anonymous tasks).
      // cSats: the settled cost once the task finished, else what is set aside for it.
      creditsSpent: billing ? msatToCSats(billing.refunded ? billing.costMsat : billing.reservedMsat) : 0
    });
  });

  app.get("/health/runtime", async (req, reply) => {
    // Stopping for a deploy or restart (../drain.ts): not ready, so the portal and probes pick another.
    if (coordinatorDrain.draining) return reply.code(503).send({ ok: false, draining: true });
    // EC-01: an anonymous caller (Fly's health check, the deploy smoke, uptime probes, the portal's
    // reachability pickers, anyone on the internet) learns only that this coordinator is up: no
    // queue or agent counts, no model server state. The runtime detail goes to this machine
    // (loopback), a peer (mesh token) or the portal (its signature, or its token while accepted).
    // Anonymous calls also never trigger the model-server probes below.
    const headers = ((req as any).headers ?? {}) as Record<string, unknown>;
    if (!healthDetailAllowed(req, headers)) return { ok: true };
    const status = queue.status();
    const ollamaHost = OLLAMA_HOST ?? "http://127.0.0.1:11434";
    let ollamaReachable = false;
    let ollamaVersion: string | null = null;
    let ollamaModelCount = 0;
    let ollamaError: string | null = null;

    try {
      const versionRes = await request(`${ollamaHost}/api/version`, { method: "GET", ...ollamaProbeLimits() });
      if (versionRes.statusCode >= 200 && versionRes.statusCode < 300) {
        const payload = (await versionRes.body.json()) as { version?: string };
        ollamaReachable = true;
        ollamaVersion = payload.version ?? null;
      }
    } catch (error) {
      ollamaError = String(error);
    }

    try {
      const tagsRes = await request(`${ollamaHost}/api/tags`, { method: "GET", ...ollamaProbeLimits() });
      if (tagsRes.statusCode >= 200 && tagsRes.statusCode < 300) {
        const payload = (await tagsRes.body.json()) as { models?: Array<{ name?: string }> };
        ollamaReachable = true;
        ollamaModelCount = payload.models?.length ?? 0;
      }
    } catch (error) {
      if (!ollamaError) ollamaError = String(error);
    }

    return {
      ok: true,
      coordinator: {
        provider: mutable.coordinatorProvider,
        queued: status.queued,
        agents: status.agents,
        results: status.results
      },
      ollama: {
        expectedProvider: PROVIDER,
        reachable: ollamaReachable,
        modelCount: ollamaModelCount,
        host: ollamaHost,
        version: ollamaVersion,
        error: ollamaError
      }
    };
  });
  app.get("/features", async () => ({
    public_mesh: networkMode === "public_mesh",
    enterprise_overlay: networkMode === "enterprise_overlay"
  }));
  app.get("/models/available", async (_req, reply) => {
    const modelMap: Record<string, { model: string; paramSize: number; agentCount: number; avgLoad: number }> = {};

    const now = Date.now();
    for (const [agentId, cap] of agentCapabilities) {
      const model = cap.activeModel;
      // Frontier ids (someone's own key) are never advertised as network models.
      if (!model || isFrontierModelId(model)) continue;
      // Only hosts that are fresh and can claim a call now (as /inference/models).
      if (!listsAsHost({ lastSeenMs: cap.lastSeenMs, blacklisted: !!activeBlacklistRecord(agentId), socketLost: agentSocketLost(agentId, now), circuitOpen: circuitOpen(agentId, now), powerRefuses: powerRefuses(agentId, undefined, now) }, now)) continue;
      if (!modelMap[model]) {
        modelMap[model] = { model, paramSize: cap.activeModelParamSize ?? 0, agentCount: 0, avgLoad: 0 };
      }
      modelMap[model].agentCount += 1;
      // agentCapabilities does not track per-agent load; default to 0
      modelMap[model].avgLoad += 0;
    }

    const models = Object.values(modelMap).map(m => ({
      ...m,
      avgLoad: m.agentCount > 0 ? m.avgLoad / m.agentCount : 0,
    }));

    return reply.send(models);
  });
  app.get("/capacity", async () => {
    const agents = [...agentCapabilities.entries()].map(([agentId, info]) => {
      const powerDecision = evaluateAgentPowerPolicy({
        os: info.os,
        telemetry: info.powerTelemetry,
        nowMs: Date.now(),
        lastTaskAssignedAtMs: lastTaskAssignedByAgent.get(agentId),
        batteryPullMinIntervalMs: IOS_BATTERY_PULL_MIN_INTERVAL_MS,
        batteryTaskStopLevelPct: IOS_BATTERY_TASK_STOP_LEVEL_PCT
      });
      const orch = agentOrchestration.get(agentId);
      const recentDiagnostics = diagnosticsByAgentId.get(agentId) ?? [];
      const lastDiagnostic = recentDiagnostics.at(-1);
      // Owner email and network location are personal data: never in this mesh-token read.
      const { ownerEmail: _email, sourceIp: _ip, countryCode: _cc, vpnDetected: _vpn, ...publicInfo } = info;
      return {
        agentId,
        ...publicInfo,
        connectedPeers: [...info.connectedPeers],
        blacklisted: Boolean(activeBlacklistRecord(agentId)),
        powerPolicy: powerDecision,
        // Network run 22: which jobs it takes now (acceptsModelCalls false while small tasks only).
        power: powerLimitReport(agentPowerDecision(agentId)),
        lastSeenMs: info.lastSeenMs,
        orchestrationStatus: orch?.pending && orch?.status ? orch.status : undefined,
        diagnostics: lastDiagnostic
          ? {
              lastEventAtMs: lastDiagnostic.eventAtMs,
              lastEventMessage: lastDiagnostic.message,
              recentCount: recentDiagnostics.length
            }
          : undefined
      };
    });
    const totalCapacity = agents.reduce((sum, a) => sum + a.maxConcurrentTasks, 0);
    return {
      totals: {
        agentsConnected: agents.length,
        totalCapacity,
        swarmEnabledCount: agents.filter((a) => a.swarmEnabled).length,
        localOllamaCount: agents.filter((a) => a.localModelProvider === "ollama-local").length,
        ideEnabledCount: agents.filter((a) => a.ideEnabled).length,
        activeTunnels: activeTunnels.size,
        peerDirectAccepted: [...directWorkById.values()].filter((w) => w.status === "accepted").length,
        peerDirectCompleted: [...directWorkById.values()].filter((w) => w.status === "completed").length,
        blacklistedAgents: [...blacklistByAgent.keys()].filter((agentId) => Boolean(activeBlacklistRecord(agentId)))
          .length
      },
      agents
    };
  });
}
