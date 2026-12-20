import { describe, expect, it } from "vitest";
import { catalogEntryForTag, MODEL_CATALOG, ollamaInstallable, paramSizeBillions, defaultModelForMemory } from "../../src/model/catalog.js";
import { catalogTagForEngineModel, normalizeEngineModelName } from "../../src/model/engine-models.js";
import {
  bitsPerWeightOf,
  kvCacheBytes,
  localEngineModelSpec,
  mlxContextWindow,
  mlxLmVersionFromFingerprint,
  mlxServingProblem,
  versionAtLeast,
  weightsBytesOf
} from "../../src/model/mlx-models.js";
import { paramsB } from "../../src/inference-api/auto-route.js";
import { tokenPriceUsdPerM } from "../../src/economy/job-pricing.js";
import { modalityMultiplier } from "../../src/economy/compute-classes.js";
import { isCuratedModel } from "../../src/common/model-curation.js";
import { toolSupport } from "../../src/model/tool-support.js";
import { pickModel } from "../../src/install/plan.js";
import { resolveAllowlist } from "../../src/model/remote-control/policy.js";

/*
 * Muse Glimmer 1.5 on MLX (src/model/mlx-models.ts): the catalog tag, the repo ids that map to it,
 * the KV-cache math behind the context window, and the mlx-lm / memory gate.
 */

const TAG = "muse-glimmer-1.5:30b";
const REPO = "Duckets/Muse-Glimmer-1.5-30B-MLX-4bit";
const GIB = 1024 ** 3;
const spec = localEngineModelSpec(TAG)!;

describe("catalog entry", () => {
  it("is listed with its size, memory floor, context and capabilities, on Ollama (0.40.25+) and MLX", () => {
    expect(catalogEntryForTag(TAG)).toMatchObject({ paramSize: "30B", diskSize: "19 GB", minMemoryGb: 32, contextTokens: 1_048_576, license: "Apache-2.0", engines: ["ollama", "mlx"], minOllamaVersion: "0.40.25" });
    expect(catalogEntryForTag(TAG)?.capabilities).toEqual(["tools", "thinking", "vision"]);
    expect(ollamaInstallable(catalogEntryForTag(TAG)!)).toBe(true);
    // The official :latest tag is the same manifest.
    expect(catalogEntryForTag("muse-glimmer-1.5:latest")?.modelId).toBe(TAG);
    // 1.0 is another model, not this entry.
    expect(catalogEntryForTag("muse-glimmer:latest")).toBeUndefined();
  });

  it("prices like the other ~30B dense models (same band and modality as qwen3.5:27b)", () => {
    expect(paramsB(TAG)).toBe(30);
    expect(paramSizeBillions(TAG)).toBe(30);
    expect(tokenPriceUsdPerM(paramsB(TAG))).toEqual(tokenPriceUsdPerM(paramsB("qwen3.5:27b")));
    expect(tokenPriceUsdPerM(paramsB(TAG))).toEqual(tokenPriceUsdPerM(paramsB("qwen2.5-coder:32b")));
    expect(modalityMultiplier(catalogEntryForTag(TAG)?.capabilities)).toBe(modalityMultiplier(catalogEntryForTag("qwen3.5:27b")?.capabilities));
  });

  it("is curated, calls tools, is in the remote-control allowlist, and never becomes the default", () => {
    expect(isCuratedModel(TAG)).toBe(true);
    expect(toolSupport(TAG).tools).toBe(true);
    for (const gb of [32, 36, 48, 64, 128]) {
      expect(defaultModelForMemory(gb)).not.toBe(TAG);
      expect(pickModel(gb)).not.toBe(TAG);
    }
    expect(defaultModelForMemory(32)).toBe("qwen3-coder:30b");
    expect(resolveAllowlist(undefined).models.has(TAG)).toBe(true);
  });
});

describe("served ids that map to muse-glimmer-1.5:30b", () => {
  it("4-bit and other plain builds of 1.5, and a local mlx_lm.convert folder", () => {
    for (const id of [REPO, "mlx-community/Muse-Glimmer-1.5-30B-4bit", "mlx-community/Muse-Glimmer-1.5-30B-8bit", "meta-models/Muse-Glimmer-1.5-30B", "meta-models/Muse-Glimmer-1.5-30B-INT4", "/Users/me/models/Muse-Glimmer-1.5-30B-4bit"]) {
      expect(catalogTagForEngineModel(id), id).toBe(TAG);
    }
    expect(normalizeEngineModelName(REPO)).toBe("muse-glimmer-1.5-30b");
  });

  it("not 1.0, not fine-tunes, not the speculative-decoding draft", () => {
    for (const id of ["mlx-community/Muse-Glimmer-30B-4bit", "meta-models/Muse-Glimmer-30B", "OpenUncensored/Muse-Glimmer-1.5-30B-Uncensored", "kaisers/Muse-Glimmer-1.5-30B-DFlash2-MLX-4bit"]) {
      expect(catalogTagForEngineModel(id), id).toBeUndefined();
    }
  });
});

