// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Prompt cache affinity (docs/prompt-cache-affinity.md): send a conversation's next model call to
 * the host that served its previous one, so the host's prefix KV cache is reused instead of the
 * whole prompt being read again (a 2,354-token prefill: 13.3 s cold, 93 ms from the cache).
 *
 * Callers send a `cacheKey` per conversation (src/common/prompt-cache-key.ts: an HMAC, nothing
 * about the content). This coordinator remembers key -> (agent, model) for `ttlMs` after each
 * served call, in memory only (lost on restart: the next call just goes wherever routing sends it).
 *
 * At submit, a named model call whose key has a live memo is held for that agent (a soft
 * preference, dispatch.ts preferAgent, for `holdMs`) only when the agent could take it now: it
 * holds the model, the model is still warm there, it would be let claim the call (free slot,
 * pulling, admission, not excluded) and it is running at most `maxActive` other model calls.
 * Otherwise routing is what it was (locality, own-machine proximity) and the agent that serves
 * the call becomes the key's new host. A busy host is never waited on: the hold is a preference
 * other agents respect only while the preferred agent has room (dispatch.ts leftForPreferred),
 * and it lapses after `holdMs` either way, so a key cannot pin a busy host or starve others.
 *
 * Model "auto" calls use best fit's own session affinity (best-fit.ts: kept while waiting for the
 * cached host is quicker than re-reading the prompt elsewhere); the key becomes that session's id.
 *
 * Every served call with a key is measured: whether it ran on the key's previous host (a hit),
 * its prompt tokens and its prefill time (Ollama prompt_eval_duration; first token for vLLM/MLX),
 * so hit rate and prefill before/after are visible (logs, GET /admin/prompt-cache, /metrics).
 */

export interface PromptCacheConfig {
  enabled: boolean;
  /** How long a key remembers the host of its last call. */
  ttlMs: number;
  /** How long other agents leave a call to the key's host. */
  holdMs: number;
  /** The key's host is preferred only while it runs at most this many other model calls. */
  maxActive: number;
  /** Keys remembered at most (oldest dropped first). */
  maxKeys: number;
}

export const DEFAULT_PROMPT_CACHE_CONFIG: PromptCacheConfig = { enabled: true, ttlMs: 20 * 60_000, holdMs: 2_500, maxActive: 1, maxKeys: 50_000 };

const num = (v: string | undefined, d: number, min: number, max: number) => {
  const n = v === undefined || v.trim() === "" ? NaN : Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};

/** PROMPT_CACHE_AFFINITY (on | off), PROMPT_CACHE_AFFINITY_TTL_MS, _HOLD_MS, _MAX_ACTIVE. */
export function promptCacheConfigFromEnv(env: Record<string, string | undefined> = process.env): PromptCacheConfig {
  const d = DEFAULT_PROMPT_CACHE_CONFIG;
  const flag = (env.PROMPT_CACHE_AFFINITY ?? "").trim().toLowerCase();
  return {
    enabled: !["off", "0", "false", "no"].includes(flag),
    ttlMs: num(env.PROMPT_CACHE_AFFINITY_TTL_MS, d.ttlMs, 0, 2 * 3_600_000),
    holdMs: num(env.PROMPT_CACHE_AFFINITY_HOLD_MS, d.holdMs, 0, 10_000),
    maxActive: Math.floor(num(env.PROMPT_CACHE_AFFINITY_MAX_ACTIVE, d.maxActive, 0, 16)),
    maxKeys: d.maxKeys,
  };
}

/** Why a call was or was not sent to its key's previous host. */
export type AffinityReason =
  | "preferred" // held for the key's host
  | "first_call" // no memo: the key's first call here (or its memo expired / was dropped)
  | "model_changed" // the memo is for another model
  | "not_holder" // the host no longer reports the model (or is not one of the requester's machines)
  | "cold" // the model is no longer loaded there: its cache is gone
  | "busy" // running more than maxActive other model calls
  | "not_ready" // offline, silent, no free slot, excluded, not pulling, or admission refused
  | "slow" // the completion check left it out for this call
  | "pinned" // a reservation: the call runs on the reserved machine anyway
  | "auto" // model "auto": best fit decided (its own session affinity)
  | "disabled";

