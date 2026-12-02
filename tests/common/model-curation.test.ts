import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { isCommunityModel, isCuratedModel } from "../../src/common/model-curation.js";
import { MODEL_CATALOG } from "../../src/model/catalog.js";
import { BUILTIN_CLOUD_MODELS } from "../../src/cloud-host/catalog.js";

describe("model curation: curated or community", () => {
  test("the desktop copy is byte-identical", () => {
    const shared = readFileSync(new URL("../../src/common/model-curation.ts", import.meta.url), "utf8");
    const desktop = readFileSync(new URL("../../desktop/src/lib/model-curation.ts", import.meta.url), "utf8");
    expect(desktop).toBe(shared);
  });

  test("official families under official names and ordinary tags are curated", () => {
    for (const m of [
      "qwen3-coder:30b", "qwen3-coder:30b-a3b-q4_K_M", "qwen3:30b-a3b-instruct-2507-q8_0", "qwen2.5-coder:7b", "qwen3.5:0.8b",
      "deepseek-r1:14b", "deepseek-r1:1.5b-qwen-distill-q4_K_M", "deepseek-v4.1-flash", "glm-5.3", "glm4:9b",
      "llama3.3:70b", "llama3.2:3b", "codellama:13b", "gemma4:e4b", "gemma3:27b-it-qat", "mistral:7b", "devstral-small-2:24b",
      "codestral:22b", "mixtral:8x7b", "gpt-oss:20b", "gpt-oss:120b", "phi4:14b", "phi4-mini:latest", "kimi-k2:latest",
      "granite4:3b", "starcoder2:15b", "qwen3", "llama3.1:8b-instruct-fp16",
      // Official registry prefixes and case are ignored.
      "registry.ollama.ai/library/qwen3:8b", "library/gemma3:4b", "Qwen3-Coder:30B",
    ]) {
      expect(isCuratedModel(m), m).toBe(true);
    }
  });

  test("namespaced uploads, Hugging Face repos, made-up names and odd tags are community", () => {
    for (const m of [
      "eriktonon/qwen3-coder-uncensored:latest", "someone/llama3.3:70b", "hf.co/bartowski/Qwen2.5-Coder-7B-GGUF:Q4_K_M",
      "huggingface.co/org/model", "qwen3-coder-uncensored", "qwen3-coder-uncensored:30b", "my-model:latest",
      "qwen3:8b-abliterated", "llama3.3:70b-uncensored-q4", "dolphin-mixtral:8x7b", "", "  ",
    ]) {
      expect(isCommunityModel(m), m).toBe(true);
    }
    expect(isCuratedModel(null)).toBe(false);
    expect(isCuratedModel(undefined)).toBe(false);
  });

  test("every model EdgeCoder ships in its catalogs is curated", () => {
    for (const m of MODEL_CATALOG) expect(isCuratedModel(m.modelId), m.modelId).toBe(true);
    for (const m of BUILTIN_CLOUD_MODELS) expect(isCuratedModel(m.id), m.id).toBe(true);
  });
});
