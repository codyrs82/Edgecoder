import { afterEach, describe, expect, it } from "vitest";
import { CloudApiError, probeKey, reasoningChat, remoteChat, type RemoteBackendConfig } from "../../src/cloud-host/backend.js";
import { CloudHost, PROVIDER_DEFAULTS, cloudHostConfigFromEnv } from "../../src/cloud-host/host.js";
import { BUILTIN_CLOUD_MODELS, cloudModelLookAlike, cloudModelSpec, configureCloudCatalog, exclusiveCloudModelSpec, isExclusiveCloudModel, parseCloudCatalog, parseCloudModelSpec } from "../../src/cloud-host/catalog.js";
import { configureCloudPricing, costPlusPrice, DEFAULT_CLOUD_MARGIN_PCT, effectiveCloudMargin, modelTokenPrice } from "../../src/economy/cloud-pricing.js";
import { inferenceCostMsat, inferenceReserveMsat, tokenPriceUsdPerM } from "../../src/economy/job-pricing.js";
import { filterCloudModels } from "../../src/swarm/coordinator/cloud-hosts.js";
import { DEFAULT_BEST_FIT_CONFIG, bestFit, type NetworkView } from "../../src/swarm/coordinator/best-fit.js";
import { describeJob } from "../../src/inference-api/job-descriptor.js";
import type { OllamaPiece } from "../../src/inference-api/ollama.js";
import { SIMPLE_QA } from "../helpers/job-fixtures.js";
import { agent } from "../swarm/helpers/best-fit-network.js";
import { startFakeProvider, streamReply, type FakeProvider } from "./fake-provider.js";

/*
 * OpenRouter as a second cloud-host provider (CLOUD_HOST_PROVIDER=openrouter), against a fake
 * OpenAI-compatible server (no network, no key): its attribution headers, request shape, streamed
 * text / reasoning / tool calls, its billed cost (usage.cost) in the spend guard, errors mid-stream,
 * and the key probe at /key. Then muse-glimmer-1.5:30b, the shared catalog entry it serves: local
 * hosts keep serving the same tag, and its price is the higher of the 30B band and cost plus margin.
 */

const KEY = "sk-or-v1-test-0123456789abcdef";
const MUSE = "muse-glimmer-1.5:30b";
let fake: FakeProvider | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
  configureCloudCatalog(undefined);
  configureCloudPricing({ marginPct: DEFAULT_CLOUD_MARGIN_PCT, feeBps: 500 });
});

function orCfg(url: string, extra: Partial<RemoteBackendConfig> = {}): RemoteBackendConfig {
  const c = cloudHostConfigFromEnv({ CLOUD_HOST_PROVIDER: "openrouter", CLOUD_HOST_API_KEY: KEY });
  return { label: c.label, baseUrl: url, apiKey: KEY, maxRetries: 0, sleep: async () => undefined, dialect: c.dialect, headers: c.headers, probePath: c.probePath, ...extra };
}

async function collect(gen: AsyncGenerator<OllamaPiece>): Promise<OllamaPiece[]> {
  const out: OllamaPiece[] = [];
  for await (const p of gen) out.push(p);
  return out;
}

const req = { model: "meta/muse-glimmer-1.5", messages: [{ role: "user" as const, content: "hi" }], maxTokens: 100 };