/** What the integration tells the decision about the key's previous host (routes/inference.ts). */
export interface HostCheck {
  holdsModel: boolean;
  /** Model loaded or served recently there (dispatch.ts modelWarmOn). */
  warm: boolean;
  /** dispatch.ts claimReadiness === "ready". */
  ready: boolean;
  /** Model calls it is running now. */
  activeCalls: number;
  /** Left out of this call by the completion check. */
  slow?: boolean;
}

interface Memo {
  agentId: string;
  model: string;
  atMs: number;
  /** The prompt tokens of the key's last served call: the prefix its host holds in its KV cache. */
  promptTokens?: number;
  /** Which messages that call sent (prefixSignature): a later call is its continuation only if it starts with them. */
  prefix?: PrefixSignature;
}

/**
 * A call's messages (and tools), hashed at every message boundary (routes/inference.ts
 * messagesSignature): `hashes[i]` covers the tools and messages 0..from+i. Only the last
 * boundaries are kept (`from` > 0 for a very long conversation).
 */
export interface PrefixSignature {
  count: number;
  from: number;
  hashes: string[];
}

/**
 * How much of a memo's cached prompt a call can use (routes/inference.ts prefixCreditFor): the tokens
 * of the longest leading run of messages it shares with the memo's call, and how many messages that is.
 */
export type PrefixCredit = (prefix: PrefixSignature, promptTokens: number) => { tokens: number; messages: number };

/** Why a call got no cached-prefix credit (logged with its completion estimate). */
export type PrefixCreditMiss = "off" | "no_memo" | "model_changed" | "no_tokens" | "no_signature" | "diverged";

/** The prefix a call's conversation has cached on one host (cachedPrefix, prefixFor). */
export interface CachedPrefix {
  agentId: string;
  tokens: number;
}

interface CallRecord {
  key: string;
  model: string;
  /** The key's host when the call was submitted (undefined on a first call). */
  previous?: string;
  reason: AffinityReason;
  atMs: number;
  /** The call's own messages, kept on the key's memo once it is served. */
  prefix?: PrefixSignature;
}

/** How many submitted calls' cached prefixes are kept for the service-time samples (prefixFor). */
const MAX_PREFIXES = 5_000;

/** One served call, as measured. */
export interface PromptCacheSample {
  hit: boolean;
  repeat: boolean;
  promptTokens?: number;
  promptMs?: number;
  cachedTokens?: number;
}

const SAMPLES = 2_000;
const CALL_TTL_MS = 30 * 60_000;

function percentile(sorted: number[], p: number): number | null {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null;
}

export class PromptCacheAffinity {
  private readonly memos = new Map<string, Memo>();
  private readonly calls = new Map<string, CallRecord>();
  /** subtaskId -> the conversation's cached prefix when it was submitted (kept past served: the samples read it). */
  private readonly prefixes = new Map<string, CachedPrefix & { atMs: number }>();
  private readonly samples: PromptCacheSample[] = [];
  private readonly reasons = new Map<AffinityReason, number>();
  private counts = { submitted: 0, served: 0, repeat: 0, hits: 0, preferred: 0, preferredHits: 0 };

  constructor(public config: PromptCacheConfig = DEFAULT_PROMPT_CACHE_CONFIG) {}

  /** The key's host for `model`, if remembered and fresh. */
  memo(key: string, nowMs = Date.now()): Memo | undefined {
    const m = this.memos.get(key);
    if (m && nowMs - m.atMs > this.config.ttlMs) {
      this.memos.delete(key);
      return undefined;
    }
    return m;
  }

  /**
   * The prefix the key's conversation has cached for `model`: its last call's prompt tokens on the
   * host that served it, while the memo is fresh. Undefined without one (or when affinity is off: a
   * host the call is not steered to says nothing about where it runs). `credit`: how much of the last
   * call's messages this one starts with (a key shared by parallel workers starts with none of them,
   * so the host has none of its prompt cached); a memo without a signature is never credited.
   */
  cachedPrefix(key: string, model: string, nowMs = Date.now(), credit?: PrefixCredit): CachedPrefix | undefined {
    return this.prefixCredit(key, model, nowMs, credit).prefix;
  }

