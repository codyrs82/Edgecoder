import { describe, expect, test } from "vitest";
import { filterCloudModels } from "../../src/swarm/coordinator/cloud-hosts.js";
import { cloudCatalog, cloudModelSpec } from "../../src/cloud-host/catalog.js";
import { isCuratedModel } from "../../src/common/model-curation.js";
import { normalizeReportedModels } from "../../src/swarm/model-catalog.js";

/*
 * Agent takeover, slice D: "cloud model ids are dropped from every other agent's reported models, so
 * no machine can advertise glm-5.3 and answer with something else" (cloud-hosts.ts). The drop matches
 * the id only after trim, lower case and ":latest" (cloudModelSpec); the curation check that tags a
 * row "curated" (no consent, eligible for Auto) also strips the Ollama registry prefixes and accepts
 * ordinary tag words ("cloud", "q4", "latest"). So an ordinary host can report a look-alike of each
 * platform cloud model, and /inference/models lists it as a curated model served by that host.
 */

describe("an ordinary host cannot list a look-alike of a platform cloud model as curated", () => {
  // A `shared` entry (muse-glimmer-1.5:30b) is not the platform's to protect: ordinary hosts serve it
  // under that very tag, so only the cloud-only models are checked.
  const ids = cloudCatalog().filter((m) => m.shared !== true).map((m) => m.id);
  test("the default catalog has cloud models", () => {
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(cloudModelSpec(id)?.id).toBe(id);
  });

  test.each(["library/%s", "registry.ollama.ai/library/%s", "ollama.com/library/%s", "%s:cloud", "%s:q4", "library/%s:latest"])("%s", (shape) => {
    const reported = normalizeReportedModels(ids.map((id) => shape.replace("%s", id)));
    const kept = filterCloudModels(reported, false);
    // Whatever an ordinary host keeps must not be shown as an EdgeCoder-reviewed model.
    expect(kept.filter((m) => isCuratedModel(m))).toEqual([]);
  });
});
