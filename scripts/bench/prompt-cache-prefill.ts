// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Prompt cache bench (docs/prompt-cache-affinity.md): what a conversation's next turn costs to
 * prefill on the host that ran its previous turn, against a host that has to read it all.
 *
 *   npx tsx scripts/bench/prompt-cache-prefill.ts [model]
 *
 * Talks to a local Ollama (OLLAMA_HOST, default http://127.0.0.1:11434) through the agent's own
 * ollamaChat, with a coding-session-shaped prompt (~2.5k tokens of system prompt, tools and repo
 * context, then turns). Uses the model named, else one already loaded (with its loaded context
 * size, so nothing is reloaded), else skips. Nothing leaves this machine.
 *
 *   turn 1        cold: a fresh prefix (a random marker at its start), read in full
 *   turn 2        same conversation, one more turn: the prefix comes from the cache
 *   other host    turn 2's prompt with its first bytes changed: what a host without the cache reads
 */

import { randomUUID } from "node:crypto";
import { request } from "undici";
import { ollamaChat } from "../../src/inference-api/ollama.js";
import type { ChatMessage, ToolSpec } from "../../src/inference-api/types.js";

const host = (process.env.OLLAMA_HOST || "http://127.0.0.1:11434").replace(/\/+$/, "");

async function json<T>(path: string): Promise<T | null> {
  try {
    const res = await request(`${host}${path}`, { method: "GET", headersTimeout: 3_000, bodyTimeout: 3_000 });
    if (res.statusCode !== 200) {
      await res.body.text();
      return null;
    }
    return (await res.body.json()) as T;
  } catch {
    return null;
  }
}

function sessionPrompt(marker: string): { system: string; tools: ToolSpec[] } {
  const files = Array.from({ length: 40 }, (_, i) => `src/module-${i}/index.ts: exports handler${i}(req, ctx) and Config${i} { retries: number; timeoutMs: number; label: string }`);
  const rules = Array.from({ length: 30 }, (_, i) => `${i + 1}. Rule ${i + 1}: read a file before editing it, keep changes small, run the tests for the module you touched, and report what changed and why.`);
  const system = [`[session ${marker}]`, "You are a coding agent working in the user's repository.", "## Repository map", ...files, "## Rules", ...rules, "## Style", "Prefer small functions. Name things plainly. Never invent APIs; read the code first."].join("\n");
  const tools: ToolSpec[] = ["read_file", "edit_file", "write_file", "search_files", "list_files", "run_shell", "git_status", "git_diff"].map((name) => ({
    type: "function",
    function: { name, description: `${name.replace(/_/g, " ")} in the project (paths relative to the project root).`, parameters: { type: "object", properties: { path: { type: "string", description: "Project-relative path." }, query: { type: "string", description: "What to look for." } }, required: [] } },
  }));
  return { system, tools };
}

async function call(model: string, numCtx: number, messages: ChatMessage[], tools: ToolSpec[]): Promise<{ text: string; promptTokens?: number; promptMs?: number; loadMs?: number; wallMs: number }> {
  const t0 = Date.now();
  let text = "";
  let end: { promptTokens?: number; promptMs?: number; loadMs?: number } = {};
  for await (const p of ollamaChat(host, { model, messages, tools, maxTokens: 24, temperature: 0, numCtx }, undefined, 600_000)) {
    if ("delta" in p) text += p.delta;
    else if ("doneReason" in p) end = p;
  }
  return { text, ...end, wallMs: Date.now() - t0 };
}

async function main() {
  const ps = await json<{ models?: Array<{ name: string; context_length?: number }> }>("/api/ps");
  if (!ps) {
    console.log(`skipped: no Ollama at ${host}`);
    return;
  }
  const wanted = process.argv[2] || process.env.BENCH_MODEL;
  const loaded = ps.models ?? [];
  const pick = wanted ? loaded.find((m) => m.name === wanted) ?? { name: wanted } : loaded[0];
  if (!pick) {
    console.log("skipped: no model loaded in Ollama (name one: npx tsx scripts/bench/prompt-cache-prefill.ts <model>)");
    return;
  }
  const numCtx = (pick as { context_length?: number }).context_length || 8_192;
  const model = pick.name;
  const { system, tools } = sessionPrompt(randomUUID());
  const turn1: ChatMessage[] = [{ role: "system", content: system }, { role: "user", content: "Where is the retry logic for module 7, and what would you change first?" }];
  const r1 = await call(model, numCtx, turn1, tools);
  const turn2: ChatMessage[] = [...turn1, { role: "assistant", content: r1.text || "I would read src/module-7/index.ts first." }, { role: "user", content: "Good. Now do the same for module 12." }];
  const r2 = await call(model, numCtx, turn2, tools);
  const other: ChatMessage[] = [{ role: "system", content: system.replace(/^\[session [^\]]+\]/, `[session ${randomUUID()}]`) }, ...turn2.slice(1)];
  const r3 = await call(model, numCtx, other, tools);
  const row = (name: string, r: Awaited<ReturnType<typeof call>>) => ({ call: name, promptTokens: r.promptTokens ?? null, prefillMs: r.promptMs ?? null, loadMs: r.loadMs ?? 0, wallMs: r.wallMs });
  console.log(`model ${model}, num_ctx ${numCtx}, ${host}`);
  console.table([row("turn 1 (cold)", r1), row("turn 2 (same host: cached prefix)", r2), row("turn 2 on another host (no cache)", r3)]);
  if (r2.promptMs !== undefined && r3.promptMs !== undefined && r2.promptMs > 0) console.log(`turn 2 prefill: ${r2.promptMs} ms from the cache vs ${r3.promptMs} ms without it (${(r3.promptMs / r2.promptMs).toFixed(1)}x)`);
  if ((r1.loadMs ?? 0) > 1_000) console.log("note: turn 1 included a model load; run again for steady numbers");
}

main().catch((err) => {
  console.error(`bench failed: ${(err as Error).message}`);
  process.exitCode = 1;
});
