import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { catalogEntryForTag, ollamaVersionProblem } from "../../src/model/catalog.js";
import { ollamaServingProblem } from "../../src/model/mlx-models.js";
import { estimateModelBytes, fitModel, knownKvLayout, memoryBudgetBytes } from "../../src/swarm/memory-budget.js";
import { HostMemoryManager, type MemoryOllama } from "../../src/swarm/memory-manager.js";
import { ollamaChat } from "../../src/inference-api/ollama.js";
import { clearReportedCapabilities, recordCapabilities, toolSupport } from "../../src/model/tool-support.js";

/*
 * Muse Glimmer 1.5 through Ollama (official tag muse-glimmer-1.5:30b, Ollama 0.40.25+): the
 * version gate, the memory gate, num_ctx sizing from its sliding-window KV cache, the serving plan,
 * and that its reasoning (Ollama's separate `thinking` field) never reaches the reply.
 */

const TAG = "muse-glimmer-1.5:30b";
const GIB = 1024 ** 3;
/** The official tag's download: Q4_K_S weights 15.69 GB + projector 1.66 GB + draft 1.88 GB. */
const OLLAMA_SIZE = 19.23e9;

describe("Ollama version gate", () => {
  const entry = catalogEntryForTag(TAG);

  it("needs Ollama 0.40.25: older, unknown or garbled versions are refused with an update message", () => {
    expect(ollamaVersionProblem(entry, "0.40.25")).toBeUndefined();
    expect(ollamaVersionProblem(entry, "v0.40.26")).toBeUndefined();
    expect(ollamaVersionProblem(entry, "0.41.0")).toBeUndefined();
    expect(ollamaVersionProblem(entry, "0.40.24")).toBe(`${TAG} needs Ollama 0.40.25 or newer (this machine has 0.40.24): update Ollama to 0.40.25`);
    expect(ollamaVersionProblem(entry, "0.40.21")).toMatch(/update Ollama to 0\.40\.25/);
    expect(ollamaVersionProblem(entry, undefined)).toMatch(/could not read this machine's Ollama version\): update Ollama to 0\.40\.25/);
    expect(ollamaVersionProblem(entry, "dev")).toMatch(/update Ollama/);
  });

  it("models without a minimum are never gated", () => {
    expect(ollamaVersionProblem(catalogEntryForTag("qwen3-coder:30b"), "0.1.0")).toBeUndefined();
    expect(ollamaVersionProblem(undefined, undefined)).toBeUndefined();
  });
});

describe("Ollama memory gate", () => {
  it("32 GB of unified memory or a 24 GB GPU, on Ollama 0.40.25", () => {
    const v = "0.40.25";
    expect(ollamaServingProblem(TAG, { ollamaVersion: v, totalMemBytes: 32 * GIB })).toBeUndefined();
    expect(ollamaServingProblem("muse-glimmer-1.5:latest", { ollamaVersion: v, totalMemBytes: 64 * GIB })).toBeUndefined();
    expect(ollamaServingProblem(TAG, { ollamaVersion: v, totalMemBytes: 24 * GIB })).toMatch(/needs 32 GB of memory or more \(this machine has 24 GB\)/);
    expect(ollamaServingProblem(TAG, { ollamaVersion: v, totalMemBytes: 32 * GIB, vramBytes: 24 * GIB })).toBeUndefined();
    expect(ollamaServingProblem(TAG, { ollamaVersion: v, totalMemBytes: 64 * GIB, vramBytes: 16 * GIB })).toMatch(/needs a GPU with 24 GB or more \(this one has 16 GB\)/);
    // The version is checked first.
    expect(ollamaServingProblem(TAG, { ollamaVersion: "0.40.24", totalMemBytes: 64 * GIB, vramBytes: 48 * GIB })).toMatch(/update Ollama to 0\.40\.25/);
    // Other models: no gate here (the memory budget sizes them).
    expect(ollamaServingProblem("qwen3.5:9b", { ollamaVersion: "0.30.0", totalMemBytes: 8 * GIB })).toBeUndefined();
  });
});

describe("num_ctx from the sliding-window KV layout", () => {
  it("counts 13 full layers and a fixed 2,048-token window on the other 39, not all 52 in full", () => {
    expect(knownKvLayout(TAG)).toMatchObject({ fullAttentionLayers: 13, slidingLayers: 39, slidingWindow: 2048 });
    expect(knownKvLayout("muse-glimmer-1.5:latest")).toBeDefined();
    expect(knownKvLayout("qwen3-coder:30b")).toBeUndefined();
    const e = estimateModelBytes(TAG, { sizeBytes: OLLAMA_SIZE, numCtx: 131_072, slots: 1 });
    expect(e.kvBytes / 1e9).toBeCloseTo(1.827, 3);
    expect(estimateModelBytes(TAG, { sizeBytes: OLLAMA_SIZE, numCtx: 131_072, slots: 2 }).kvBytes).toBe(2 * e.kvBytes);
  });

  it("32 GB Mac: 32K at the default 60% budget, 128K with one slot from 70%; 24 GB GPU: 128K with one slot, 64K with two", () => {
    const mac = (pct: number, slots = 1) => fitModel(TAG, { sizeBytes: OLLAMA_SIZE, budgetBytes: memoryBudgetBytes(32 * GIB, pct), wantContext: 131_072, wantSlots: slots });
    expect(mac(60)).toMatchObject({ fits: true, contextWindow: 32_768, slots: 1 });
    expect(mac(70)).toMatchObject({ fits: true, contextWindow: 131_072, slots: 1 });
    const gpu = (slots: number) => fitModel(TAG, { sizeBytes: OLLAMA_SIZE, budgetBytes: memoryBudgetBytes(64 * GIB, 60, 24 * GIB), wantContext: 131_072, wantSlots: slots });
    expect(gpu(1)).toMatchObject({ fits: true, contextWindow: 131_072, slots: 1 });
    expect(gpu(2)).toMatchObject({ fits: true, contextWindow: 65_536, slots: 2 });
    // A 24 GB Mac: the weights alone pass the budget.
    expect(fitModel(TAG, { sizeBytes: OLLAMA_SIZE, budgetBytes: memoryBudgetBytes(24 * GIB), wantContext: 131_072, wantSlots: 1 }).fits).toBe(false);
  });
});

describe("serving plan on Ollama", () => {
  function managerWith(version: () => string | undefined, logs: string[]) {
    const ollama: MemoryOllama = {
      list: async () => [{ name: TAG, sizeBytes: OLLAMA_SIZE }, { name: "qwen3.5:9b", sizeBytes: 6.6 * GIB }],
      loaded: async () => [],
      unload: async () => undefined,
      version: async () => version(),
    };
    const ram = 64 * GIB;
    return new HostMemoryManager({
      ollama,
      readPressure: () => ({ level: "normal", totalBytes: ram, availableBytes: ram / 2, detail: "test" }),
      budgetBytes: memoryBudgetBytes(ram),
      settings: () => ({ primary: TAG, contextWindow: 32_768, slots: 1, kvSlots: 1 }),
      guardEnabled: true,
      installedTtlMs: 0,
      log: (m) => logs.push(m),
      servingProblem: (model, v) => ollamaServingProblem(model, { ollamaVersion: v, totalMemBytes: ram }),
    });
  }

  it("an older Ollama neither advertises it nor runs it for the owner; 0.40.25 serves it", async () => {
    let version: string | undefined = "0.40.21";
    const logs: string[] = [];
    const m = managerWith(() => version, logs);
    await m.refresh();
    expect(m.advertised([TAG, "qwen3.5:9b"])).toEqual(["qwen3.5:9b"]);
    expect(m.ownerOnlyModels([TAG, "qwen3.5:9b"])).toEqual([]);
    expect(await m.admit(TAG)).toMatchObject({ ok: false });
    expect(await m.admit(TAG, { own: true })).toMatchObject({ ok: false });
    expect(logs.filter((l) => l.includes("update Ollama to 0.40.25"))).toHaveLength(1);
    await m.refresh();
    expect(logs.filter((l) => l.includes("update Ollama to 0.40.25"))).toHaveLength(1); // logged once
    version = "0.40.25";
    await m.refresh();
    expect(m.advertised([TAG, "qwen3.5:9b"])).toContain(TAG);
    const a = await m.admit(TAG);
    expect(a.ok).toBe(true);
    if (a.ok) a.release();
  });

  it("only the blocked model: paused with the update message", async () => {
    const ollama: MemoryOllama = { list: async () => [{ name: TAG, sizeBytes: OLLAMA_SIZE }], loaded: async () => [], unload: async () => undefined, version: async () => "0.40.24" };
    const m = new HostMemoryManager({
      ollama,
      readPressure: () => ({ level: "normal", totalBytes: 64 * GIB, availableBytes: 32 * GIB, detail: "test" }),
      budgetBytes: memoryBudgetBytes(64 * GIB),
      settings: () => ({ primary: TAG, contextWindow: 32_768, slots: 1, kvSlots: 1 }),
      guardEnabled: true,
      servingProblem: (model, v) => ollamaServingProblem(model, { ollamaVersion: v, totalMemBytes: 64 * GIB }),
    });
    await m.refresh();
    expect(m.canPull()).toBe(false);
    expect(m.view().pausedReason).toMatch(/update Ollama to 0\.40\.25/);
  });
});

describe("Ollama /api/chat with Muse Glimmer 1.5", () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    server = undefined;
    clearReportedCapabilities();
  });

  it("sends think:false and never yields Ollama's separate thinking text; tool calls come back structured", async () => {
    const bodies: any[] = [];
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        bodies.push(JSON.parse(raw));
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(JSON.stringify({ message: { role: "assistant", content: "", thinking: "The user wants the file. " } }) + "\n");
        res.write(JSON.stringify({ message: { role: "assistant", content: "", thinking: "Call read_file." } }) + "\n");
        res.write(JSON.stringify({ message: { role: "assistant", content: "", tool_calls: [{ function: { name: "read_file", arguments: { path: "a.ts" } } }] } }) + "\n");
        res.write(JSON.stringify({ message: { role: "assistant", content: "Reading a.ts." } }) + "\n");
        res.end(JSON.stringify({ done: true, done_reason: "stop", prompt_eval_count: 10, eval_count: 5 }) + "\n");
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const pieces = [];
    for await (const p of ollamaChat(url, { model: TAG, messages: [{ role: "user", content: "read a.ts" }], tools: [{ type: "function", function: { name: "read_file", description: "read", parameters: { type: "object", properties: {} } } }] as any, numCtx: 32_768 })) pieces.push(p);
    expect(bodies[0]).toMatchObject({ model: TAG, think: false, options: { num_ctx: 32_768 } });
    const text = pieces.map((p) => ("delta" in p ? p.delta : "")).join("");
    expect(text).toBe("Reading a.ts.");
    expect(text).not.toMatch(/user wants|Call read_file/);
    expect(pieces.find((p) => "toolCalls" in p)).toEqual({ toolCalls: [{ function: { name: "read_file", arguments: { path: "a.ts" } } }] });
  });

  it("counts as tool-capable from the catalog and from Ollama's own capabilities", () => {
    expect(toolSupport(TAG)).toEqual({ tools: true, source: "catalog" });
    recordCapabilities(TAG, ["completion", "vision", "tools", "thinking"]);
    expect(toolSupport(TAG)).toEqual({ tools: true, source: "runtime" });
  });
});

describe("pulls on an Ollama that is too old", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("the inference service's /model/pull refuses with the update message instead of starting a pull", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(String(url));
      if (String(url).endsWith("/api/tags")) return new Response(JSON.stringify({ models: [] }), { status: 200 });
      if (String(url).endsWith("/api/version")) return new Response(JSON.stringify({ version: "0.40.21" }), { status: 200 });
      return new Response("{}", { status: 200 });
    });
    const { pullModel, swapModel } = await import("../../src/model/swap.js");
    const r = await pullModel(TAG);
    expect(r).toMatchObject({ model: TAG, status: "error" });
    expect(r.error).toMatch(/^ollama_too_old: .*update Ollama to 0\.40\.25/);
    const s = await swapModel(TAG, "qwen3.5:9b");
    expect(s).toMatchObject({ status: "error", active: "qwen3.5:9b" });
    expect(s.error).toMatch(/ollama_too_old/);
    expect(calls.some((c) => c.endsWith("/api/pull"))).toBe(false);
    // A model with no minimum does not even ask for the version.
    calls.length = 0;
    await pullModel("qwen3.5:4b");
    expect(calls.some((c) => c.endsWith("/api/version"))).toBe(false);
  });
});
