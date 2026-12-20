// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Curated catalog of Ollama models users can install from the Model Manager.
 *
 * Single source of truth. The inference service serves it at GET /model/catalog; the
 * desktop app bundles a copy in desktop/src/lib/models.ts as its offline fallback
 * (tests/model/catalog-sync.test.ts fails if the two drift). Verify the tags still
 * exist upstream with `npm run models:verify-catalog` (needs network access to
 * registry.ollama.ai).
 *
 * Every `modelId` must be an official ollama.com library tag (`name:tag`). Sizes are
 * the default (Q4_K_M unless noted) download sizes as listed on ollama.com.
 */

export const MODEL_CATALOG_VERSION = "2026-12-20.1";

export type CatalogCategory = "coding" | "general" | "small" | "large";

export interface CatalogModel {
  /** Official Ollama library tag, e.g. "qwen3.5:9b". */
  modelId: string;
  name: string;
  /** Human-readable parameter count; "(xB active)" for mixture-of-experts models. */
  paramSize: string;
  /** Approximate download size of the default quantization. */
  diskSize: string;
  description: string;
  category: CatalogCategory;
  recommended?: boolean;
  /** Minimum system RAM (or unified memory) in GB to run the default quantization comfortably. */
  minMemoryGb: number;
  /** Context window in tokens, as published by the model vendor. */
  contextTokens: number;
  license: string;
  /** Ollama capability labels: tools, thinking, vision. */
  capabilities: Array<"tools" | "thinking" | "vision">;
  /**
   * Engines that can serve it today. Omitted: an Ollama library tag (the Model Manager and the
   * installers pull it), which vLLM and MLX hosts can also serve (src/model/engine-models.ts).
   * Without "ollama" the tag is the network's name for weights only those engines load yet
   * (`ollama pull` would fail): install surfaces leave it out (ollamaInstallable).
   */
  engines?: Array<"ollama" | "vllm" | "mlx">;
  /**
   * Oldest Ollama release that loads the tag (`ollama pull` of a newer model fails on an older
   * Ollama, and an already pulled one fails to load). Hosts on an older Ollama neither pull nor
   * serve it (ollamaVersionProblem).
   */
  minOllamaVersion?: string;
}

