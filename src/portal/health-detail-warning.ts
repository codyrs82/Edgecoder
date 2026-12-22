// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * EC-01: a coordinator gives /health/runtime's detail (the `coordinator` counts and the `ollama`
 * model-server state) only to a caller it trusts; anyone else gets `{ ok: true }`. The portal's
 * calls are signed (coordinator-request.ts), so a 200 without the detail means the coordinator did
 * not take the call as the portal's: its portal verify keys are not loaded, the signature failed,
 * or the coordinator is older than the portal expects. Chat routing then reads the coordinator's
 * own model count as unknown and the dashboard's network status counts it as 0 agents, 0 queued.
 *
 * Both keep working in that state, so the one sign of it is this warning: one line per coordinator
 * and caller at most every WARN_INTERVAL_MS, never the response body or any header.
 */

import type { Logger } from "pino";
import { coordinatorHost } from "../common/coordinator-choice.js";
import { moduleLogger } from "../common/logger.js";

export const HEALTH_DETAIL_WARN_INTERVAL_MS = 10 * 60_000;

/** Which portal path saw the bare answer. */
export type HealthDetailCaller = "chat_capacity" | "network_status";

type WarnLog = Pick<Logger, "warn">;

export function createHealthDetailWarner(opts: { log?: WarnLog; now?: () => number; intervalMs?: number } = {}) {
  const now = opts.now ?? Date.now;
  const intervalMs = opts.intervalMs ?? HEALTH_DETAIL_WARN_INTERVAL_MS;
  let log = opts.log;
  const last = new Map<string, number>();
  return (url: string, caller: HealthDetailCaller, missing: "ollama" | "coordinator"): boolean => {
    const coordinator = coordinatorHost(url);
    const key = `${caller} ${coordinator}`;
    const t = now();
    const prev = last.get(key);
    if (prev !== undefined && t - prev < intervalMs) return false;
    last.set(key, t);
    if (last.size > 256) last.delete(last.keys().next().value as string);
    log ??= moduleLogger("portal-health");
    log.warn({ event: "health_runtime_detail_missing", coordinator, caller, missing }, "health_runtime_detail_missing: coordinator answered /health/runtime without its detail; the portal signature was not taken as the portal's");
    return true;
  };
}

/** The process-wide warner the portal's probes use. */
export const warnHealthDetailMissing = createHealthDetailWarner();

/**
 * GET /dashboard/network-status from every coordinator's /health/runtime answer: online when any
 * answered, agents and queued added up. One that answered without its `coordinator` counts still
 * counts as online and adds 0, and is logged (above) so a signing failure does not hide as "0 agents".
 */
export function networkStatusFromHealth(
  answers: ReadonlyArray<{ url: string; ok: true; value: unknown } | { url: string; ok: false; error: string }>,
  warn: (url: string, caller: HealthDetailCaller, missing: "coordinator") => unknown = warnHealthDetailMissing
): { coordinatorOnline: boolean; agents: number; queued: number } {
  const up = answers.flatMap((a): Array<{ agents?: unknown; queued?: unknown }> => {
    if (!a.ok) return [];
    const c = (a.value as { coordinator?: unknown } | null)?.coordinator;
    if (!c || typeof c !== "object") {
      warn(a.url, "network_status", "coordinator");
      return [{}];
    }
    return [c];
  });
  return {
    coordinatorOnline: up.length > 0,
    agents: up.reduce((n, c) => n + (Number(c.agents) || 0), 0),
    queued: up.reduce((n, c) => n + (Number(c.queued) || 0), 0),
  };
}
