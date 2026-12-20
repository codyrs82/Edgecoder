// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Catalog models whose serving on a local OpenAI-compatible engine (mostly MLX on a Mac) needs
 * facts the generic estimates get wrong: the first mlx-lm release that loads them, their weights
 * and KV-cache layout (for the memory gate and the context window), and how to call them.
 *
 * Muse Glimmer 1.5 (meta-models/Muse-Glimmer-1.5-30B, config.json text_config): 52 layers in a
 * [sliding, sliding, sliding, full] pattern, so 13 full-attention layers and 39 sliding-window
 * layers (window 2048, RoPE on those only); 32 query heads, 2 KV heads of 128. mlx-lm keeps a full
 * KVCache on the 13 global layers and a RotatingKVCache of 2048 tokens on the 39 local ones
 * (mlx_lm/models/muse_glimmer, since 0.32.0), fp16. The floor is 0.32.1, the first release that
 * parses its <atem:function_calls> into tool calls (tool_parsers/muse_spark_open, picked from the
 * chat template); on 0.32.0 the calls stay in a hidden channel and would be lost.
 *
 *
 *   per token  13 x 2 KV heads x 128 x 2 (K, V) x 2 bytes = 13,312 B
 *   fixed      39 x 2048 x 1,024 B                         = 81.8 MB (whatever the context)
 *   128K       131,072 x 13,312 B + 81.8 MB                = 1.83 GB (all 52 layers full: 6.98 GB)
 *
 * The 4-bit build (group size 64, 4.5 bits per weight with scales) holds 15.67 GB of text weights;
 * mlx-lm drops the 3.8 GB vision tower when it loads (the repo downloads at 19.5 GB). On a 32 GB
 * Mac (60% budget: 20.6 GB) that leaves room for one 128K call and one cached prompt of the same
 * size; on 24 GB the weights alone pass the budget, hence minMemoryGb 32 in the catalog.
 *
 * The chat fields (outputFormat, chatTemplateKwargs) apply on any OpenAI-compatible engine.
 *
 * Ollama (official tag muse-glimmer-1.5:30b, Ollama 0.40.25+, catalog minOllamaVersion) keeps the
 * same KV layout (llama.cpp caches only the window on sliding layers), so the agent's memory
 * budget sizes num_ctx from it (memory-budget.ts estimateModelBytes). Its weights are the Q4_K_S
 * GGUF (15.7 GB) plus the vision projector (1.7 GB) and a speculative draft model (1.9 GB); the
 * budget counts the whole 19.2 GB download. Its own parser returns tool calls and keeps reasoning
 * in Ollama's separate `thinking` field, which the agent never reads (ollama.ts sends think:false).
 */

import { catalogEntryForTag, ollamaVersionProblem, versionAtLeast } from "./catalog.js";

export { versionAtLeast };

export interface KvLayout {
  /** Layers that cache every token. */
  fullAttentionLayers: number;
  /** Layers that cache only the last `slidingWindow` tokens. */
  slidingLayers: number;
  slidingWindow: number;
  kvHeads: number;
  headDim: number;
  /** Bytes per cached value (fp16: 2). */
  bytesPerValue: number;
}

export interface LocalEngineModelSpec {
  /** First mlx-lm release whose server loads the model (read from its system_fingerprint). */
  minMlxLm: string;
  /** Smallest discrete-GPU VRAM (GB) that serves it through Ollama; unified memory uses the catalog's minMemoryGb. */
  minVramGb?: number;
  /** Text weights resident at 4 bits (group size 64: 4.5 bits per weight), bytes. */
  weights4BitBytes: number;
  kv: KvLayout;
  /** The server may leave the model's channel headers in `content` (atem-channels.ts). */
  outputFormat?: "atem";
  /** Sent as chat_template_kwargs next to enable_thinking:false. */
  chatTemplateKwargs?: Record<string, string | number | boolean>;
}

export const LOCAL_ENGINE_MODEL_SPECS: Record<string, LocalEngineModelSpec> = {
  "muse-glimmer-1.5:30b": {
    minMlxLm: "0.32.1",
    minVramGb: 24,
    weights4BitBytes: 15.67e9,
    kv: { fullAttentionLayers: 13, slidingLayers: 39, slidingWindow: 2048, kvHeads: 2, headDim: 128, bytesPerValue: 2 },
    outputFormat: "atem",
    // Its chat template defaults to xhigh (reasoning strength 512): far too slow on a Mac for an
    // agent step. "low" is the closest to the think:false every other network model runs with.
    chatTemplateKwargs: { reasoning_effort: "low" }
  }
};

export function localEngineModelSpec(tag: string | undefined): LocalEngineModelSpec | undefined {
  return tag ? LOCAL_ENGINE_MODEL_SPECS[tag] : undefined;
}

/** KV-cache bytes of one sequence of `tokens` tokens. */
export function kvCacheBytes(kv: KvLayout, tokens: number): number {
  const perTokenPerLayer = kv.kvHeads * kv.headDim * 2 * kv.bytesPerValue;
  return perTokenPerLayer * (kv.fullAttentionLayers * tokens + kv.slidingLayers * Math.min(tokens, kv.slidingWindow));
}

/**
 * Bits per weight of a served build, from its id ("…-4bit", "…-8bit", "…-5.6bpw", "…-bf16"); 4.5
 * (4-bit, group size 64) when it does not say.
 */