describe("OpenRouter configuration", () => {
  it("CLOUD_HOST_PROVIDER=openrouter: OpenRouter's base URL, its headers and key probe, and its catalog models only", () => {
    const cfg = cloudHostConfigFromEnv({ CLOUD_HOST_PROVIDER: "OpenRouter", CLOUD_HOST_API_KEY: KEY });
    expect(cfg).toMatchObject({ provider: "openrouter", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", dialect: "openrouter", probePath: "/key", models: [MUSE] });
    expect(cfg.headers).toEqual({ "HTTP-Referer": "https://edgecoder.io", "X-Title": "EdgeCoder" });
    expect(PROVIDER_DEFAULTS.openrouter.baseUrl).toBe("https://openrouter.ai/api/v1");
    // A self-hosted network names its own site.
    expect(cloudHostConfigFromEnv({ CLOUD_HOST_PROVIDER: "openrouter", CLOUD_HOST_API_KEY: KEY, PORTAL_URL: "https://example.org/portal" }).headers?.["HTTP-Referer"]).toBe("https://example.org");
    // The default stays Fireworks, without the OpenRouter model.
    expect(cloudHostConfigFromEnv({ CLOUD_HOST_API_KEY: KEY }).models).toEqual(["glm-5.3", "deepseek-v4.1-flash", "glm-5.3-flash"]);
    expect(() => cloudHostConfigFromEnv({ CLOUD_HOST_API_KEY: KEY, CLOUD_HOST_MODELS: "glm-5.3", CLOUD_HOST_PROVIDER: "openrouter" })).toThrow(/not a OpenRouter model/);
    expect(() => cloudHostConfigFromEnv({ CLOUD_HOST_API_KEY: KEY, CLOUD_HOST_PROVIDER: "toString" })).toThrow(/CLOUD_HOST_PROVIDER must be one of fireworks, openrouter/);
  });

  it("reads OPENROUTER_API_KEY when CLOUD_HOST_API_KEY is unset (OpenRouter only), and never starts without a key", () => {
    expect(cloudHostConfigFromEnv({ CLOUD_HOST_PROVIDER: "openrouter", OPENROUTER_API_KEY: ` ${KEY} ` }).apiKey).toBe(KEY);
    expect(cloudHostConfigFromEnv({ CLOUD_HOST_PROVIDER: "openrouter", CLOUD_HOST_API_KEY: "a", OPENROUTER_API_KEY: "b" }).apiKey).toBe("a");
    expect(() => cloudHostConfigFromEnv({ CLOUD_HOST_PROVIDER: "openrouter" })).toThrow(/CLOUD_HOST_API_KEY \(or OPENROUTER_API_KEY\) is required/);
    expect(() => cloudHostConfigFromEnv({ OPENROUTER_API_KEY: KEY })).toThrow(/CLOUD_HOST_API_KEY is required/);
  });
});

describe("OpenRouter requests", () => {
  it("sends the attribution headers and OpenRouter's request shape; streams text and ends with its counts and billed cost", async () => {
    fake = await startFakeProvider([
      {
        stream: [
          { raw: ": OPENROUTER PROCESSING" },
          { choices: [{ index: 0, delta: { reasoning: "thinking…" } }] },
          { choices: [{ index: 0, delta: { content: "Hel" } }] },
          { choices: [{ index: 0, delta: { content: "lo" }, finish_reason: "stop" }] },
          { choices: [], usage: { prompt_tokens: 120, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 100 }, cost: 0.0000468 } },
          "[DONE]",
        ],
      },
    ]);
    const pieces = await collect(remoteChat(orCfg(fake.url, { reasoningEffort: "medium" }), req));
    expect(pieces.filter((p) => "delta" in p).map((p) => (p as { delta: string }).delta).join("")).toBe("Hello");
    expect(pieces.at(-1)).toMatchObject({ doneReason: "stop", promptTokens: 120, outputTokens: 9, cachedPromptTokens: 100, costUsd: 0.0000468 });
    const r = fake.requests[0];
    expect(r.path).toBe("/inference/v1/chat/completions");
    expect(r.auth).toBe(`Bearer ${KEY}`);
    expect(r.headers["http-referer"]).toBe("https://edgecoder.io");
    expect(r.headers["x-title"]).toBe("EdgeCoder");
    expect(r.body).toMatchObject({ model: "meta/muse-glimmer-1.5", stream: true, max_tokens: 100, reasoning: { effort: "medium" }, usage: { include: true }, provider: { data_collection: "deny" } });
    expect(r.body.reasoning_effort).toBeUndefined();
  });

  it("passes tools through and assembles streamed tool calls", async () => {
    fake = await startFakeProvider([streamReply({ toolCalls: [{ name: "read_file", args: '{"path":"src/a.ts"}' }], usage: { prompt_tokens: 50, completion_tokens: 12 } })]);
    const tools = [{ type: "function" as const, function: { name: "read_file", description: "read", parameters: { type: "object", properties: { path: { type: "string" } } } } }];
    const pieces = await collect(remoteChat(orCfg(fake.url), { ...req, tools }));
    expect(pieces.find((p) => "toolCalls" in p)).toEqual({ toolCalls: [{ function: { name: "read_file", arguments: { path: "src/a.ts" } } }] });
    expect(fake.requests[0].body.tools).toEqual(tools);
    // No effort configured: no reasoning field (the model's own default).
    expect(fake.requests[0].body.reasoning).toBeUndefined();
  });

  it("sends an integer thinking budget as reasoning.max_tokens", async () => {
    fake = await startFakeProvider([streamReply({ text: ["ok"], usage: { prompt_tokens: 5, completion_tokens: 1 } })]);
    await collect(reasoningChat(orCfg(fake.url), req, 2_048, undefined, 10_000, undefined, { thinkingBudget: true }));
    expect(fake.requests[0].body).toMatchObject({ reasoning: { max_tokens: 2_048 }, max_tokens: 100 + 2_048 });
  });

  it("an error in the middle of a 200 stream (finish_reason error) fails the call, with the key scrubbed", async () => {
    fake = await startFakeProvider([
      { stream: [{ choices: [{ index: 0, delta: { content: "par" } }] }, { error: { code: 502, message: `upstream died (key ${KEY})` }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] }, "[DONE]"] },
    ]);
    const err = await collect(remoteChat(orCfg(fake.url), req)).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(CloudApiError);
    expect(err.message).toMatch(/cloud_provider_error: OpenRouter: upstream died/);
    expect(err.message).not.toContain(KEY);
  });

  it("402 (out of credits) is an account problem; 401 is an auth failure", async () => {
    fake = await startFakeProvider([{ status: 402, body: { error: { code: 402, message: "Insufficient credits" } } }]);
    const e402 = await collect(remoteChat(orCfg(fake.url), req)).then(() => null, (e) => e);
    expect(e402).toMatchObject({ status: 402, kind: "bad_request" });
    await fake.close();
    fake = await startFakeProvider([{ status: 401, body: { error: { code: 401, message: "No auth credentials found" } } }]);
    const e401 = await collect(remoteChat(orCfg(fake.url), req)).then(() => null, (e) => e);
    expect(e401).toMatchObject({ status: 401, kind: "auth" });
  });

  it("probes the key at GET /key with the headers (OpenRouter's /models answers without a key)", async () => {
    fake = await startFakeProvider([{ status: 200, body: { data: { label: "x" } } }]);
    expect(await probeKey(orCfg(fake.url))).toEqual({ ok: true, status: 200 });
    expect(fake.requests[0]).toMatchObject({ path: "/inference/v1/key", method: "GET", auth: `Bearer ${KEY}` });
    expect(fake.requests[0].headers["x-title"]).toBe("EdgeCoder");
  });

  it("Fireworks requests are unchanged: reasoning_effort, no OpenRouter fields or headers", async () => {
    fake = await startFakeProvider([streamReply({ text: ["ok"], usage: { prompt_tokens: 5, completion_tokens: 1 } })]);
    await collect(remoteChat({ label: "Fireworks", baseUrl: fake.url, apiKey: KEY, maxRetries: 0, reasoningEffort: "low" }, req));
    const r = fake.requests[0];
    expect(r.body.reasoning_effort).toBe("low");
    expect(r.body.reasoning).toBeUndefined();
    expect(r.body.usage).toBeUndefined();
    expect(r.body.provider).toBeUndefined();
    expect(r.headers["x-title"]).toBeUndefined();
  });
});