describe("KV cache and context window", () => {
  it("13 full layers cache every token (13,312 B), 39 sliding layers at most 2,048", () => {
    expect(kvCacheBytes(spec.kv, 1) - kvCacheBytes(spec.kv, 0)).toBe(39 * 1024 + 13 * 1024);
    expect(kvCacheBytes(spec.kv, 131_072)).toBe(131_072 * 13_312 + 39 * 2048 * 1024);
    expect(kvCacheBytes(spec.kv, 131_072) / 1e9).toBeCloseTo(1.827, 3);
    // Past the window only the full layers grow.
    expect(kvCacheBytes(spec.kv, 4096) - kvCacheBytes(spec.kv, 2048)).toBe(2048 * 13_312);
  });

  it("bits per weight from the served id; weights scale from the 4-bit build", () => {
    expect(bitsPerWeightOf(REPO)).toBe(4.5);
    expect(bitsPerWeightOf("x/Muse-Glimmer-1.5-30B-8bit")).toBe(8.5);
    expect(bitsPerWeightOf("x/Muse-Glimmer-1.5-30B-MLX-5.6bpw-Select")).toBe(5.6);
    expect(bitsPerWeightOf("x/Muse-Glimmer-1.5-30B-bf16")).toBe(16);
    expect(bitsPerWeightOf("x/Muse-Glimmer-1.5-30B-mxfp8")).toBe(8.25);
    expect(bitsPerWeightOf("meta-models/Muse-Glimmer-1.5-30B-INT4")).toBe(4.5);
    expect(weightsBytesOf(spec, REPO)).toBe(15.67e9);
  });

  it("32 GB: 128K with one slot, 64K with two; 48 GB: 128K with two; 24 GB: nothing fits", () => {
    expect(mlxContextWindow(spec, REPO, 32 * GIB, 1)).toBe(131_072);
    expect(mlxContextWindow(spec, REPO, 32 * GIB, 2)).toBe(65_536);
    expect(mlxContextWindow(spec, REPO, 36 * GIB, 2)).toBe(65_536);
    expect(mlxContextWindow(spec, REPO, 48 * GIB, 2)).toBe(131_072);
    expect(mlxContextWindow(spec, REPO, 24 * GIB, 1)).toBeUndefined();
    // An 8-bit build (29.6 GB) needs a bigger Mac.
    expect(mlxContextWindow(spec, "x/Muse-Glimmer-1.5-30B-8bit", 32 * GIB, 1)).toBeUndefined();
    expect(mlxContextWindow(spec, "x/Muse-Glimmer-1.5-30B-8bit", 64 * GIB, 1)).toBe(131_072);
  });
});

describe("mlx-lm version and memory gate", () => {
  it("reads the version from system_fingerprint and compares dotted versions", () => {
    expect(mlxLmVersionFromFingerprint("0.32.2-0.31.1-macOS-26.2-arm64-arm-64bit-applegpu_g15s")).toBe("0.32.2");
    expect(mlxLmVersionFromFingerprint("fp_abc")).toBeUndefined();
    expect(mlxLmVersionFromFingerprint(undefined)).toBeUndefined();
    expect(versionAtLeast("0.32.2", "0.32.0")).toBe(true);
    expect(versionAtLeast("0.32.0", "0.32.0")).toBe(true);
    expect(versionAtLeast("0.32.0", "0.32.1")).toBe(false);
    expect(versionAtLeast("0.31.3", "0.32.0")).toBe(false);
    expect(versionAtLeast("1.0.0", "0.32.0")).toBe(true);
  });

  it("serves on a 32 GB Mac with mlx-lm 0.32+, says why not otherwise", () => {
    expect(mlxServingProblem(TAG, REPO, { totalMemBytes: 32 * GIB, mlxLmVersion: "0.32.2" })).toBeUndefined();
    expect(mlxServingProblem(TAG, REPO, { totalMemBytes: 32 * GIB, mlxLmVersion: "0.31.3" })).toMatch(/mlx-lm 0\.31\.3 cannot load muse-glimmer-1\.5:30b: upgrade to 0\.32\.1/);
    // 0.32.0 loads it but has no ATEM tool parser: tool calls would be lost.
    expect(mlxServingProblem(TAG, REPO, { totalMemBytes: 32 * GIB, mlxLmVersion: "0.32.0" })).toMatch(/upgrade to 0\.32\.1/);
    expect(mlxServingProblem(TAG, REPO, { totalMemBytes: 32 * GIB })).toMatch(/could not read mlx_lm\.server's version/);
    expect(mlxServingProblem(TAG, REPO, { totalMemBytes: 24 * GIB, mlxLmVersion: "0.32.2" })).toMatch(/needs a Mac with 32 GB or more \(this one has 24 GB\)/);
    expect(mlxServingProblem(TAG, "x/Muse-Glimmer-1.5-30B-8bit", { totalMemBytes: 32 * GIB, mlxLmVersion: "0.32.2" })).toMatch(/does not fit in 32 GB with an 8K context; serve the 4-bit build/);
    // Models without a spec are not gated here.
    expect(mlxServingProblem("qwen3-coder:30b", "mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit", { totalMemBytes: 16 * GIB })).toBeUndefined();
  });
});
