import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { PROMPT_CACHE_KEY_RE, cleanCacheKey, promptCacheKey } from "../../src/common/prompt-cache-key.js";
import { streamNetworkCompletion, type NetworkDeps, type Transport } from "../../src/apps/ide/network-inference.js";
import { networkBackend, networkCacheKey } from "../../src/inference-api/backends.js";
import { backendChat } from "../../src/apps/ide/agent-loop.js";
import { hostedBackend } from "../../src/apps/ide/hosted-backend.js";
import { openAiEngineChat, prefixCachingFromMetrics } from "../../src/inference-api/openai-engine.js";
import { runInferenceSubtask } from "../../src/swarm/inference-runner.js";
import type { ChatRequest } from "../../src/inference-api/types.js";
import type { Subtask } from "../../src/common/types.js";
import { startFakeEngine, type FakeEngine } from "../helpers/fake-openai-engine.js";

/*
 * Prompt cache affinity, caller and host side (docs/prompt-cache-affinity.md): callers send one
 * opaque key per conversation with every network call; the key says nothing about the
 * conversation; engines report the prefix they reused (measured, never priced).
 */

describe("prompt cache keys", () => {
  it("are stable per conversation, differ by scope, id and secret, and never contain the id", () => {
    const a = promptCacheKey("session-lead", "3f1c-session", "secret-1")!;
    expect(a).toMatch(PROMPT_CACHE_KEY_RE);
    expect(a).toHaveLength(32);
    expect(promptCacheKey("session-lead", "3f1c-session", "secret-1")).toBe(a);
    expect(promptCacheKey("session-worker", "3f1c-session", "secret-1")).not.toBe(a);
    expect(promptCacheKey("session-lead", "other", "secret-1")).not.toBe(a);
    expect(promptCacheKey("session-lead", "3f1c-session", "secret-2")).not.toBe(a);
    expect(a).not.toContain("3f1c");
    expect(promptCacheKey("x", "")).toBeUndefined();
    expect(promptCacheKey("x", undefined)).toBeUndefined();
    // Without a configured secret the process's own random one is used: stable within the process.
    expect(promptCacheKey("x", "id")).toBe(promptCacheKey("x", "id"));
  });

  it("are kept only in the expected shape", () => {
    expect(cleanCacheKey("abcdefghijklmnop")).toBe("abcdefghijklmnop");
    expect(cleanCacheKey("short")).toBeUndefined();
    expect(cleanCacheKey("has spaces and / slashes ok?")).toBeUndefined();
    expect(cleanCacheKey(42)).toBeUndefined();
  });

  it("network calls: the request's key, else the target's, else one from the client's session id, per account", () => {
    const deps = { agentId: "acct-1" };
    expect(networkCacheKey(deps, { cacheKey: "target-key-0000000" }, { cacheKey: "request-key-000000" })).toBe("request-key-000000");
    expect(networkCacheKey(deps, { cacheKey: "target-key-0000000" }, {})).toBe("target-key-0000000");
    const fromHint = networkCacheKey(deps, {}, { hints: { sessionId: "abc" } });
    expect(fromHint).toBe(promptCacheKey("api:acct-1", "abc"));
    // Two accounts' clients that both say "abc" do not share a key.
    expect(networkCacheKey({ agentId: "acct-2" }, {}, { hints: { sessionId: "abc" } })).not.toBe(fromHint);
    expect(networkCacheKey(deps, {}, {})).toBeUndefined();
  });
});