describe("an OpenRouter cloud host", () => {
  function orHost(url: string) {
    const cfg = cloudHostConfigFromEnv({ CLOUD_HOST_PROVIDER: "openrouter", CLOUD_HOST_API_KEY: KEY, CLOUD_HOST_BASE_URL: url, CLOUD_HOST_MAX_RETRIES: 0, CLOUD_HOST_REASONING_ALLOWANCE: "off" });
    return new CloudHost(cfg, { store: { load: () => undefined, save: () => undefined }, backend: { sleep: async () => undefined } });
  }

  it("serves muse-glimmer-1.5:30b as meta/muse-glimmer-1.5 and counts OpenRouter's billed cost in the spend guard", async () => {
    fake = await startFakeProvider([
      { stream: [{ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] }, { choices: [], usage: { prompt_tokens: 1_000_000, completion_tokens: 0, cost: 0.123 } }, "[DONE]"] },
    ]);
    const h = orHost(fake.url);
    expect(h.advertisedModels()).toEqual([MUSE]);
    expect(h.hardwareProfile()).toMatchObject({ cloud: { provider: "openrouter" } });
    const out: OllamaPiece[] = [];
    for await (const p of h.chat(MUSE, { messages: [{ role: "user", content: "hi" }], maxTokens: 50 }, new AbortController().signal, 10_000)) out.push(p);
    expect(fake.requests[0].body.model).toBe("meta/muse-glimmer-1.5");
    // 0.123 USD as billed, not 1M prompt tokens × the catalog's 0.30 USD/M.
    expect(h.guard.status().dayUsd).toBeCloseTo(0.123, 9);
  });

  it("without usage.cost, counts the tokens at the catalog price", async () => {
    fake = await startFakeProvider([streamReply({ text: ["hi"], usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } })]);
    const h = orHost(fake.url);
    for await (const _ of h.chat(MUSE, { messages: [{ role: "user", content: "hi" }], maxTokens: 50 }, new AbortController().signal, 10_000)) void _;
    expect(h.guard.status().dayUsd).toBeCloseTo(0.3, 9);
  });
});

