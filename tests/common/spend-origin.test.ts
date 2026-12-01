import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { cleanSpendOrigin, helperOrigin, spendOriginKindLabel, spendOriginSchema, spendOriginTitle, SPEND_TITLE_MAX } from "../../src/common/spend-origin.js";
import { promptCacheKey } from "../../src/common/prompt-cache-key.js";
import { streamNetworkCompletion, type NetworkDeps, type Transport } from "../../src/apps/ide/network-inference.js";
import { networkBackend, withSpendOrigin } from "../../src/inference-api/backends.js";
import { backendChat } from "../../src/apps/ide/agent-loop.js";
import { bitSpendOrigin } from "../../src/apps/ide/bots.js";
import { registerCompatRoutes } from "../../src/inference-api/routes.js";
import { WebToolSession } from "../../src/web-tool/tools.js";
import { WebToolService } from "../../src/web-tool/service.js";
import { paidWebUsageRecord } from "../../src/web-tool/basis.js";
import { enrichActivityItems, portalChatOrigin } from "../../src/portal/wallet-activity.js";
import { CHAT_E2E_TITLE } from "../../src/portal/chat-e2e.js";
import type { ChatBackend, ChatRequest } from "../../src/inference-api/types.js";

/*
 * What spent the cSats (src/common/spend-origin.ts, docs/wallet-activity.md): a short descriptor from
 * the buyer's side, cleaned on the way, carried by every billed request to the coordinator, never a
 * title for an end-to-end encrypted chat.
 */

describe("the spend descriptor", () => {
  it("keeps only its known shape; one line; titles at most 80 characters", () => {
    expect(cleanSpendOrigin({ kind: "chat", id: "c-1", title: "  BTIG\nproposal\u0000 ‮ ", extra: "x" })).toEqual({ kind: "chat", id: "c-1", title: "BTIG proposal" });
    const long = cleanSpendOrigin({ kind: "code", title: "x".repeat(300), machine: "Cody's Mac Studio" })!;
    expect(long.title!.length).toBe(SPEND_TITLE_MAX);
    expect(long.title!.endsWith("…")).toBe(true);
    expect(cleanSpendOrigin({ kind: "wallet" })).toBeUndefined();
    expect(cleanSpendOrigin({ kind: "chat", id: "has spaces / and slashes" })).toEqual({ kind: "chat" });
    expect(cleanSpendOrigin(null)).toBeUndefined();
  });

  it("an encrypted chat never keeps a title (nor its helper's or parent's)", () => {
    expect(cleanSpendOrigin({ kind: "chat", id: "c-2", title: "Secret plans", encrypted: true })).toEqual({ kind: "chat", id: "c-2", encrypted: true });
    const h = helperOrigin({ kind: "code", id: "s-1", encrypted: true }, { id: "t-1", title: "rewrite the secret module" });
    expect(h).toEqual({ kind: "helper", id: "t-1", parentId: "s-1", encrypted: true });
    expect(spendOriginTitle({ kind: "chat", encrypted: true })).toBe("Encrypted chat");
    expect(spendOriginKindLabel(h)).toBe("Helper of Encrypted chat");
    // The request schema strips it too.
    expect(spendOriginSchema.parse({ kind: "chat", title: "Secret", encrypted: true })).toEqual({ kind: "chat", encrypted: true });
  });

  it("names helpers, Code on a machine, Bits and keys", () => {
    const h = helperOrigin({ kind: "code", id: "s-1", title: "BTIG proposal", machine: "Studio" }, { id: "t-1", title: "write tests" });
    expect(h).toMatchObject({ kind: "helper", title: "write tests", parentId: "s-1", parentTitle: "BTIG proposal" });
    expect(spendOriginKindLabel(h)).toBe("Helper of BTIG proposal");
    expect(spendOriginKindLabel({ kind: "code", machine: "Studio" })).toBe("Code on Studio");
    expect(bitSpendOrigin({ id: "bot-1", name: "Nightly triage" })).toEqual({ kind: "bit", id: "bot-1", title: "Nightly triage" });
    expect(portalChatOrigin("3d6f0a5e-0000-4000-8000-000000000001")).toEqual({ kind: "chat", id: "3d6f0a5e-0000-4000-8000-000000000001" });
  });

  it("is not the prompt cache key", () => {
    const key = promptCacheKey("portal-chat", "c-1")!;
    expect(cleanSpendOrigin({ kind: "chat", id: "c-1" })!.id).not.toBe(key);
  });
});

