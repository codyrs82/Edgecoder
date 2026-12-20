// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type {
  ModelSwapResponse,
  ModelStatusResponse,
  ModelListEntry,
} from "../common/types.js";
import type { PullTracker } from "./pull-tracker.js";
import { catalogEntryForTag, ollamaVersionProblem } from "./catalog.js";

const OLLAMA_HOST = process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434";

export interface OllamaTagsResponse {
  models: Array<{
    name: string;
    model: string;
    size: number;
    digest: string;
    details: {
      parameter_size: string;
      quantization_level: string;
    };
    modified_at: string;
  }>;
}

function parseParamSize(sizeStr: string): number {
  const match = sizeStr.match(/([\d.]+)\s*[Bb]/);
  return match ? parseFloat(match[1]) : 0;
}

function paramSizeFromBytes(sizeBytes: number): number {
  return Math.round((sizeBytes / 1e9) * 10) / 10;
}

export async function ollamaTags(): Promise<OllamaTagsResponse> {
  const res = await fetch(`${OLLAMA_HOST}/api/tags`);
  if (!res.ok) throw new Error(`ollama_tags_failed: ${res.status}`);
  return res.json() as Promise<OllamaTagsResponse>;
}

export async function swapModel(
  targetModel: string,
  currentModel: string,
  tracker?: PullTracker,
): Promise<ModelSwapResponse> {
  let tags: OllamaTagsResponse;
  try {
    tags = await ollamaTags();
  } catch {
    return {
      previous: currentModel,
      active: currentModel,
      status: "error",
      paramSize: 0,
      error: "ollama_not_running: Start Ollama with: ollama serve",
    };
  }

  const installed = tags.models.find((m) => m.name === targetModel);
  if (installed) {
    const paramSize = parseParamSize(installed.details.parameter_size)
      || paramSizeFromBytes(installed.size);
    return {
      previous: currentModel,
      active: targetModel,
      status: "ready",
      paramSize,
    };
  }

  // Model not installed — trigger streaming pull (unless this Ollama is too old for it)
  const tooOld = await ollamaTooOldFor(targetModel);
  if (tooOld) return { previous: currentModel, active: currentModel, status: "error", paramSize: 0, error: tooOld };
  tracker?.startPull(targetModel);
  if (!(await beginOllamaPull(targetModel, tracker))) {
    return {
      previous: currentModel,
      active: currentModel,
      status: "error",
      paramSize: 0,
      error: "pull_failed",
    };
  }

  return {
    previous: currentModel,
    active: currentModel,
    status: "pulling",
    paramSize: 0,
    progress: 0,
  };
}

/**
 * Why this machine's Ollama cannot pull `model`: the catalog names a newer minimum Ollama
 * (minOllamaVersion; Muse Glimmer 1.5 needs 0.40.25) than /api/version reports. Undefined when the
 * model names no minimum, or this Ollama is new enough.
 */
export async function ollamaTooOldFor(model: string): Promise<string | undefined> {
  const entry = catalogEntryForTag(model);
  if (!entry?.minOllamaVersion) return undefined;
  let version: string | undefined;
  try {
    const res = await fetch(`${OLLAMA_HOST}/api/version`);
    if (res.ok) version = ((await res.json()) as { version?: string }).version;
  } catch {
    // unknown: counted as too old
  }
  const problem = ollamaVersionProblem(entry, version);
  return problem ? `ollama_too_old: ${problem}` : undefined;
}

/**
 * Start Ollama's streaming /api/pull and feed progress to the tracker in the background.
 * Shared by swapModel and pullModel. Resolves false (tracker marked failed) if the pull
 * request itself fails.
 */
async function beginOllamaPull(model: string, tracker?: PullTracker): Promise<boolean> {
  try {
    const res = await fetch(`${OLLAMA_HOST}/api/pull`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: model, stream: true }),
    });
    if (!res.ok || !res.body) {
      tracker?.failPull("pull_request_failed");
      return false;
    }
    // Process streaming NDJSON in background — don't block the response
    processStreamingPull(res.body, tracker).catch(() => tracker?.failPull("stream_read_error"));
    return true;
  } catch {
    tracker?.failPull("pull_fetch_error");
    return false;
  }
}

/**
 * #37: start downloading a model without switching to it (POST /model/pull). The caller must
 * already hold the tracker (PullTracker.tryStart); it is released here on "ready", and marked
 * failed on errors.
 */
export async function pullModel(
  model: string,
  tracker?: PullTracker,
): Promise<{ model: string; status: "ready" | "pulling" | "error"; error?: string }> {
  let tags: OllamaTagsResponse;
  try {
    tags = await ollamaTags();
  } catch {
    tracker?.failPull("ollama_not_running");
    return { model, status: "error", error: "ollama_not_running: Start Ollama with: ollama serve" };
  }
  if (tags.models.some((m) => m.name === model)) {
    tracker?.completePull();
    return { model, status: "ready" };
  }
  const tooOld = await ollamaTooOldFor(model);
  if (tooOld) {
    tracker?.failPull(tooOld);
    return { model, status: "error", error: tooOld };
  }
  if (!(await beginOllamaPull(model, tracker))) return { model, status: "error", error: "pull_failed" };
  return { model, status: "pulling" };
}

async function processStreamingPull(
  body: ReadableStream<Uint8Array>,
  tracker?: PullTracker,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as {
            status?: string;
            completed?: number;
            total?: number;
            error?: string;
          };
          if (parsed.error) {
            tracker?.failPull(parsed.error);
            return;
          }
          if (parsed.status) {
            tracker?.updateProgress(
              parsed.status,
              parsed.completed ?? 0,
              parsed.total ?? 0,
            );
          }
        } catch {
          // skip malformed JSON
        }
      }
    }
    tracker?.completePull();
  } catch {
    tracker?.failPull("stream_interrupted");
  }
}

export async function getModelStatus(
  activeModel: string,
): Promise<ModelStatusResponse> {
  try {
    const tags = await ollamaTags();
    const found = tags.models.find((m) => m.name === activeModel);
    if (!found) {
      return {
        model: activeModel,
        paramSize: 0,
        status: "no_model",
        ollamaHealthy: true,
      };
    }
    const paramSize = parseParamSize(found.details.parameter_size)
      || paramSizeFromBytes(found.size);
    return {
      model: activeModel,
      paramSize,
      status: "ready",
      ollamaHealthy: true,
    };
  } catch {
    return {
      model: activeModel,
      paramSize: 0,
      status: "error",
      ollamaHealthy: false,
    };
  }
}

export async function listModels(
  activeModel: string,
): Promise<ModelListEntry[]> {
  let tags: OllamaTagsResponse;
  try {
    tags = await ollamaTags();
  } catch {
    return [];
  }

  // If configured activeModel isn't among installed tags, resolve to the best match
  const names = tags.models.map((m) => m.name);
  const base = activeModel.split(":")[0];
  const exactMatch = names.includes(activeModel);
  const latestMatch = !exactMatch && names.find((n) => n === `${base}:latest`);
  const prefixMatch = !exactMatch && !latestMatch && names.find((n) => n.startsWith(base + ":"));
  const resolvedActive = exactMatch ? activeModel : (latestMatch ?? prefixMatch ?? names[0] ?? activeModel);

  return tags.models.map((m) => ({
    modelId: m.name,
    paramSize: parseParamSize(m.details.parameter_size)
      || paramSizeFromBytes(m.size),
    quantization: m.details.quantization_level,
    installed: true,
    active: m.name === resolvedActive,
    source: "ollama" as const,
  }));
}
