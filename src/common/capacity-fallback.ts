// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * When the chosen network model can't take a call (every machine that serves it is busy, or none is
 * online), the call can run on the default cloud model instead (docs/using-compute.md#when-a-network-model-has-no-capacity):
 * - interactive turns (chat, Code) offer "Try with <fallback>" on the failure, one tap, for that turn;
 * - unattended runs (bits, helpers) switch to it by themselves, once per call, inside their budget.
 *
 * Never for Auto (it already picks), a frontier model on the user's own key, the user's own machines
 * or this computer (their own semantics), or a call that was already on the fallback model.
 *
 * A host-reported generation glitch (the host's engine failing to parse the model's own tool-call
 * output: "XML syntax error … unexpected EOF") is retried once as a fresh call first; only a second
 * failure gets the fallback.
 */

import { cloudCatalog } from "../cloud-host/catalog.js";

/** The default cloud model (catalog rank 1), read from the catalog in use; undefined when it is empty. */
export function defaultFallbackModel(): string | undefined {
  const models = [...cloudCatalog()].sort((a, b) => a.rank - b.rank);
  return models[0]?.id;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? ""));

/**
 * The network couldn't place the call on the chosen model: no free machine (503 no_capacity: "Every
 * machine that runs X is busy…", or the raw "Network request failed: no_capacity"), or no machine
 * serves it right now (no_agent_has_model). A price refusal or a class with no machine is not one.
 */
export function isNoCapacityError(err: unknown): boolean {
  const m = messageOf(err);
  if (/not enough csats|insufficient|price ceiling|budget/i.test(m)) return false;
  return /\bno_capacity\b|^Every machine that runs .+ is busy|^No machine on the network has .+ right now|\bno_agent_has_model\b/i.test(m.replace(/^Error contacting model:\s*/i, "").trim());
}

/**
 * The host's engine failed on the model's own output (a truncated or malformed tool call): Ollama's
 * "XML syntax error on line 3: unexpected EOF", "error parsing tool call", "invalid tool call".
 * Another try (possibly on another host) usually works.
 */
export function isHostGlitch(err: unknown): boolean {
  const m = messageOf(err);
  return /XML syntax error|unexpected EOF|failed to parse.*tool|error parsing tool call|invalid tool call|tool call.*(?:malformed|unterminated)|unexpected end of JSON input/i.test(m);
}

/**
 * The fallback model for a call on `modelId` (the ids the apps use: "network/<model>[@class]", a bare
 * network model name with `network` true), or undefined when it gets none: Auto, frontier, your own
 * machines, a reservation, this computer, or already the fallback.
 */
export function capacityFallbackFor(modelId: string | undefined, opts: { network?: boolean; fallback?: string } = {}): string | undefined {
  const fallback = opts.fallback ?? defaultFallbackModel();
  const id = (modelId ?? "").trim();
  if (!fallback || !id || id === "auto") return undefined;
  let model: string;
  if (id.startsWith("network/")) {
    const rest = id.slice(8);
    const at = rest.lastIndexOf("@");
    model = at > 0 ? rest.slice(0, at) : rest;
  } else if (opts.network && !/^(frontier|mine|reserved|local)\//.test(id)) {
    model = id;
  } else return undefined;
  const norm = (s: string) => s.trim().toLowerCase().replace(/:latest$/, "");
  if (!model || model === "auto" || norm(model) === norm(fallback)) return undefined;
  return fallback;
}

/** The line a substitution leaves in a run's activity: "<model> had no capacity; used <fallback>". */
export function capacityFallbackNote(from: string, to: string): string {
  return `${from} had no capacity; used ${to}`;
}