describe("muse-glimmer-1.5:30b: a shared catalog model", () => {
  const spec = BUILTIN_CLOUD_MODELS.find((m) => m.id === MUSE)!;

  it("is OpenRouter's meta/muse-glimmer-1.5, shared, out of Auto's cloud picks, not the default", () => {
    expect(spec).toMatchObject({ provider: "openrouter", providerModel: "meta/muse-glimmer-1.5", shared: true, autoEligible: false, paramsB: 30 });
    expect(spec.hint).toBeUndefined();
    expect(cloudModelSpec(MUSE)?.id).toBe(MUSE);
    expect(isExclusiveCloudModel(MUSE)).toBe(false);
    expect(exclusiveCloudModelSpec(MUSE)).toBeUndefined();
    expect(isExclusiveCloudModel("glm-5.3")).toBe(true);
  });

  it("any host may advertise it (local MLX / vLLM / Ollama hosts keep serving the tag); cloud-only look-alikes are still dropped", () => {
    expect(cloudModelLookAlike(MUSE)).toBeUndefined();
    expect(cloudModelLookAlike("muse-glimmer-1.5:30b-q4")).toBeUndefined();
    expect(filterCloudModels([MUSE, "qwen3-coder:30b", "glm-5.3:q4", "library/deepseek-v4.1-flash"], false)).toEqual([MUSE, "qwen3-coder:30b"]);
    expect(filterCloudModels([MUSE, "glm-5.3", "qwen3-coder:30b"], true)).toEqual([MUSE, "glm-5.3"]);
  });

  it("is priced at the higher of the 30B band and OpenRouter's cost plus margin, per token kind", () => {
    const band = tokenPriceUsdPerM(30);
    const cp = costPlusPrice(spec, effectiveCloudMargin(DEFAULT_CLOUD_MARGIN_PCT, 500));
    // Today's (1.0) price plus 30 % is under the band: the band, as for any 30B model.
    expect(cp.input).toBeLessThan(band.input);
    expect(modelTokenPrice(MUSE)).toEqual({ input: band.input, cachedInput: band.input, output: band.output, powerFloor: true });
    // A higher OpenRouter price (CLOUD_MODELS_JSON) lifts it to cost plus margin: never served at a loss.
    configureCloudCatalog(JSON.stringify([{ ...spec, usdPerM: { input: 1, cachedInput: 0.1, output: 4 } }]));
    const p = modelTokenPrice(MUSE)!;
    expect(p.input).toBeCloseTo(1.3, 8);
    expect(p.output).toBeCloseTo(5.2, 8);
    expect(p.cachedInput).toBe(band.input);
    // Exclusive cloud models are unchanged: cost plus margin.
    expect(modelTokenPrice("glm-5.3")).toEqual(costPlusPrice(BUILTIN_CLOUD_MODELS.find((m) => m.id === "glm-5.3")!, effectiveCloudMargin(DEFAULT_CLOUD_MARGIN_PCT, 500)));
  });

  it("keeps the power floor on ordinary machines, not on the cloud host", () => {
    const price = modelTokenPrice(MUSE)!;
    // A long, short-answer call on a Mac: the floor wins, as it does for the same model by size band.
    const call = { promptTokens: 10, outputTokens: 10, paramsB: 30, btcUsd: 100_000, durationMs: 600_000, tierWeight: 1, perSecondCostMsat: 0 };
    const band = inferenceCostMsat({ ...call, computeClass: "apple" });
    expect(band.basis).toBe("power_floor");
    expect(inferenceCostMsat({ ...call, price, computeClass: "apple" })).toEqual(band);
    expect(inferenceCostMsat({ ...call, price, computeClass: "cloud" }).basis).toBe("tokens");
    // Exclusive cloud models never had one.
    expect(inferenceCostMsat({ ...call, price: modelTokenPrice("glm-5.3")!, computeClass: "apple" }).basis).toBe("tokens");
    const reserve = { paramsB: 30, btcUsd: 100_000, promptTokensMax: 10, outputTokensMax: 10, workPromptTokensMax: 10_000, maxDurationMs: 600_000, floorClasses: [{ computeClass: "apple", maxTierWeight: 1 }] };
    expect(inferenceReserveMsat({ ...reserve, price }).floorMsat).toBeGreaterThan(0);
    expect(inferenceReserveMsat({ ...reserve, price }).floorMsat).toBe(inferenceReserveMsat(reserve).floorMsat);
    expect(inferenceReserveMsat({ ...reserve, price, floorClasses: [{ computeClass: "cloud", maxTierWeight: 1 }] }).floorMsat).toBe(0);
    expect(inferenceReserveMsat({ ...reserve, price: modelTokenPrice("glm-5.3")! }).floorMsat).toBe(0);
  });

  it("CLOUD_MODELS_JSON reads ids with a tag and the shared flag, and refuses :latest", () => {
    const m = parseCloudModelSpec({ id: MUSE, provider: "openrouter", providerModel: "meta/muse-glimmer-1.5", usdPerM: { input: 0.4, output: 1.5 }, shared: true });
    expect(m).toMatchObject({ id: MUSE, provider: "openrouter", shared: true });
    expect(parseCloudModelSpec({ id: "x-1", providerModel: "p", usdPerM: { input: 1, output: 1 } }).shared).toBeUndefined();
    expect(() => parseCloudModelSpec({ id: "x:latest", providerModel: "p", usdPerM: { input: 1, output: 1 } })).toThrow(/not :latest/);
    expect(() => parseCloudModelSpec({ id: "x", providerModel: "p", usdPerM: { input: 1, output: 1 }, shared: "yes" })).toThrow(/shared must be true or false/);
    expect(() => parseCloudModelSpec({ id: "x", provider: "nope", providerModel: "p", usdPerM: { input: 1, output: 1 } })).toThrow(/provider must be one of fireworks, openrouter/);
    expect(parseCloudCatalog(undefined).map((s) => s.id)).toContain(MUSE);
  });

  it("Auto places a job on a local host serving it, and leaves the cloud host's copy alone unless AUTO_CLOUD_MODELS names it", () => {
    const view: NetworkView = {
      agents: [
        agent({ agentId: "mac-mlx", computeClass: "apple", models: [MUSE], tokensPerSec: 25, contextWindow: 65_536 }),
        agent({ agentId: "cloud-or", computeClass: "cloud", models: [MUSE], slots: 16, freeSlots: 16, contextWindow: 131_072, rttMs: 30 }),
      ],
      pickupP50Ms: 250,
      waitingByModel: {},
      btcUsd: 100_000,
    };
    const r = bestFit(describeJob(SIMPLE_QA, {}), view, DEFAULT_BEST_FIT_CONFIG);
    expect(r.chosen).toMatchObject({ agentId: "mac-mlx", model: MUSE });
    expect(r.candidates.some((c) => c.computeClass === "cloud")).toBe(false);
  });
});