export const MODEL_CATALOG: CatalogModel[] = [
  // ---- Coding ----
  {
    modelId: "qwen3-coder:30b",
    name: "Qwen3-Coder 30B MoE",
    paramSize: "30B (3.3B active)",
    diskSize: "19 GB",
    description:
      "Agentic coding model: 256K context, native tool calling, repository-scale edits. The best local coder for a 24-32 GB machine.",
    category: "coding",
    recommended: true,
    minMemoryGb: 24,
    contextTokens: 262_144,
    license: "Apache-2.0",
    capabilities: ["tools"]
  },
  {
    modelId: "devstral-small-2:24b",
    name: "Devstral Small 2 24B",
    paramSize: "24B",
    diskSize: "15 GB",
    description:
      "Mistral's agentic coding model (SWE-Bench tuned) with 384K context. Needs Ollama 0.13.3 or newer.",
    category: "coding",
    minMemoryGb: 24,
    contextTokens: 393_216,
    license: "Apache-2.0",
    capabilities: ["tools", "vision"]
  },
  {
    modelId: "qwen4:35b-a3b",
    name: "Qwen 4 35B MoE",
    paramSize: "35B (3B active)",
    diskSize: "37 GB",
    description:
      "Qwen 4's mixture-of-experts model: coding, reasoning, tool use and thinking modes, up to 1M context. Needs Ollama 0.40.21 or newer and a 48 GB machine.",
    category: "coding",
    minMemoryGb: 48,
    contextTokens: 1_048_576,
    license: "Apache-2.0",
    capabilities: ["tools", "thinking", "vision"]
  },
  {
    modelId: "qwen3.5:35b",
    name: "Qwen 3.5 35B MoE",
    paramSize: "35B (3B active)",
    diskSize: "22 GB",
    description:
      "Qwen 3.5's mixture-of-experts flagship for local use: strong coding and reasoning, 256K context, tool use and thinking modes.",
    category: "coding",
    minMemoryGb: 32,
    contextTokens: 262_144,
    license: "Apache-2.0",
    capabilities: ["tools", "thinking", "vision"]
  },
  {
    modelId: "qwen2.5-coder:7b",
    name: "Qwen2.5-Coder 7B",
    paramSize: "7B",
    diskSize: "4.7 GB",
    description:
      "Dense coding model that fits 8 GB machines. Older generation, still the best coder at this size.",
    category: "coding",
    minMemoryGb: 8,
    contextTokens: 32_768,
    license: "Apache-2.0",
    capabilities: ["tools"]
  },

  // ---- General Purpose ----
  {
    modelId: "qwen3.5:9b",
    name: "Qwen 3.5 9B",
    paramSize: "9B",
    diskSize: "6.6 GB",
    description:
      "EdgeCoder's default. Balanced general-purpose model with 256K context, vision, tool use and thinking.",
    category: "general",
    recommended: true,
    minMemoryGb: 12,
    contextTokens: 262_144,
    license: "Apache-2.0",
    capabilities: ["tools", "thinking", "vision"]
  },
  {
    modelId: "gpt-oss:20b",
    name: "GPT-OSS 20B MoE",
    paramSize: "21B (3.6B active)",
    diskSize: "14 GB",
    description:
      "OpenAI's open-weight reasoning model with adjustable reasoning effort and 128K context. Runs in 16 GB.",
    category: "general",
    minMemoryGb: 16,
    contextTokens: 131_072,
    license: "Apache-2.0",
    capabilities: ["tools", "thinking"]
  },
  {
    modelId: "gemma4:26b",
    name: "Gemma 4 26B",
    paramSize: "26B",
    diskSize: "19 GB",
    description: "Google's Gemma 4 mid-size model: multimodal (text and image), tool use, long context.",
    category: "general",
    minMemoryGb: 24,
    contextTokens: 131_072,
    license: "Gemma Terms of Use",
    capabilities: ["tools", "vision"]
  },
  {
    // Ollama's official tag (same name) since Ollama 0.40.25 (llama.cpp b13494, which loads its
    // vision projector), or MLX on a Mac. KV cache, memory gate, context and engine versions:
    // src/model/mlx-models.ts. ~19 GB with Ollama: weights 15.7 GB, projector 1.7 GB, draft 1.9 GB.
    modelId: "muse-glimmer-1.5:30b",
    name: "Muse Glimmer 1.5 30B",
    paramSize: "30B",
    diskSize: "19 GB",
    description:
      "Meta's dense 30B with tool use, reasoning effort and 1M context. Needs Ollama 0.40.25 or newer (or MLX), and a 32 GB Mac or a 24 GB GPU.",
    category: "general",
    minMemoryGb: 32,
    contextTokens: 1_048_576,
    license: "Apache-2.0",
    capabilities: ["tools", "thinking", "vision"],
    engines: ["ollama", "mlx"],
    minOllamaVersion: "0.40.25"
  },
  {
    modelId: "deepseek-r1:14b",
    name: "DeepSeek-R1 14B (distill)",
    paramSize: "14B",
    diskSize: "9.0 GB",
    description: "Reasoning-first distilled model; good for debugging and step-by-step analysis.",
    category: "general",
    minMemoryGb: 16,
    contextTokens: 131_072,
    license: "MIT",
    // Ollama's template takes tool definitions, but the model answers with plans, not tool calls.
    capabilities: ["thinking"]
  },
  {
    modelId: "qwen3.5:27b",
    name: "Qwen 3.5 27B",
    paramSize: "27B",
    diskSize: "17 GB",
    description: "High-capacity dense Qwen 3.5 for demanding general-purpose and coding workloads.",
    category: "general",
    minMemoryGb: 24,
    contextTokens: 262_144,
    license: "Apache-2.0",
    capabilities: ["tools", "thinking", "vision"]
  },

  // ---- Small & Fast ----
  {
    modelId: "qwen3.5:4b",
    name: "Qwen 3.5 4B",
    paramSize: "4B",
    diskSize: "3.4 GB",
    description: "Compact Qwen 3.5 with tool use and thinking; the default for 8 GB seeds and laptops.",
    category: "small",
    recommended: true,
    minMemoryGb: 8,
    contextTokens: 262_144,
    license: "Apache-2.0",
    capabilities: ["tools", "thinking", "vision"]
  },
  {
    modelId: "gemma4:e4b",
    name: "Gemma 4 E4B",
    paramSize: "4B effective",
    diskSize: "6.6 GB",
    description: "Google's on-device Gemma 4 (quantization-aware). Multimodal, strong for its size.",
    category: "small",
    minMemoryGb: 8,
    contextTokens: 131_072,
    license: "Gemma Terms of Use",
    capabilities: ["tools", "vision"]
  },
  {
    modelId: "qwen3.5:2b",
    name: "Qwen 3.5 2B",
    paramSize: "2B",
    diskSize: "2.7 GB",
    description: "Lightweight Qwen 3.5 for quick prototyping and resource-constrained environments.",
    category: "small",
    minMemoryGb: 4,
    contextTokens: 262_144,
    license: "Apache-2.0",
    capabilities: ["tools", "thinking", "vision"]
  },
  {
    modelId: "qwen3.5:0.8b",
    name: "Qwen 3.5 0.8B",
    paramSize: "0.8B",
    diskSize: "1.3 GB",
    description: "Ultra-small Qwen 3.5 for edge devices and minimal-footprint deployments.",
    category: "small",
    minMemoryGb: 2,
    contextTokens: 262_144,
    license: "Apache-2.0",
    capabilities: ["tools", "thinking"]
  },
  // ---- Large: datacenter GPUs, one card or several pooled (sizes from the Ollama registry, 2026-11-03) ----
  {
    modelId: "qwen2.5-coder:32b",
    name: "Qwen2.5-Coder 32B",
    paramSize: "32B",
    diskSize: "20 GB",
    description: "Dense 32B coder: strong code generation and repair; a steady choice for one 24-48 GB GPU.",
    category: "large",
    minMemoryGb: 24,
    contextTokens: 32_768,
    license: "Apache-2.0",
    capabilities: ["tools"]
  },
  {
    modelId: "llama3.3:70b",
    name: "Llama 3.3 70B",
    paramSize: "70B",
    diskSize: "43 GB",
    description: "General 70B model with tool calling; fills one 48 GB card.",
    category: "large",
    minMemoryGb: 48,
    contextTokens: 131_072,
    license: "Llama 3.3 Community",
    capabilities: ["tools"]
  },
  {
    modelId: "deepseek-r1:70b",
    name: "DeepSeek-R1 70B (distill)",
    paramSize: "70B",
    diskSize: "43 GB",
    description: "Reasoning model distilled from DeepSeek-R1 onto Llama 3.3 70B; slow and thorough. One 48 GB card.",
    category: "large",
    minMemoryGb: 48,
    contextTokens: 131_072,
    license: "Llama 3.3 Community",
    capabilities: ["thinking"]
  },
  {
    modelId: "qwen3-coder-next:latest",
    name: "Qwen3-Coder-Next 80B MoE",
    paramSize: "80B (3B active)",
    diskSize: "52 GB",
    description:
      "Qwen's next-generation agentic coder: 80B MoE with only 3B active, 256K context, tool calling. Fast for its size; one 80 GB card or two 48 GB cards.",
    category: "large",
    minMemoryGb: 60,
    contextTokens: 262_144,
    license: "Apache-2.0",
    capabilities: ["tools"]
  },
  {
    modelId: "gpt-oss:120b",
    name: "gpt-oss 120B MoE",
    paramSize: "117B (5.1B active)",
    diskSize: "65 GB",
    description: "OpenAI's open-weight 120B: strong reasoning and tool use at MoE speed. Two 48 GB cards or one 80 GB.",
    category: "large",
    minMemoryGb: 80,
    contextTokens: 131_072,
    license: "Apache-2.0",
    capabilities: ["tools", "thinking"]
  },
  {
    modelId: "deepseek-coder-v2:236b",
    name: "DeepSeek-Coder-V2 236B MoE",
    paramSize: "236B (21B active)",
    diskSize: "133 GB",
    description: "Large MoE coder. Four 48 GB cards.",
    category: "large",
    minMemoryGb: 160,
    contextTokens: 163_840,
    license: "DeepSeek",
    capabilities: []
  },
  {
    modelId: "qwen3:235b",
    name: "Qwen3 235B MoE",
    paramSize: "235B (22B active)",
    diskSize: "142 GB",
    description: "Frontier-class open MoE for hard reasoning and agent work. Four 48 GB cards.",
    category: "large",
    minMemoryGb: 160,
    contextTokens: 40_960,
    license: "Apache-2.0",
    capabilities: ["tools", "thinking"]
  },
  {
    modelId: "qwen3-coder:480b",
    name: "Qwen3-Coder 480B MoE",
    paramSize: "480B (35B active)",
    diskSize: "290 GB",
    description: "The largest open agentic coder: 256K context, tool calling. Seven or eight 48 GB cards pooled.",
    category: "large",
    recommended: true,
    minMemoryGb: 320,
    contextTokens: 262_144,
    license: "Apache-2.0",
    capabilities: ["tools"]
  }
];

