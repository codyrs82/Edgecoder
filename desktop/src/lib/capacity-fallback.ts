// The chosen network model had no capacity (every machine that serves it busy, or none online): the
// failure card offers "Try with <fallback>", which runs that turn again on the default cloud model
// (the network's rank-1 cloud model). The chat's or session's own model stays as it is. Never for
// Auto, a frontier model on your key, your own machines, this computer, or the fallback itself.
// Server side: src/common/capacity-fallback.ts.

import { writable } from "svelte/store";
import { computeOverview } from "./api";
import { parseChoice } from "./compute-choice";

/** A failure the fallback can help with: no_capacity, every machine busy, or no machine has the model. */
export function isNoCapacity(error: string | undefined): boolean {
  const e = (error ?? "").replace(/^Error contacting model:\s*/i, "").trim();
  if (!e || /not enough csats|insufficient|price ceiling|budget/i.test(e)) return false;
  return /\bno_capacity\b|^Every machine that runs .+ is busy|^No machine on the network has .+ right now|\bno_agent_has_model\b/i.test(e);
}

/** The host's engine broke on the model's own output twice (one retry already ran): the fallback may help too. */
export function isHostGlitch(error: string | undefined): boolean {
  return /XML syntax error|unexpected EOF|failed to parse.*tool|error parsing tool call|invalid tool call|tool call.*(?:malformed|unterminated)|unexpected end of JSON input/i.test(error ?? "");
}

/** The default cloud model in the network's list: the lowest cloud rank. */
export function fallbackModelOf(models: Array<{ model: string; cloudRank?: number }> | undefined): string | undefined {
  const cloud = (models ?? []).filter((m) => typeof m.cloudRank === "number").sort((a, b) => a.cloudRank! - b.cloudRank!);
  return cloud[0]?.model;
}

/** The fallback model, once the network's list is loaded (loadFallbackModel). */
export const fallbackModel = writable<string | undefined>(undefined);

let loading: Promise<void> | null = null;
/** Read the network's models once (again after a failure). */
export function loadFallbackModel(): Promise<void> {
  if (!loading) {
    loading = (async () => {
      try {
        const m = fallbackModelOf((await computeOverview())?.models);
        if (m) fallbackModel.set(m);
        else loading = null;
      } catch {
        loading = null;
      }
    })();
  }
  return loading;
}

/** The compute choice for "Try with <fallback>" on a turn that ran on `choice`, or undefined. */
export function fallbackChoice(choice: string | undefined, fallback: string | undefined): string | undefined {
  if (!choice || !fallback) return undefined;
  const c = parseChoice(choice);
  if (c.where !== "network" || !c.model) return undefined;
  const norm = (s: string) => s.trim().toLowerCase().replace(/:latest$/, "");
  return norm(c.model) === norm(fallback) ? undefined : `network/${fallback}`;
}
