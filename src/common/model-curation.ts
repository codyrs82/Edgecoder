// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Curated or community: which network models EdgeCoder lists as its own picks, and which a host
 * brought (site-docs/guide/community-models.md).
 *
 * Curated: an official model family from the Ollama library or a known vendor, under its official
 * name (no `owner/` namespace) and an ordinary tag (sizes, quantizations, instruct/thinking...).
 * The coordinator also counts every model in its cloud catalog (src/cloud-host/catalog.ts).
 *
 * Community: anything else. Notably a namespaced Ollama upload (`someone/qwen3-coder-uncensored`),
 * a Hugging Face repo (`hf.co/org/repo`), a name the host made up, or an official name with a tag
 * word outside the list (`qwen3:8b-abliterated`). Community models stay listed; an account must
 * turn on "Allow community models" before it can run one, and Auto never picks one.
 *
 * To add a family: put its official base names (before the ":") in CURATED_MODEL_NAMES. To allow
 * a new tag word: add it to TAG_WORDS (or a pattern to TAG_PATTERNS).
 *
 * Kept byte-identical in src/common/model-curation.ts and desktop/src/lib/model-curation.ts (the
 * desktop app does not import from src/; tests/common/model-curation.test.ts checks they match).
 */

/** Official base names (the part before ":"), lower case. */
export const CURATED_MODEL_NAMES: readonly string[] = [
  // Qwen (Alibaba)
  "qwen", "qwen2", "qwen2.5", "qwen2.5-coder", "qwen2.5vl", "qwen3", "qwen3-coder", "qwen3-coder-next", "qwen3-next", "qwen3-vl", "qwen3.5", "qwen4", "qwq",
  // DeepSeek
  "deepseek-r1", "deepseek-v3", "deepseek-v3.1", "deepseek-v3.2", "deepseek-v4", "deepseek-v4.1", "deepseek-v4.1-flash", "deepseek-coder", "deepseek-coder-v2",
  // GLM (Z.ai)
  "glm4", "glm-4.5", "glm-4.6", "glm-4.7", "glm-5", "glm-5.3", "glm-5.3-flash",
  // Muse (Meta): Muse Glimmer 1.5, open weights (local tag muse-glimmer-1.5:30b)
  "muse-glimmer-1.5",
  // Llama (Meta)
  "llama2", "llama3", "llama3.1", "llama3.2", "llama3.2-vision", "llama3.3", "llama4", "codellama",
  // Gemma (Google)
  "gemma", "gemma2", "gemma3", "gemma3n", "gemma4", "codegemma",
  // Mistral AI
  "mistral", "mistral-nemo", "mistral-small", "mistral-small3.1", "mistral-small3.2", "mistral-large", "mixtral", "codestral", "devstral", "devstral-small-2", "magistral", "ministral-3",
  // OpenAI
  "gpt-oss",
  // Muse (Meta)
  "muse-glimmer", "muse-glimmer-1.5",
  // Phi (Microsoft)
  "phi3", "phi3.5", "phi4", "phi4-mini", "phi4-reasoning", "phi4-mini-reasoning",
  // Kimi (Moonshot AI)
  "kimi-k2", "kimi-k2-thinking", "kimi-k2.5",
  // Granite (IBM)
  "granite-code", "granite3.1-dense", "granite3.1-moe", "granite3.2", "granite3.3", "granite4",
  // StarCoder (BigCode)
  "starcoder", "starcoder2",
];

/** Words an official tag is made of (split on "-" and "_"). */
const TAG_WORDS: ReadonlySet<string> = new Set([
  "latest", "instruct", "chat", "base", "text", "code", "coder", "thinking", "reasoning", "vision", "it", "qat",
  "mini", "small", "medium", "large", "flash", "preview", "dense", "moe", "fp16", "bf16", "f16", "fp8", "mxfp4", "int4", "int8",
  "distill", "qwen", "llama", "cloud", "k", "s", "m", "l", "xl", "0", "1",
]);

/** Tag words by shape: sizes (7b, 0.8b, e4b, a3b, 8x7b, 270m), quantizations (q4, q4_k_m, q8_0), dates (2507), versions (v2). */
const TAG_PATTERNS: readonly RegExp[] = [
  /^\d+(\.\d+)?[bm]$/, /^e\d+(\.\d+)?b$/, /^a\d+(\.\d+)?b$/, /^\d+x\d+(\.\d+)?b$/, /^q\d+$/, /^iq\d+$/, /^\d{4}$/, /^v\d+(\.\d+)*$/,
];

const NAMES: ReadonlySet<string> = new Set(CURATED_MODEL_NAMES);

/** The model id without an official registry prefix ("registry.ollama.ai/library/qwen3:8b" -> "qwen3:8b"), lower case. */
function bareModelId(model: string): string {
  let id = model.trim().toLowerCase();
  for (const prefix of ["registry.ollama.ai/library/", "ollama.com/library/", "library/"]) {
    if (id.startsWith(prefix)) id = id.slice(prefix.length);
  }
  return id;
}

function tagIsOfficial(tag: string): boolean {
  if (!tag) return true;
  return tag.split(/[-_]/).every((w) => w.length > 0 && (TAG_WORDS.has(w) || TAG_PATTERNS.some((re) => re.test(w))));
}

/** True for an official family under its official name and an ordinary tag; false for a community model. */
export function isCuratedModel(model: string | null | undefined): boolean {
  if (typeof model !== "string") return false;
  const id = bareModelId(model);
  if (!id || id.includes("/")) return false;
  const colon = id.indexOf(":");
  const name = colon === -1 ? id : id.slice(0, colon);
  const tag = colon === -1 ? "" : id.slice(colon + 1);
  return NAMES.has(name) && tagIsOfficial(tag);
}

/** Not curated: added by a host and not reviewed by EdgeCoder. */
export function isCommunityModel(model: string | null | undefined): boolean {
  return !isCuratedModel(model);
}

/** The one line a picker shows before a community model is used with the setting off. */
export const COMMUNITY_MODEL_PROMPT = "This model was added by a host and isn't reviewed by EdgeCoder.";

/** The coordinator's refusal code for a community model the account hasn't allowed. */
export const COMMUNITY_MODEL_NOT_ALLOWED = "community_model_not_allowed";