export const CATEGORY_LABELS: Record<CatalogCategory, string> = {
  coding: "Coding",
  general: "General Purpose",
  small: "Small & Fast",
  large: "Large (GPU servers)"
};

/** Whether `ollama pull` can install it (the Model Manager, installers, remote model control). */
export function ollamaInstallable(m: Pick<CatalogModel, "engines">): boolean {
  return !m.engines || m.engines.includes("ollama");
}

/** a >= b for dotted versions ("0.40.25" >= "0.40.3"); a pre-release suffix ("0.40.25-rc1") is ignored. */
export function versionAtLeast(a: string, b: string): boolean {
  const pa = a.split(".").map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

/**
 * Why this machine's Ollama (`ollamaVersion`, from /api/version) cannot pull or load `entry`, or
 * undefined when it can (or the entry names no minimum). An unknown version counts as too old.
 */
export function ollamaVersionProblem(entry: Pick<CatalogModel, "modelId" | "minOllamaVersion"> | undefined, ollamaVersion: string | null | undefined): string | undefined {
  const min = entry?.minOllamaVersion;
  if (!entry || !min) return undefined;
  const v = ollamaVersion?.trim().replace(/^v/, "");
  if (v && /^\d+\.\d+/.test(v) && versionAtLeast(v, min)) return undefined;
  return `${entry.modelId} needs Ollama ${min} or newer (${v ? `this machine has ${v}` : "could not read this machine's Ollama version"}): update Ollama to ${min}`;
}

/** Default model for a host with `memoryGb` of RAM: the recommended Ollama entry that fits, largest first. */
export function defaultModelForMemory(memoryGb: number, catalog: CatalogModel[] = MODEL_CATALOG): string {
  catalog = catalog.filter(ollamaInstallable);
  const fits = catalog
    .filter((m) => m.minMemoryGb <= memoryGb)
    .sort((a, b) => b.minMemoryGb - a.minMemoryGb);
  const smallest = [...catalog].sort((a, b) => a.minMemoryGb - b.minMemoryGb)[0];
  return (fits.find((m) => m.recommended) ?? fits[0] ?? smallest).modelId;
}

/**
 * Model for a GPU instance by its VRAM (one card, or several pooled): the strongest that fits, from
 * the large tier down to the 30B coder. Separate from the RAM-based default for laptops and Macs.
 */
export function gpuModelForVram(vramGb: number): string {
  if (vramGb >= 320) return "qwen3-coder:480b";
  if (vramGb >= 160) return "qwen3:235b";
  if (vramGb >= 80) return "qwen3-coder-next:latest";
  if (vramGb >= 24) return "qwen3-coder:30b";
  return defaultModelForMemory(vramGb);
}

/** Catalog entry for an installed Ollama tag; "name:latest" matches the catalog's default size for that name. */
export function catalogEntryForTag(tag: string, catalog: CatalogModel[] = MODEL_CATALOG): CatalogModel | undefined {
  const exact = catalog.find((m) => m.modelId === tag);
  if (exact) return exact;
  const [name, suffix] = tag.split(":");
  if (suffix && suffix !== "latest") return undefined;
  return catalog.find((m) => m.modelId.split(":")[0] === name);
}

/**
 * Extracts the parameter size from a model tag or catalog entry.
 * For a catalog entry, parses the leading number of its `paramSize`.
 * For a tag not in the catalog, parses a size from the tag itself.
 * Returns 0 for unknown tags.
 */
export function paramSizeBillions(tag: string, catalog: CatalogModel[] = MODEL_CATALOG): number {
  // First try to find the model in the catalog
  const entry = catalogEntryForTag(tag, catalog);

  if (entry) {
    // Parse the leading number from paramSize (e.g. "30B (3.3B active)" -> 30, "7B" -> 7, "1.5B" -> 1.5)
    const paramSize = entry.paramSize;
    const match = paramSize.match(/^(\d+(?:\.\d+)?)B/);
    if (match) {
      return parseFloat(match[1]);
    }
    return 0;
  }

  // If not in catalog, try to parse from the tag itself
  // e.g. "qwen2.5-coder:7b" -> 7, "llama3:70b-instruct" -> 70
  const match = tag.match(/:(\d+(?:\.\d+)?)b/i);
  if (match) {
    return parseFloat(match[1]);
  }

  // If no match found, return 0
  return 0;
}