export function bitsPerWeightOf(servedId: string): number {
  const id = servedId.toLowerCase();
  if (/(^|[-_.])(bf16|fp16|f16)($|[-_.])/.test(id)) return 16;
  const bpw = /(\d+(?:\.\d+)?)bpw/.exec(id);
  if (bpw) return Number(bpw[1]);
  const bit = /(\d+(?:\.\d+)?)[-_]?bit/.exec(id) ?? /(?:^|[-_.])int(\d+)(?:$|[-_.])/.exec(id);
  if (bit) return Number(bit[1]) + 0.5;
  // Microscaling floats (mxfp4, nvfp4, mxfp8): one 8-bit scale per 32 (or 16) weights.
  const fp = /(?:^|[-_.])(?:mx|nv)fp(\d+)(?:$|[-_.])/.exec(id);
  if (fp) return Number(fp[1]) + 0.25;
  return 4.5;
}

/** Resident text weights of a served build, bytes. */
export function weightsBytesOf(spec: LocalEngineModelSpec, servedId: string): number {
  return (spec.weights4BitBytes * bitsPerWeightOf(servedId)) / 4.5;
}

/** Share of unified memory the model, its KV caches and the runtime may use (the Apple-silicon memory budget). */
export const MLX_MEMORY_SHARE = 0.6;
/** Runtime next to the weights: a 2048-token prefill step's activations, logits, Metal buffers. */
export const MLX_RUNTIME_BYTES = 1024 ** 3;
/** Windows an MLX host serves a spec'd model with, largest first (the agent's own limit is 128K). */
export const MLX_CONTEXT_WINDOWS = [131_072, 65_536, 32_768, 16_384, 8_192] as const;

/**
 * The largest window whose KV caches fit next to the weights: each slot holds its call's cache and
 * mlx_lm.server's prompt cache keeps about one more per slot (prompt cache affinity sends a
 * conversation back), so 2 x slots x the cache of the window. Undefined when not even 8K fits.
 */
export function mlxContextWindow(spec: LocalEngineModelSpec, servedId: string, totalMemBytes: number, slots: number): number | undefined {
  const free = totalMemBytes * MLX_MEMORY_SHARE - weightsBytesOf(spec, servedId) - MLX_RUNTIME_BYTES;
  return MLX_CONTEXT_WINDOWS.find((w) => 2 * Math.max(1, slots) * kvCacheBytes(spec.kv, w) <= free);
}

/** mlx-lm's version from mlx_lm.server's system_fingerprint ("0.32.2-0.31.1-macOS-…"). */
export function mlxLmVersionFromFingerprint(fingerprint: unknown): string | undefined {
  return typeof fingerprint === "string" ? /^(\d+\.\d+\.\d+)/.exec(fingerprint.trim())?.[1] : undefined;
}

const GIB = 1024 ** 3;

/**
 * Why this Mac's MLX server cannot serve `tag` (built as `servedId`) on the network, or undefined
 * when it can: mlx-lm older than the model, a version it could not read, or too little memory.
 */
export function mlxServingProblem(tag: string, servedId: string, host: { totalMemBytes: number; mlxLmVersion?: string }): string | undefined {
  const spec = localEngineModelSpec(tag);
  if (!spec) return undefined;
  if (!host.mlxLmVersion) return `could not read mlx_lm.server's version (system_fingerprint); ${tag} needs mlx-lm ${spec.minMlxLm} or newer`;
  if (!versionAtLeast(host.mlxLmVersion, spec.minMlxLm)) return `mlx-lm ${host.mlxLmVersion} cannot load ${tag}: upgrade to ${spec.minMlxLm} or newer (pip install -U mlx-lm)`;
  const minGb = catalogEntryForTag(tag)?.minMemoryGb ?? 0;
  const gb = host.totalMemBytes / GIB;
  // A "32 GB" Mac reports 32 GiB; a little slack for rounding.
  if (gb < minGb * 0.98) return `${tag} needs a Mac with ${minGb} GB or more (this one has ${Math.round(gb)} GB)`;
  if (mlxContextWindow(spec, servedId, host.totalMemBytes, 1) === undefined) {
    return `${servedId} (${(weightsBytesOf(spec, servedId) / 1e9).toFixed(1)} GB of weights) does not fit in ${Math.round(gb)} GB with an 8K context; serve the 4-bit build`;
  }
  return undefined;
}

/**
 * Why this machine's Ollama cannot serve `tag` on the network, or undefined when it can: an Ollama
 * older than the catalog's minOllamaVersion (or one whose version could not be read), or less
 * memory than the model needs (a discrete GPU's VRAM against minVramGb, else RAM / unified memory
 * against the catalog's minMemoryGb). Tags with neither a minimum version nor a spec pass.
 */
export function ollamaServingProblem(tag: string, host: { ollamaVersion?: string | null; totalMemBytes: number; vramBytes?: number }): string | undefined {
  const entry = catalogEntryForTag(tag);
  const versionProblem = ollamaVersionProblem(entry, host.ollamaVersion);
  if (versionProblem) return versionProblem;
  const spec = localEngineModelSpec(entry?.modelId);
  if (!spec || !entry) return undefined;
  if (host.vramBytes && host.vramBytes > 0) {
    const vramGb = host.vramBytes / GIB;
    const min = spec.minVramGb ?? entry.minMemoryGb;
    return vramGb < min * 0.98 ? `${tag} needs a GPU with ${min} GB or more (this one has ${Math.round(vramGb)} GB)` : undefined;
  }
  const gb = host.totalMemBytes / GIB;
  return gb < entry.minMemoryGb * 0.98 ? `${tag} needs ${entry.minMemoryGb} GB of memory or more (this machine has ${Math.round(gb)} GB)` : undefined;
}