describe("the key on the way to the coordinator", () => {
  const capture = () => {
    const submits: Array<Record<string, unknown>> = [];
    const transport: Transport = async (_m, path, body) => {
      if (path === "/inference/submit") {
        submits.push(body as Record<string, unknown>);
        return { status: 200, json: { taskId: (body as { taskId: string }).taskId, subtaskId: "st-1", reservedCSats: 1 } };
      }
      return { status: 200, json: { chunks: ["ok"], next: 1, done: true, creditsSpent: 0.01 } };
    };
    const deps: NetworkDeps = { forwarder: "http://unused", token: () => "t", agentId: "acct-1", transport };
    return { submits, deps };
  };
  const drain = async (it: AsyncIterable<unknown>) => {
    for await (const _ of it) void _;
  };

  it("streamNetworkCompletion sends it; with a key, Auto's raw session id stays home", async () => {
    const { submits, deps } = capture();
    const key = promptCacheKey("t", "conv-1")!;
    await drain(streamNetworkCompletion(deps, { model: "qwen:7b", computeClass: "any", messages: [{ role: "user", content: "hi" }], cacheKey: key }));
    await drain(streamNetworkCompletion(deps, { model: "auto", computeClass: "any", messages: [{ role: "user", content: "hi" }], routing: { job: "chat", sessionId: "raw-session" }, cacheKey: key }));
    await drain(streamNetworkCompletion(deps, { model: "auto", computeClass: "any", messages: [{ role: "user", content: "hi" }], routing: { job: "chat", sessionId: "raw-session" } }));
    await drain(streamNetworkCompletion(deps, { model: "qwen:7b", computeClass: "any", messages: [{ role: "user", content: "hi" }], cacheKey: "bad key!" }));
    expect(submits[0].cacheKey).toBe(key);
    expect(submits[1]).toMatchObject({ cacheKey: key, routing: { job: "chat" } });
    expect((submits[1].routing as Record<string, unknown>).sessionId).toBeUndefined();
    // No key: as before.
    expect(submits[2].cacheKey).toBeUndefined();
    expect(submits[2].routing).toMatchObject({ sessionId: "raw-session" });
    expect(submits[3].cacheKey).toBeUndefined();
  });

  it("an agent loop's every call carries its conversation's key, through networkBackend", async () => {
    const { submits, deps } = capture();
    const key = promptCacheKey("session-lead", "s-1")!;
    const chat = backendChat(networkBackend(deps, { model: "qwen:7b", computeClass: "any" }), undefined, undefined, { cacheKey: key });
    await chat({ messages: [{ role: "user", content: "one" }] });
    await chat({ messages: [{ role: "user", content: "one" }, { role: "assistant", content: "ok" }, { role: "user", content: "two" }] });
    expect(submits.map((s) => s.cacheKey)).toEqual([key, key]);
  });

  it("an API client's session id becomes a key (OpenAI-compatible clients via hints)", async () => {
    const { submits, deps } = capture();
    const req: ChatRequest = { messages: [{ role: "user", content: "hi" }], hints: { sessionId: "client-session" } };
    await drain(networkBackend(deps, { model: "qwen:7b", computeClass: "any" })(req));
    expect(submits[0].cacheKey).toBe(promptCacheKey("api:acct-1", "client-session"));
  });

  it("the hosted endpoint gets it as the session id (it makes its own key from it)", async () => {
    let body: { edgecoder?: Record<string, unknown> } = {};
    const server: Server = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        body = JSON.parse(raw);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as { port: number }).port;
      const key = promptCacheKey("session-lead", "s-2")!;
      await drain(hostedBackend({ baseUrl: `http://127.0.0.1:${port}`, apiKey: () => "eck_test" }, "network/qwen:7b")({ messages: [{ role: "user", content: "hi" }], cacheKey: key }));
      expect(body.edgecoder).toEqual({ sessionId: key });
    } finally {
      server.close();
    }
  });
});

describe("engines report the prefix they reused (measured, never priced)", () => {
  let fake: FakeEngine | undefined;
  afterEach(async () => {
    await fake?.close();
    fake = undefined;
  });

  it("vLLM's cached_tokens comes back as promptCacheTokens, and the agent sends it with the last piece", async () => {
    fake = await startFakeEngine({ flavor: "vllm", models: [{ id: "m" }], reply: () => ({ pieces: ["ok"], usage: { prompt_tokens: 2_400, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 2_352 } } as never }) });
    const engine = { preset: "vllm" as const, url: fake.url };
    const pieces = [];
    for await (const p of openAiEngineChat(engine, { model: "m", messages: [{ role: "user", content: "hi" }] })) pieces.push(p);
    expect(pieces.at(-1)).toMatchObject({ promptTokens: 2_400, promptCacheTokens: 2_352 });
    // Not the priced field: cachedPromptTokens is a cloud provider's billed cache count.
    expect((pieces.at(-1) as Record<string, unknown>).cachedPromptTokens).toBeUndefined();

    const posted: Array<Record<string, unknown>> = [];
    const st = { id: "s1", taskId: "t1", kind: "inference", language: "python", timeoutMs: 30_000, snapshotRef: "inference", requestedModel: "qwen3-coder:30b", input: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }), projectMeta: { projectId: "inference", resourceClass: "gpu", priority: 50 } } as unknown as Subtask;
    const r = await runInferenceSubtask(st, { agentId: "a1", ollamaHost: "http://127.0.0.1:9", contextWindow: 65_536, post: async (_p, b) => { posted.push(b as Record<string, unknown>); return {}; }, chat: (_m, req, signal, t) => openAiEngineChat(engine, { model: "m", ...req }, signal, t) });
    expect(r.ok).toBe(true);
    expect(posted.at(-1)).toMatchObject({ done: true, promptTokens: 2_400, promptCacheTokens: 2_352 });
    expect(posted.at(-1)?.cachedPromptTokens).toBeUndefined();
  });

  it("vLLM's /metrics says whether automatic prefix caching is on", () => {
    expect(prefixCachingFromMetrics('vllm:cache_config_info{block_size="16",enable_prefix_caching="True",num_gpu_blocks="100"} 1.0')).toBe(true);
    expect(prefixCachingFromMetrics('vllm:cache_config_info{block_size="16",enable_prefix_caching="False"} 1.0')).toBe(false);
    expect(prefixCachingFromMetrics('vllm:cache_config_info{block_size="16"} 1.0')).toBeUndefined();
    expect(prefixCachingFromMetrics("")).toBeUndefined();
  });
});