  /**
   * As cachedPrefix, with why a call got no credit, and how many of the memo's messages it shares.
   * Partial: a call that shares only the first messages of the last one (older tool results
   * compacted, a note appended to a message) is credited the tokens of that shared part, which is
   * what the host's cache still serves; the rest is read again.
   */
  prefixCredit(key: string, model: string, nowMs = Date.now(), credit?: PrefixCredit): { prefix?: CachedPrefix & { messages: number; of: number }; miss?: PrefixCreditMiss } {
    if (!this.config.enabled) return { miss: "off" };
    const m = this.memo(key, nowMs);
    if (!m) return { miss: "no_memo" };
    if (m.model !== model) return { miss: "model_changed" };
    if (!(m.promptTokens! > 0)) return { miss: "no_tokens" };
    if (!m.prefix || !credit) return { miss: "no_signature" };
    const c = credit(m.prefix, m.promptTokens!);
    if (!(c.tokens > 0) || c.messages <= 0) return { miss: "diverged" };
    return { prefix: { agentId: m.agentId, tokens: Math.min(c.tokens, m.promptTokens!), messages: c.messages, of: m.prefix.count } };
  }

  /**
   * The tokens of a submitted call's prompt `agentId` had cached when it was submitted (its
   * conversation's last call ran there), else 0: a hit's prefill is only the rest of its prompt.
   */
  prefixFor(subtaskId: string, agentId: string | undefined): number {
    const p = this.prefixes.get(subtaskId);
    return p && agentId && p.agentId === agentId ? p.tokens : 0;
  }

  /**
   * Whether this named call should be held for its key's previous host, and why (or why not).
   * `check` describes that host now; it is asked only when there is a fresh memo for this model.
   */
  decide(key: string, model: string, check: (agentId: string) => HostCheck, nowMs = Date.now()): { agentId?: string; previous?: string; reason: AffinityReason } {
    const m = this.memo(key, nowMs);
    // Off: still measured against the key's last host (the baseline hit rate), never preferred.
    if (!this.config.enabled) return { ...(m ? { previous: m.agentId } : {}), reason: "disabled" };
    if (!m) return { reason: "first_call" };
    if (m.model !== model) return { previous: m.agentId, reason: "model_changed" };
    const c = check(m.agentId);
    const previous = m.agentId;
    if (!c.holdsModel) return { previous, reason: "not_holder" };
    if (c.slow) return { previous, reason: "slow" };
    if (!c.warm) return { previous, reason: "cold" };
    if (c.activeCalls > this.config.maxActive) return { previous, reason: "busy" };
    if (!c.ready) return { previous, reason: "not_ready" };
    return { agentId: m.agentId, previous, reason: "preferred" };
  }

  /** The call was submitted (with the decision made for it). */
  begin(subtaskId: string, key: string, model: string, decision: { previous?: string; reason: AffinityReason }, nowMs = Date.now(), prefix?: { own: PrefixSignature; credit: PrefixCredit }): void {
    this.counts.submitted++;
    if (decision.reason === "preferred") this.counts.preferred++;
    this.reasons.set(decision.reason, (this.reasons.get(decision.reason) ?? 0) + 1);
    this.calls.set(subtaskId, { key, model, ...(decision.previous ? { previous: decision.previous } : {}), reason: decision.reason, atMs: nowMs, ...(prefix ? { prefix: prefix.own } : {}) });
    if (this.calls.size > this.config.maxKeys) this.calls.delete(this.calls.keys().next().value as string);
    const cached = prefix ? this.cachedPrefix(key, model, nowMs, prefix.credit) : undefined;
    if (cached) {
      this.prefixes.set(subtaskId, { agentId: cached.agentId, tokens: cached.tokens, atMs: nowMs });
      while (this.prefixes.size > MAX_PREFIXES) this.prefixes.delete(this.prefixes.keys().next().value as string);
    }
  }