describe("the descriptor on the way to the coordinator", () => {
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

  it("streamNetworkCompletion sends it cleaned, and nothing when there is none", async () => {
    const { submits, deps } = capture();
    await drain(streamNetworkCompletion(deps, { model: "qwen:7b", computeClass: "any", messages: [{ role: "user", content: "hi" }], origin: { kind: "chat", id: "c-1", title: "BTIG\nproposal" } }));
    await drain(streamNetworkCompletion(deps, { model: "qwen:7b", computeClass: "any", messages: [{ role: "user", content: "hi" }], origin: { kind: "chat", title: "Secret", encrypted: true } }));
    await drain(streamNetworkCompletion(deps, { model: "qwen:7b", computeClass: "any", messages: [{ role: "user", content: "hi" }] }));
    expect(submits[0].origin).toEqual({ kind: "chat", id: "c-1", title: "BTIG proposal" });
    expect(submits[1].origin).toEqual({ kind: "chat", encrypted: true });
    expect(JSON.stringify(submits[1])).not.toContain("Secret");
    expect(submits[2].origin).toBeUndefined();
  });

  it("networkBackend: the request's descriptor, else the target's; backendChat and withSpendOrigin carry one", async () => {
    const { submits, deps } = capture();
    const target = { model: "qwen:7b", computeClass: "any", origin: { kind: "bit" as const, id: "b-1" } };
    await drain(networkBackend(deps, target)({ messages: [{ role: "user", content: "hi" }] }));
    await drain(networkBackend(deps, target)({ messages: [{ role: "user", content: "hi" }], origin: { kind: "chat", id: "c-9" } }));
    const chat = backendChat(networkBackend(deps, { model: "qwen:7b", computeClass: "any" }), undefined, undefined, { origin: { kind: "code", id: "s-1", title: "Refactor" } });
    await chat({ messages: [{ role: "user", content: "hi" }] }, () => {});
    const wrapped = withSpendOrigin(networkBackend(deps, { model: "qwen:7b", computeClass: "any" }), { kind: "api", id: "key-1", title: "CI key" });
    await drain(wrapped({ messages: [{ role: "user", content: "hi" }] }));
    expect(submits.map((s) => (s.origin as { id?: string } | undefined)?.id)).toEqual(["b-1", "c-9", "s-1", "key-1"]);
  });

  it("API keys: the compat endpoint applies the key's descriptor to every call", async () => {
    const seen: Array<ChatRequest["origin"]> = [];
    const backend: ChatBackend = async function* (req) {
      seen.push(req.origin);
      yield { delta: "ok" };
      yield { done: true };
    };
    const app = Fastify();
    registerCompatRoutes(app, { authenticate: async () => ({ origin: { kind: "api", id: "key-1", title: "CI key" } }), models: async () => ["m1"], resolve: async () => ({ backend, model: "m1" }) });
    const r = await app.inject({ method: "POST", url: "/v1/chat/completions", headers: { authorization: "Bearer k" }, payload: { messages: [{ role: "user", content: "x" }] } });
    expect(r.statusCode, r.body).toBe(200);
    expect(seen).toEqual([{ kind: "api", id: "key-1", title: "CI key" }]);
    await app.close();
  });

  it("web tools: the chat's descriptor goes with each call, and a paid call's usage record carries it", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const web = new WebToolSession({
      call: async (_path, body) => {
        bodies.push(body);
        return { status: 200, json: { query: "q", results: [], cSats: 0.5 } };
      },
      emit: () => {},
      origin: { kind: "chat", id: "c-1", title: "BTIG proposal" },
    });
    await web.run("web_search", { query: "lightning fees" });
    expect(bodies[0]).toMatchObject({ origin: { kind: "chat", id: "c-1", title: "BTIG proposal" } });

    const paid: unknown[] = [];
    const service = new WebToolService(
      { braveApiKey: "k", searchCSats: 0.5, readCSats: 0.2, searchesPerHour: 100, readsPerHour: 100, freeSearchesPerDay: 0, freeReadsPerDay: 0, freeGlobalPerDay: 0 } as never,
      { debit: async () => {}, refund: async () => {}, balance: async () => 100, search: async () => [], recordPaid: (_a, c) => void paid.push(c) },
    );
    const r = await service.search("acct-a", "lightning", 3, "req-1", { origin: { kind: "chat", id: "c-1" } });
    expect(r.ok).toBe(true);
    expect(paid).toEqual([{ tool: "web_search", cSats: 0.5, key: "tool:web_search:acct-a:req-1", origin: { kind: "chat", id: "c-1" } }]);
    expect(paidWebUsageRecord("acct-a", { tool: "web_search", cSats: 0.5, ledgerTxId: "tx-1" })).toMatchObject({ kind: "web", webTool: "web_search", ledgerTxId: "tx-1", costMsat: 500 });
  });
});

describe("the portal names chats and keeps encrypted ones unnamed", () => {
  const conversations = async () => [
    { conversationId: "c-1", title: "BTIG proposal" },
    { conversationId: "c-e2e", title: CHAT_E2E_TITLE },
  ];
  it("fills a chat's title, drops any title an encrypted chat carried, and names cloud workspace time", async () => {
    const items = [
      { id: "a", kind: "model_call", cSats: 1, origin: { kind: "chat", id: "c-1" } },
      { id: "b", kind: "model_call", cSats: 1, origin: { kind: "chat", id: "c-e2e", title: "leaked title" } },
      { id: "c", kind: "model_call", cSats: 1, origin: { kind: "helper", id: "t-1", title: "rewrite it", parentId: "c-e2e" } },
      { id: "d", kind: "cloud_workspace", cSats: 4, taskId: "ws-1" },
      { id: "e", kind: "cloud_workspace", cSats: 4, taskId: "ws-other" },
    ];
    const out = await enrichActivityItems(items, "u1", {
      conversations,
      workspace: async (id) => (id === "ws-1" ? { userId: "u1", sessionKey: "c-1", repo: "acme/app" } : { userId: "someone-else", sessionKey: "x", repo: "theirs/repo" }),
      workspaceRate: { cSatsPerVcpuMinute: 0.4, vcpus: 2 },
    });
    expect(out[0].origin).toEqual({ kind: "chat", id: "c-1", title: "BTIG proposal" });
    expect(out[1].origin).toEqual({ kind: "chat", id: "c-e2e", encrypted: true });
    expect(out[2].origin).toEqual({ kind: "helper", id: "t-1", parentId: "c-e2e", encrypted: true });
    expect(out[3]).toMatchObject({ origin: { kind: "cloud-code", id: "c-1", title: "BTIG proposal" }, minutes: 5 });
    // Another user's workspace is never named.
    expect(out[4].origin).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain("leaked title");
    expect(JSON.stringify(out)).not.toContain("theirs/repo");
  });
});
