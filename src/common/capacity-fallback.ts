// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * When the chosen network model can't take a call (every machine that serves it is busy, or none is
 * online), the call can run on the default cloud model instead (docs/using-compute.md#when-a-network-model-has-no-capacity):
 * - interactive turns (Code sessions, the desktop chat and Code view, web and iPhone chat) run that call
 *   on it by themselves and stay on it for the rest of the turn; the session or chat keeps its model,
 *   so the next turn tries it first again. Only when the fallback can't take the call either (busy,
 *   or over the account's budget or price ceiling) does the failure offer "Try with <fallback>";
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
import { isFrontierModelId } from "../inference-api/frontier-models.js";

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
  if (NOT_CAPACITY_RE.test(m)) return false;
  return NO_CAPACITY_RE.test(m.replace(/^Error contacting model:\s*/i, "").trim());
}
const NOT_CAPACITY_RE = /not enough csats|insufficient|price ceiling|budget/i;
const NO_CAPACITY_RE = /\bno_capacity\b|^Every machine that runs .+ is busy|^No machine on the network has .+ right now|\bno_agent_has_model\b/i;
const HOST_GLITCH_RE = /XML syntax error|unexpected EOF|failed to parse.*tool|error parsing tool call|invalid tool call|tool call.*(?:malformed|unterminated)|unexpected end of JSON input/i;

/**
 * The host's engine failed on the model's own output (a truncated or malformed tool call): Ollama's
 * "XML syntax error on line 3: unexpected EOF", "error parsing tool call", "invalid tool call".
 * Another try (possibly on another host) usually works.
 */
export function isHostGlitch(err: unknown): boolean {
  return HOST_GLITCH_RE.test(messageOf(err));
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

/**
 * An interactive turn's capacityFallback (agent-loop.ts AgentLoopDeps) for a turn on `modelId`, or
 * undefined when it gets none (capacityFallbackFor). `make(model)` builds the fallback model's calls
 * on first use, through the same cost check, budget and account limits as the turn's own; the turn
 * stays on it once it has fallen back.
 */
export function interactiveCapacityFallback<C extends (...args: never[]) => unknown>(modelId: string, from: string, make: (model: string) => C, opts: { fallback?: string } = {}): { from: string; model: string; chat: C; stayForTurn: true } | undefined {
  const to = capacityFallbackFor(modelId, opts);
  if (!to) return undefined;
  let built: C | undefined;
  const chat = ((...args: Parameters<C>) => (built ??= make(to))(...args)) as unknown as C;
  return { from, model: to, chat, stayForTurn: true };
}

/**
 * The desktop chat's capacityFallback (/v1/ide/chat and /v1/ide/web-chat), as a spread for
 * runAgentLoop: only a named network model (never Auto, a frontier key, this computer, your
 * machines or a reservation). `make(model)` builds the fallback's calls on the chat's own limits.
 */
export function desktopChatCapacityFallback<C extends (...args: never[]) => unknown>(compute: { target?: string; computeClass?: string } | undefined, model: string, make: (model: string) => C, opts: { fallback?: string } = {}): { capacityFallback?: { from: string; model: string; chat: C; stayForTurn: true } } {
  if (compute?.target !== "network" || isFrontierModelId(model)) return {};
  const fb = interactiveCapacityFallback(`network/${model}${compute.computeClass && compute.computeClass !== "any" ? `@${compute.computeClass}` : ""}`, model, make, opts);
  return fb ? { capacityFallback: fb } : {};
}

/** The line a substitution leaves in a run's activity: "<model> was busy; used <fallback>". */
export function capacityFallbackNote(from: string, to: string): string {
  return `${from} was busy; used ${to}`;
}

const re = (r: RegExp) => `new RegExp(${JSON.stringify(r.source)}, ${JSON.stringify(r.flags)})`;

/**
 * The same rules for the web pages' plain JS (pages/chat.ts, pages/code-session.ts), with the
 * fallback model read from the catalog when the page is built:
 * CAPACITY_FALLBACK_MODEL; isNoCapacity(message); isHostGlitch(message); capacityFailureOf(reply)
 * (a reply's trailing "Error contacting model: …" when the fallback can help, else null); and
 * capacityFallbackFor(modelId, fallback?) (the fallback for a turn on that model id, else ""; `fallback`
 * overrides the page's, e.g. the one a Mac's session summary names).
 */
export function capacityFallbackBrowserLib(fallback = defaultFallbackModel()): string {
  return `
    var CAPACITY_FALLBACK_MODEL = ${JSON.stringify(fallback ?? "").replace(/</g, "\\u003c")};
    var NOT_CAPACITY_RE = ${re(NOT_CAPACITY_RE)}, NO_CAPACITY_RE = ${re(NO_CAPACITY_RE)}, HOST_GLITCH_RE = ${re(HOST_GLITCH_RE)};
    function isNoCapacity(message) {
      var m = String(message || "").replace(/^Error contacting model:\\s*/i, "").trim();
      return !!m && !NOT_CAPACITY_RE.test(m) && NO_CAPACITY_RE.test(m);
    }
    function isHostGlitch(message) { return HOST_GLITCH_RE.test(String(message || "")); }
    function capacityFailureOf(reply) {
      var m = /Error contacting model: ([^\\n]*)(?:\\n\\n\\([^\\n]*\\)\\s*)?\\s*$/.exec(String(reply || ""));
      var e = m ? m[1].trim() : "";
      return e && (isNoCapacity(e) || isHostGlitch(e)) ? e : null;
    }
    function capacityFallbackFor(modelId, fallback) {
      var id = String(modelId || "").trim(), fb = fallback || CAPACITY_FALLBACK_MODEL;
      if (!fb || id.indexOf("network/") !== 0) return "";
      var rest = id.slice(8), at = rest.lastIndexOf("@"), model = at > 0 ? rest.slice(0, at) : rest;
      var norm = function(s) { return s.trim().toLowerCase().replace(/:latest$/, ""); };
      return model && model !== "auto" && norm(model) !== norm(fb) ? fb : "";
    }
`;
}