  /**
   * The call was served by `agentId` (its last piece, without an error): the key's host is now
   * that agent, and the call is measured. Undefined for a call submitted without a key.
   */
  served(subtaskId: string, agentId: string, model: string | undefined, t: { promptTokens?: number; promptMs?: number; cachedTokens?: number }, nowMs = Date.now()): (PromptCacheSample & { reason: AffinityReason; previous?: string }) | undefined {
    const call = this.calls.get(subtaskId);
    if (!call) return undefined;
    this.calls.delete(subtaskId);
    this.remember(call.key, agentId, model ?? call.model, nowMs, t.promptTokens, call.prefix);
    const repeat = call.previous !== undefined;
    const hit = repeat && call.previous === agentId;
    this.counts.served++;
    if (repeat) this.counts.repeat++;
    if (hit) this.counts.hits++;
    if (hit && call.reason === "preferred") this.counts.preferredHits++;
    const sample: PromptCacheSample = {
      hit,
      repeat,
      ...(t.promptTokens !== undefined ? { promptTokens: t.promptTokens } : {}),
      ...(t.promptMs !== undefined ? { promptMs: t.promptMs } : {}),
      ...(t.cachedTokens !== undefined ? { cachedTokens: t.cachedTokens } : {}),
    };
    this.samples.push(sample);
    if (this.samples.length > SAMPLES) this.samples.splice(0, this.samples.length - SAMPLES);
    return { ...sample, reason: call.reason, ...(call.previous ? { previous: call.previous } : {}) };
  }

  /** The key's host is now `agentId` (also used by tests). */
  remember(key: string, agentId: string, model: string, nowMs = Date.now(), promptTokens?: number, prefix?: PrefixSignature): void {
    this.memos.delete(key);
    this.memos.set(key, { agentId, model, atMs: nowMs, ...(promptTokens !== undefined && promptTokens > 0 ? { promptTokens } : {}), ...(prefix ? { prefix } : {}) });
    while (this.memos.size > this.config.maxKeys) this.memos.delete(this.memos.keys().next().value as string);
  }

  /** Drop expired memos and calls that never finished. */
  prune(nowMs = Date.now()): void {
    for (const [k, m] of this.memos) if (nowMs - m.atMs > this.config.ttlMs) this.memos.delete(k);
    for (const [id, c] of this.calls) if (nowMs - c.atMs > CALL_TTL_MS) this.calls.delete(id);
  }

  /** Counts since start (/metrics). */
  counters(): { submitted: number; served: number; repeat: number; hits: number; preferred: number; preferredHits: number } {
    return { ...this.counts };
  }

  /**
   * Hit rate and prefill, since start (counts) and over the last SAMPLES served calls (prefill):
   * a "hit" ran on the key's previous host; "miss" is a repeat call that ran elsewhere; "first"
   * is a key's first call here. Prefill per 1k prompt tokens makes calls of different sizes comparable.
   */
  stats(): Record<string, unknown> {
    const group = (pick: (s: PromptCacheSample) => boolean) => {
      const xs = this.samples.filter(pick);
      const ms = xs.map((s) => s.promptMs).filter((n): n is number => n !== undefined).sort((a, b) => a - b);
      const perK = xs.filter((s) => s.promptMs !== undefined && (s.promptTokens ?? 0) > 0).map((s) => (s.promptMs! * 1000) / s.promptTokens!).sort((a, b) => a - b);
      const cached = xs.reduce((n, s) => n + (s.cachedTokens ?? 0), 0);
      const prompt = xs.reduce((n, s) => n + (s.promptTokens ?? 0), 0);
      return { calls: xs.length, prefillP50Ms: percentile(ms, 0.5), prefillP90Ms: percentile(ms, 0.9), prefillMsPer1kTokensP50: percentile(perK, 0.5) === null ? null : Math.round(percentile(perK, 0.5)! * 10) / 10, promptTokens: prompt, cachedTokens: cached };
    };
    const c = this.counts;
    return {
      enabled: this.config.enabled,
      config: { ttlMs: this.config.ttlMs, holdMs: this.config.holdMs, maxActive: this.config.maxActive },
      keys: this.memos.size,
      ...c,
      hitRate: c.repeat ? Math.round((c.hits / c.repeat) * 1000) / 1000 : null,
      reasons: Object.fromEntries([...this.reasons].sort((a, b) => b[1] - a[1])),
      prefill: { hit: group((s) => s.hit), miss: group((s) => s.repeat && !s.hit), first: group((s) => !s.repeat) },
    };
  }

  /** Tests. */
  reset(config: PromptCacheConfig = this.config): void {
    this.config = config;
    this.memos.clear();
    this.calls.clear();
    this.prefixes.clear();
    this.samples.length = 0;
    this.reasons.clear();
    this.counts = { submitted: 0, served: 0, repeat: 0, hits: 0, preferred: 0, preferredHits: 0 };
  }
}

/** This coordinator's memo and stats (routes/inference.ts). */
export const promptCacheAffinity = new PromptCacheAffinity(promptCacheConfigFromEnv());
