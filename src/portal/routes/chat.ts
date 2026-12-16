// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { portalChatOrigin } from "../wallet-activity.js";
import { writeSseHead } from "../../common/sse.js";
import { retractText } from "../../common/stream-retract.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { coordinatorRequest } from "../coordinator-request.js";
import { z } from "zod";
import type { ChatApiRoutesDeps } from "../server.js";
import { networkBackend } from "../../inference-api/backends.js";
import { capacityFallbackFor, capacityFallbackNote, isNoCapacityError } from "../../common/capacity-fallback.js";
import { ChatBackendError, type ChatPiece } from "../../inference-api/types.js";
import type { Transport } from "../../apps/ide/network-inference.js";
import { accountIdFor, chatComputeSchema, computeLabel, networkTargetFor, portalNetworkDeps, type ChatCompute } from "./compute.js";
import { createChatCapacityDirectory, promptTokensOf, type ChatCapacityDirectory } from "../chat-capacity.js";
import { clientRegionOf, coordinatorHost, type CoordinatorChoice } from "../../common/coordinator-choice.js";
import { moduleLogger } from "../../common/logger.js";
import type { Served } from "../../common/served.js";
import type { ReplyUsage } from "../reply-usage.js";
import { backendChat, runAgentLoop, makeToolRunner } from "../../apps/ide/agent-loop.js";
import { promptCacheKey } from "../../common/prompt-cache-key.js";
import type { IdeStreamEvent } from "../../apps/ide/tool-types.js";
import { chatAppPrompt, chatClientOf, isAboutEdgeCoderApp, type ChatClient } from "../../model/app-help.js";
import { FREE_USED_NOTE, webSystemNote, webGrounding, WebToolSession, citedSources, forgetWebAvailability, isWebTool, sourcesMarkdown, webAvailability, webFooter, webReplyLimitsFromEnv, webStatusReason, webToolSchemas, type WebToolCall } from "../../web-tool/tools.js";
import { modelCallsTools } from "../../web-tool/model-support.js";
import { portalCoordinatorTransport } from "./compute.js";
import { cancelOnClose } from "../cancel-on-close.js";
import { swarmModelsFromInference } from "../network-models.js";
import { TaskBoard } from "../../common/background-tasks.js";
import { askEveryCoordinator, drainingAnswer, getCoordinatorJson, mergeLocalModels, networkModelsFromEvery } from "../coordinator-fanout.js";

const logger = moduleLogger("portal-chat");

/** Longest chat message accepted, in characters. */
export const CHAT_MESSAGE_MAX_CHARS = 32_000;
/** At most this many of the latest messages are sent upstream as context... */
export const CHAT_HISTORY_MAX_MESSAGES = 40;
/** ...and no more than this many characters of them (the newest are kept). */
export const CHAT_HISTORY_MAX_CHARS = 120_000;

/** The newest messages that fit the character budget, oldest first; the newest one is always kept. */
export function boundChatHistory<T extends { content: string }>(messages: T[], maxChars = CHAT_HISTORY_MAX_CHARS): T[] {
  const kept: T[] = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    used += messages[i].content.length;
    if (kept.length > 0 && used > maxChars) break;
    kept.unshift(messages[i]);
  }
  return kept;
}

/** #39: a chat is tried on at most this many coordinators (the pick, then one retry). */
export const CHAT_MAX_COORDINATOR_ATTEMPTS = 2;

/**
 * How long a chat may stay silent before the browser gets the SSE head and a first heartbeat, and
 * how often a heartbeat (an SSE comment) follows. A refusal inside the grace keeps its HTTP status.
 * Without this, a reply whose first token took over a minute (the coordinator's own CPU model after
 * a restart) sent the browser nothing at all, and iOS Safari gave up with "Load failed".
 */
export const CHAT_KEEPALIVE = { graceMs: 4_000, intervalMs: 15_000 };

/** The reply to one /portal/api/chat: an HTTP error while nothing was sent, then SSE with heartbeats. */
export interface ChatResponse {
  /** Whether the SSE head went out (errors are then events, not statuses). */
  readonly streaming: boolean;
  /** A data event (sends the head first if needed). */
  send(o: unknown): void;
  /** A note for the page's "Thinking..." line (sent with the SSE head, when that goes out). */
  status(text: string): void;
  /** A failure before any reply: an HTTP status while nothing was sent, else an error event and the end. */
  fail(status: number, body: Record<string, unknown>): FastifyReply;
  /** [DONE] and the end of the stream. */
  end(): FastifyReply;
}

export function chatResponse(reply: FastifyReply, timing: { graceMs: number; intervalMs: number } = CHAT_KEEPALIVE): ChatResponse {
  let streaming = false;
  let interval: NodeJS.Timeout | undefined;
  let pendingStatus: string | undefined;
  const open = () => !reply.raw.writableEnded && !reply.raw.destroyed;
  const head = () => {
    if (streaming) return;
    streaming = true;
    // From here the response is ours: Fastify must never try to send a status or an error body on
    // it. Without this, an error thrown after the stream began (a failed save) went to Fastify's
    // error handler, whose writeHead threw ERR_HTTP_HEADERS_SENT and took the portal process down,
    // cutting the browser's stream after the full reply (2026-11-17).
    reply.hijack();
    writeSseHead(reply);
    if (pendingStatus !== undefined && open()) reply.raw.write(`data: ${JSON.stringify({ status: pendingStatus })}\n\n`);
  };
  const ping = () => {
    if (open()) reply.raw.write(": keepalive\n\n");
  };
  const grace = setTimeout(() => {
    if (!open()) return;
    head();
    ping();
    interval = setInterval(ping, timing.intervalMs);
  }, timing.graceMs);
  const stop = () => {
    clearTimeout(grace);
    if (interval) clearInterval(interval);
  };
  reply.raw.on("close", stop);
  const send = (o: unknown) => {
    head();
    if (open()) reply.raw.write(`data: ${JSON.stringify(o)}\n\n`);
  };
  const end = () => {
    stop();
    head();
    if (open()) {
      reply.raw.write("data: [DONE]\n\n");
      reply.raw.end();
    }
    return reply;
  };
  return {
    get streaming() {
      return streaming;
    },
    send,
    status(text) {
      if (streaming) send({ status: text });
      else pendingStatus = text;
    },
    fail(status, body) {
      if (!streaming) {
        stop();
        return reply.code(status).send(body);
      }
      send({ ...body, httpStatus: status });
      return end();
    },
    end,
  };
}

/** The out-of-cSats answer for Auto (#405 wording on the page: "Couldn't run: out of cSats", Buy cSats). */
export const OUT_OF_CSATS_CODE = "out_of_csats";

/** #39: sent when no coordinator can serve the chat. The chat page shows `error` as it is. */
export const NO_COMPUTE_BODY = { error: "No compute is available right now. Try again in a moment.", code: "no_compute_available" } as const;

/** The coordinator's own chat reports its model, token counts and timings once, at the end. */
export interface DefaultChatUsage {
  model?: string;
  promptTokens?: number;
  outputTokens?: number;
  promptMs?: number;
  genMs?: number;
}
type DefaultChatEvent = { content?: string; warning?: string; usage?: DefaultChatUsage };

export type { ReplyUsage } from "../reply-usage.js";

/** A network / own-machine / reserved reply's usage from the backend's final piece. */
export function networkReplyUsage(compute: ChatCompute, done: Extract<ChatPiece, { done: true }> | undefined): ReplyUsage {
  const cSats = done?.cSatsSpent ?? 0;
  const where = done?.where ?? computeLabel(compute);
  const served = done?.served
    ? {
        ...done.served,
        ...(done.served.promptTokens === undefined && done.promptTokens !== undefined ? { promptTokens: done.promptTokens } : {}),
        ...(done.served.outputTokens === undefined && done.outputTokens !== undefined ? { outputTokens: done.outputTokens } : {}),
      }
    : undefined;
  const model = done?.servedBy ?? ("model" in compute && compute.model ? compute.model : undefined);
  return { cSats, where, calls: [{ cSats, where, ...(model ? { model } : {}), ...(served ? { served } : {}) }] };
}

/** The coordinator's own chat (free): "EdgeCoder's model" with its counts and timings. */
export function defaultReplyUsage(u: DefaultChatUsage | undefined): ReplyUsage {
  const where = "EdgeCoder's model";
  const served: Served = {
    label: "EdgeCoder",
    own: false,
    computeClass: "edgecoder",
    tier: null,
    hardware: where,
    region: null,
    country: null,
    ...(u?.promptTokens !== undefined ? { promptTokens: u.promptTokens } : {}),
    ...(u?.outputTokens !== undefined ? { outputTokens: u.outputTokens } : {}),
    ...(u?.promptMs !== undefined ? { promptMs: u.promptMs } : {}),
    ...(u?.genMs !== undefined ? { genMs: u.genMs } : {}),
  };
  return { cSats: 0, where, calls: [{ cSats: 0, where, ...(u?.model ? { model: u.model } : {}), served }] };
}

function usageNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

interface OpenedDefaultChat {
  first: DefaultChatEvent;
  events: AsyncGenerator<DefaultChatEvent>;
}

/** The `data:` payloads of an SSE body, one per line, whatever the chunk boundaries. */
export async function* sseDataLines(body: AsyncIterable<Buffer | string>): AsyncGenerator<string> {
  let buffer = "";
  // A character split across two chunks is decoded whole.
  const utf8 = new TextDecoder();
  for await (const chunk of body) {
    buffer += typeof chunk === "string" ? chunk : utf8.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).replace(/^data:\s*/, "").trim();
      buffer = buffer.slice(nl + 1);
      if (line) yield line;
    }
  }
  const rest = buffer.replace(/^data:\s*/, "").trim();
  if (rest) yield rest;
}

/** The content and warning events of a coordinator /portal/chat stream, up to [DONE]. */
async function* defaultChatEvents(body: AsyncIterable<Buffer | string>): AsyncGenerator<DefaultChatEvent> {
  for await (const line of sseDataLines(body)) {
    if (line === "[DONE]") return;
    let parsed: DefaultChatEvent;
    try {
      parsed = JSON.parse(line) as DefaultChatEvent;
    } catch {
      continue; // skip unparseable lines
    }
    if (!parsed || typeof parsed !== "object") continue;
    const content = typeof parsed.content === "string" && parsed.content ? parsed.content : undefined;
    const warning = typeof parsed.warning === "string" && parsed.warning ? parsed.warning : undefined;
    if (content || warning) yield { ...(warning ? { warning } : {}), ...(content ? { content } : {}) };
    const u = parsed.usage as Record<string, unknown> | undefined;
    if (u && typeof u === "object") {
      const usage: DefaultChatUsage = {};
      if (typeof u.model === "string" && u.model) usage.model = u.model.slice(0, 200);
      for (const k of ["promptTokens", "outputTokens", "promptMs", "genMs"] as const) {
        const v = usageNumber(u[k]);
        if (v !== undefined) usage[k] = v;
      }
      yield { usage };
    }
  }
}

/** Errors raised before a request reached the coordinator: nothing ran there, so another one may be tried. */
function failedBeforeSend(err: unknown): boolean {
  const code = String((err as { code?: unknown } | null)?.code ?? "");
  return code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "UND_ERR_CONNECT_TIMEOUT";
}

/** #16: Chat API: model list and streaming chat (/portal/api/models, /portal/api/chat). Moved unchanged from server.ts; server.ts passes in what it needs. */
export function registerChatApiRoutes(
  app: FastifyInstance,
  deps: Omit<ChatApiRoutesDeps, "ownMachineModels"> & {
    /** Models on the user's own online machines, best first (Auto tries them first, free). */
    ownMachineModels?: (userId: string) => Promise<string[]>;
    /** Tests: shorter heartbeat timing. */
    chatKeepalive?: { graceMs: number; intervalMs: number };
    /** Every coordinator, for lookups of live machines (coordinator-fanout.ts); defaults to the discovered list. */
    everyCoordinatorUrl?: () => Promise<string[]>;
  },
): void {
  const { PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal, getCurrentUser, store } = deps;
  // #39: server.ts passes the directory. Without one (tests), build it over the discovered list,
  // which the caller has already put through the coordinator URL policy.
  const capacity: ChatCapacityDirectory =
    (deps.chatCapacity as ChatCapacityDirectory | undefined) ??
    createChatCapacityDirectory({ candidates: discoverCoordinatorUrlsForPortal, allowed: () => true, serviceToken: PORTAL_SERVICE_TOKEN });

  /** Saves the assistant's reply; a failure is logged, never thrown (the reply already reached the browser). */
  async function saveReply(req: FastifyRequest, conversationId: string, content: string, cSatsSpent: number | undefined, usage: ReplyUsage): Promise<void> {
    if (!store || content.length === 0) return;
    try {
      await store.addMessage({ messageId: randomUUID(), conversationId, role: "assistant", content, ...(cSatsSpent !== undefined ? { creditsSpent: cSatsSpent } : {}), usageMeta: usage });
    } catch (err) {
      req.log.error({ err, conversationId }, "portal_chat_save_reply_failed");
    }
  }

  /** A chat on a chosen compute, through networkBackend for the user's account; streams {content} then {done, cSatsSpent}. */
  async function runOnNetwork(
    req: FastifyRequest,
    reply: FastifyReply,
    out: ChatResponse,
    userId: string,
    conversationId: string,
    compute: ChatCompute,
    messages: Array<{ role: "user" | "assistant" | "system"; content: string }>,
    /** Where the chat goes when this compute turns it down before any reply (given the refusal, if any): Auto's next place, or a named model's capacity fallback. */
    fallback?: (refusal: unknown) => Promise<unknown>
  ) {
    const ac = new AbortController();
    reply.raw.on("close", () => ac.abort());
    const accountId = accountIdFor(userId);
    // Prompt cache affinity: every call of this conversation carries one opaque key (prompt-cache-key.ts).
    const cacheKey = promptCacheKey("portal-chat", conversationId);
    const tried: string[] = [];
    let pieces: AsyncGenerator<ChatPiece> | undefined;
    let first: IteratorResult<ChatPiece> | undefined;
    let refusal: unknown;
    // #39: run on a coordinator whose agents have the model; if it turns the job down before
    // taking it, try one other. Once a coordinator has accepted the job (and set cSats aside for
    // it) the chat stays there: a second submit could bill twice. When no coordinator lists the
    // model, a reachable one is still asked, so the user gets its exact refusal.
    while (!first && tried.length < CHAT_MAX_COORDINATOR_ATTEMPTS) {
      // Best fit: the coordinator with the most room asks its routing (one coordinator; it may place on peers' agents itself).
      // Latency-aware among the coordinators with room (coordinator-latency.ts); the choice goes with the call.
      // Run 6: the call's size, so free hosts compare by their time for it.
      const where = { clientRegion: clientRegionOf(req.headers as Record<string, unknown>), call: { promptTokens: promptTokensOf(messages) } };
      const { url, known, choice }: { url: string | null; known: number; choice?: CoordinatorChoice } =
        compute.target === "auto"
          ? tried.length > 0
            ? { url: null, known: 1 }
            : await (capacity.pickAutoChoice ? capacity.pickAutoChoice(where) : capacity.pickAuto().then((url) => ({ url, choice: undefined }))).then(
                (r) => ({ url: r.url, known: r.url ? 1 : 0, choice: r.choice }),
                () => ({ url: null, known: 0 }),
              )
          : compute.target === "network"
            ? await capacity.pick({ kind: "network", model: compute.model, computeClass: compute.computeClass }, tried, where)
            : await capacity.pick({ kind: "network", model: compute.model }, tried).then((r) => ({ url: r.url, known: r.known }));
      if (!url) {
        if (tried.length > 0) break;
        // (A named model's capacity fallback can't help when no coordinator answers at all.)
        if (fallback && !(compute.target !== "auto" && known === 0)) return fallback(undefined);
        if (known === 0) return out.fail(502, { error: "no_coordinators_available", compute: computeLabel(compute) });
        return out.fail(503, { ...NO_COMPUTE_BODY, compute: computeLabel(compute) });
      }
      tried.push(url);
      // Every call of this chat goes to the chosen coordinator.
      const pinned = portalNetworkDeps({ PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal: async () => [url] }, accountId);
      const inner = pinned.transport!;
      // What became of the submit call: its HTTP status, or the error when no answer came back.
      const submit: { status?: number; error?: unknown } = {};
      // The browser going away cancels the call on the coordinator at once (cancel-on-close.ts).
      const transport: Transport = cancelOnClose(async (method, path, body, signal) => {
        if (path !== "/inference/submit") return inner(method, path, body, signal);
        try {
          const res = await inner(method, path, body, signal);
          submit.status = res.status;
          return res;
        } catch (err) {
          submit.error = err;
          throw err;
        }
      }, coordinatorHost(url));
      // A coordinator restarting for an update refuses before reserving anything: with another one to
      // ask, the refusal comes back at once and the loop sends the chat there (no wait on this one).
      const drainFailover = compute.target === "network" && known > 1 && tried.length < CHAT_MAX_COORDINATOR_ATTEMPTS;
      pieces = networkBackend({ ...pinned, transport }, { ...networkTargetFor(compute), ...(choice ? { coordinatorChoice: choice } : {}), ...(drainFailover ? { drainFailover } : {}) })({ messages, ...(cacheKey ? { cacheKey } : {}), origin: portalChatOrigin(conversationId) }, ac.signal);
      // Wait for the first piece so a refusal (no machine, not enough cSats, lease ended) is a plain HTTP error.
      try {
        first = await pieces.next();
      } catch (err) {
        const paymentRequired = err instanceof ChatBackendError && err.status === 402;
        // Keep the preferred coordinator's answer unless the other one says the account is short.
        if (refusal === undefined || paymentRequired) refusal = err;
        const refused = submit.status !== undefined && submit.status !== 200;
        const unreached = submit.status === undefined && failedBeforeSend(submit.error);
        if (unreached || (submit.status ?? 0) >= 500) capacity.markFailed(url);
        // Not enough cSats is the same on every coordinator; anything after acceptance is not retried.
        if (ac.signal.aborted || paymentRequired || !(refused || unreached)) break;
      }
    }
    if (!first || !pieces) {
      if (ac.signal.aborted) return reply; // the browser went away
      // Auto: nothing ran and nothing was charged, so the next place in line is asked.
      if (fallback) {
        req.log.info({ compute: computeLabel(compute), reason: (refusal as Error | undefined)?.message?.slice(0, 200) }, "portal_auto_chat_fallback");
        return fallback(refusal);
      }
      const status = refusal instanceof ChatBackendError ? refusal.status : 502;
      return out.fail(status >= 400 && status < 600 ? status : 502, { error: (refusal as Error | undefined)?.message ?? "all_coordinators_failed", compute: computeLabel(compute) });
    }
    const send = out.send;
    let fullContent = "";
    let cSatsSpent: number | undefined;
    let donePiece: Extract<ChatPiece, { done: true }> | undefined;
    const take = (p: ChatPiece) => {
      if ("delta" in p && p.delta) {
        fullContent += p.delta;
        send({ content: p.delta });
      } else if ("done" in p) {
        cSatsSpent = p.cSatsSpent;
        donePiece = p;
      }
    };
    try {
      if (!first.done) take(first.value);
      for (let r = await pieces.next(); !r.done; r = await pieces.next()) take(r.value);
    } catch (err) {
      req.log.warn({ err }, "portal_network_chat_failed");
      send({ error: (err as Error).message || "stream_interrupted" });
    }
    const usage = networkReplyUsage(compute, donePiece);
    await saveReply(req, conversationId, fullContent, cSatsSpent, usage);
    send({ done: true, compute: computeLabel(compute), ...(cSatsSpent !== undefined ? { cSatsSpent } : {}), usage });
    return out.end();
  }
  /**
   * A chat on a named network model that no machine could take (no_capacity, or no machine has it):
   * the reply runs on the default cloud model, said in the status line ("<model> was busy; used
   * <fallback>"); the chat keeps its model. The same account limits apply to that call. A refusal
   * that isn't about capacity (cSats, budget, price), or a fallback that can't take it either, fails
   * as before with the original answer, so the page still offers "Try with <fallback>".
   * Undefined for any other compute (capacity-fallback.ts).
   */
  function capacityFallbackRunner(
    req: FastifyRequest,
    reply: FastifyReply,
    out: ChatResponse,
    userId: string,
    conversationId: string,
    compute: ChatCompute,
    messages: Array<{ role: "user" | "assistant" | "system"; content: string }>,
  ): ((refusal: unknown) => Promise<unknown>) | undefined {
    if (compute.target !== "network") return undefined;
    const to = capacityFallbackFor(`network/${compute.model}`);
    if (!to) return undefined;
    const failAsBefore = (refusal: unknown) => {
      if (refusal === undefined) return out.fail(503, { ...NO_COMPUTE_BODY, compute: computeLabel(compute) });
      const status = refusal instanceof ChatBackendError ? refusal.status : 502;
      return out.fail(status >= 400 && status < 600 ? status : 502, { error: (refusal as Error | undefined)?.message ?? "all_coordinators_failed", compute: computeLabel(compute) });
    };
    return async (refusal) => {
      if (refusal !== undefined && !isNoCapacityError(refusal)) return failAsBefore(refusal);
      req.log.info({ compute: computeLabel(compute), to, reason: (refusal as Error | undefined)?.message?.slice(0, 200) }, "portal_chat_capacity_fallback");
      out.status(`${capacityFallbackNote(compute.model, to)}.`);
      return runOnNetwork(req, reply, out, userId, conversationId, { target: "network", model: to, computeClass: "any" }, messages, () => Promise.resolve(failAsBefore(refusal)));
    };
  }
  /** POST /portal/chat on one coordinator, held until its first event so a dead end can still be retried elsewhere. */
  async function openDefaultChat(url: string, payload: Record<string, unknown>, signal: AbortSignal): Promise<OpenedDefaultChat | { reason: string; retry: boolean; drainingWaitMs?: number }> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (PORTAL_SERVICE_TOKEN) headers["x-portal-service-token"] = PORTAL_SERVICE_TOKEN;
    let res;
    try {
      res = await coordinatorRequest(`${url.replace(/\/+$/, "")}/portal/chat`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        headersTimeout: 120_000, // allow time for cold model loads (~70s)
        bodyTimeout: 0, // no body timeout for streaming
        signal,
      });
    } catch (err) {
      return { reason: String(err), retry: true };
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const text = await res.body.text().catch(() => "");
      // Restarting for a deploy (nothing was charged): the caller waits a moment and asks again.
      const draining = res.statusCode === 503 ? drainingAnswer(text) : null;
      if (draining) return { reason: "coordinator_draining", retry: true, drainingWaitMs: draining };
      // A request the coordinator calls malformed or too large would be refused by the next one too.
      return { reason: `HTTP ${res.statusCode} ${text}`, retry: ![400, 413, 422].includes(res.statusCode) };
    }
    const events = defaultChatEvents(res.body);
    try {
      const first = await events.next();
      if (first.done) return { reason: "stream ended before any content", retry: true };
      return { events, first: first.value };
    } catch (err) {
      return { reason: String(err), retry: true };
    }
  }

  // local: the coordinator's own Ollama models (default chat). swarm: the network's models from
  // /inference/models (cloud models included, network-models.ts), the iPhone picker's list.
  app.get("/portal/api/models", async (req, reply) => {
    const user = await getCurrentUser(req as any);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });

    // Every coordinator (each knows only the machines linked to it), merged; one that fails is left out.
    const coordinatorUrls = await (deps.everyCoordinatorUrl ?? discoverCoordinatorUrlsForPortal)();
    if (coordinatorUrls.length === 0) {
      return reply.send({ local: [], swarm: [] });
    }
    type LocalModel = { name: string; parameterSize: string; quantization: string; running: boolean };
    const [localAnswers, network] = await Promise.all([
      askEveryCoordinator(coordinatorUrls, async (base, signal) => ((await getCoordinatorJson(base, "/portal/models", { serviceToken: PORTAL_SERVICE_TOKEN, signal })).local ?? []) as LocalModel[]),
      // As the user's account: a restricted model is listed only to an account entitled to it (and dropped here anyway).
      networkModelsFromEvery(coordinatorUrls, { serviceToken: PORTAL_SERVICE_TOKEN, account: accountIdFor(user.userId) }),
    ]);
    const local = mergeLocalModels(localAnswers.flatMap((a) => (a.ok && Array.isArray(a.value) ? [a.value] : [])));
    const rows = network.status === 200 ? swarmModelsFromInference((network.json as { models?: unknown }).models) : [];
    // The shipped iPhone app shows paramSize as "cSats per message", which is wrong for per-token
    // cloud prices (it would read "552 cSats"): cloud rows only for clients that ask (?cloud=1).
    const withCloud = (req.query as { cloud?: string } | undefined)?.cloud === "1";
    const swarm = withCloud ? rows : rows.filter((r) => !r.cloud);
    return reply.send({ local, swarm });
  });

  app.post("/portal/api/chat", async (req, reply) => {
    if (!store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await getCurrentUser(req as any);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });

    const parsedBody = z.object({
      conversationId: z.string().min(1),
      message: z.string().min(1),
      model: z.string().max(200).optional(),
      /** Run on the network for this account (billed in cSats), your own machines, or a lease; omitted: the coordinator's default chat. */
      compute: chatComputeSchema.optional(),
      /** The page's Retry: the same message again; it is not saved a second time when it is already the last one. */
      resend: z.boolean().optional(),
      /** The chat's Web toggle: web_search and read_page on EdgeCoder's servers, billed per call (docs/web-tool.md). */
      web: z.boolean().optional(),
      /** Which app sent it, for the prompt's "Using the EdgeCoder app" help (app-help.ts); unknown values are ignored. */
      client: z.string().max(20).optional(),
    }).safeParse(req.body);
    if (!parsedBody.success) return reply.code(400).send({ error: "invalid_chat_request" });
    const body = parsedBody.data;
    if (body.message.length > CHAT_MESSAGE_MAX_CHARS) {
      return reply.code(413).send({ error: "message_too_long", maxChars: CHAT_MESSAGE_MAX_CHARS });
    }

    // Only the owner may post into (and thereby read back) a conversation (audit auth#1).
    if ((await store.getConversationOwner(body.conversationId)) !== user.userId) {
      return reply.code(404).send({ error: "conversation_not_found" });
    }
    // An end-to-end encrypted chat (docs/chat-e2e.md): the portal can't read its history to continue it.
    if (await store.isE2EConversation?.(body.conversationId)) {
      return reply.code(409).send({ error: "e2e_chat" });
    }

    // Save user message (a Retry of the last one is not saved twice)
    const last = body.resend ? (await store.getConversationMessages(body.conversationId, 1)).at(-1) : undefined;
    if (!(last && last.role === "user" && last.content === body.message)) {
      await store.addMessage({
        messageId: randomUUID(),
        conversationId: body.conversationId,
        role: "user",
        content: body.message
      });
    }

    // Build message history from conversation
    // Only a bounded tail of the conversation is loaded and sent upstream.
    const history = boundChatHistory(await store.getConversationMessages(body.conversationId, CHAT_HISTORY_MAX_MESSAGES));
    const messages = history.map((m) => ({ role: m.role, content: m.content }));
    // The app the chat is in: its help goes in the system prompt, so "how do I change the model?"
    // is answered from the app (app-help.ts), not guessed or searched for.
    const client = chatClientOf(body.client, req.headers["user-agent"]);
    const withHelp = [{ role: "system" as const, content: chatAppPrompt(client) }, ...messages];
    // A question about the EdgeCoder app itself isn't searched: web results for "EdgeCoder" are other projects.
    const appQuestion = isAboutEdgeCoderApp(messages.filter((m) => m.role === "user").at(-1)?.content);

    // The coordinator's own chat adds its system prompt (with this client's help) itself.
    const chatPayload: Record<string, unknown> = { messages, client };
    if (body.model) chatPayload.model = body.model;
    // From here a slow first token keeps the browser's request alive (heartbeats after a short grace).
    const out = chatResponse(reply, deps.chatKeepalive ?? CHAT_KEEPALIVE);
    // The Web toggle's decision, one line per chat with web set (portal_web_decision): which compute,
    // which of your machines' models, whether the tools were offered and which path answered. Names
    // and reasons only, never message content.
    const webDecision: Record<string, unknown> | null = body.web ? { userId: user.userId, target: body.compute?.target ?? null, model: body.compute && "model" in body.compute ? body.compute.model : null } : null;
    const decided = (path: "web_loop" | "runAuto" | "runOnNetwork" | "default_chat") => {
      if (webDecision) req.log.info({ ...webDecision, path }, "portal_web_decision");
    };
    try {
      if (body.web && body.compute && webDecision && appQuestion) {
        webDecision.computeNullReason = "edgecoder_app_question";
      } else if (body.web && body.compute && webDecision) {
        // Web (docs/web-tool.md): offered by default, the model decides when to search. An agent loop
        // with only the web tool, on the chat's compute (Auto: your own machines first, then the
        // network's best fit), for a model that calls tools and an account that can pay for a search.
        const own = body.compute.target === "auto" && deps.ownMachineModels ? await deps.ownMachineModels(user.userId).catch(() => [] as string[]) : [];
        const ownTools = own.find((m) => modelCallsTools(m));
        // Your own machine answers Auto for free; when its model can't call tools it answers without the web.
        const compute: ChatCompute | null = body.compute.target === "auto" ? (ownTools ? { target: "mine", model: ownTools } : own.length ? null : body.compute) : modelCallsTools(body.compute.model ?? "") ? body.compute : null;
        Object.assign(webDecision, {
          ownModels: own.slice(0, 10),
          ownTools: ownTools ?? null,
          compute: compute ? { target: compute.target, model: "model" in compute ? compute.model : null } : null,
          computeNullReason: compute ? null : body.compute.target === "auto" ? "own_models_cannot_call_tools" : "model_cannot_call_tools",
        });
        if (compute) {
          const accountId = accountIdFor(user.userId);
          const transport = portalCoordinatorTransport({ PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal }, accountId);
          // On your own machine (resolved here, never taken from the request) the web is free.
          const ownMachine = compute.target === "mine";
          const avail = await webAvailability((path, payload, signal) => transport("POST", path, { ...payload, accountId }, signal), accountId, { ownMachine });
          Object.assign(webDecision, { availOffer: avail.offer, availReason: avail.reason, ownMachine });
          if (avail.offer) {
            decided("web_loop");
            return await runWebChat(req, reply, out, user.userId, body.conversationId, compute, messages, client);
          }
          // No cSats (or the hour's searches used): the tools aren't offered and the chat answers
          // without the web; the page says so once, quietly.
          if (avail.reason === "needs_csats" || avail.reason === "free_used" || avail.reason === "rate_limited") out.send({ webOff: { reason: avail.reason, message: avail.message ?? "" } });
        }
      } else if (webDecision) {
        webDecision.computeNullReason = "no_compute_in_request";
      }
      if (body.compute?.target === "auto") {
        decided("runAuto");
        return await runAuto(req, reply, out, user.userId, body.conversationId, body.compute, withHelp, chatPayload);
      }
      if (body.compute) {
        decided("runOnNetwork");
        return await runOnNetwork(req, reply, out, user.userId, body.conversationId, body.compute, withHelp, capacityFallbackRunner(req, reply, out, user.userId, body.conversationId, body.compute, withHelp));
      }
      decided("default_chat");
      return await runDefaultChat(req, reply, out, body.conversationId, chatPayload);
    } catch (err) {
      // Every path ends with a terminator: an unexpected error is an error event and [DONE], never
      // a dropped connection (or, before the head, a plain 500).
      req.log.error({ err }, "portal_chat_failed");
      return out.fail(500, { error: "chat_failed" });
    }
  });

  /**
   * A chat with the Web toggle on: the agent loop with web_search and read_page (src/web-tool/tools.ts)
   * on the chosen compute. Status lines ("Searching the web…") go out as {status}, the web tool's
   * running total and numbered sources as {web}, the answer as {content}; the end carries the cSats
   * of the model calls and the web calls together. The sources the answer cites are kept with it.
   */
  async function runWebChat(
    req: FastifyRequest,
    reply: FastifyReply,
    out: ChatResponse,
    userId: string,
    conversationId: string,
    compute: ChatCompute,
    messages: Array<{ role: "user" | "assistant" | "system"; content: string }>,
    client: ChatClient,
  ) {
    const ac = new AbortController();
    reply.raw.on("close", () => ac.abort());
    const accountId = accountIdFor(userId);
    // Run 6: the call's size, so free hosts compare by their time for it.
    const where = { clientRegion: clientRegionOf(req.headers as Record<string, unknown>), call: { promptTokens: promptTokensOf(messages) } };
    const picked: { url: string | null; choice?: CoordinatorChoice } =
      compute.target === "auto"
        ? await (capacity.pickAutoChoice ? capacity.pickAutoChoice(where) : capacity.pickAuto().then((url) => ({ url, choice: undefined }))).catch(() => ({ url: null }))
        : compute.target === "network"
          ? await capacity.pick({ kind: "network", model: compute.model, computeClass: compute.computeClass }, [], where).catch(() => ({ url: null }))
          : await capacity.pick({ kind: "network", model: compute.model }, []).catch(() => ({ url: null }));
    // A named network model with no coordinator that can place it: the reply runs on the default
    // cloud model (capacity-fallback.ts), said in the status line; the chat keeps its model.
    const fallbackTo = compute.target === "network" ? capacityFallbackFor(`network/${compute.model}`) : undefined;
    if (!picked.url && fallbackTo && compute.target === "network") {
      out.status(`${capacityFallbackNote(compute.model, fallbackTo)}.`);
      return runWebChat(req, reply, out, userId, conversationId, { target: "network", model: fallbackTo, computeClass: "any" }, messages, client);
    }
    if (!picked.url) return out.fail(503, { ...NO_COMPUTE_BODY, compute: computeLabel(compute) });
    const url = picked.url;
    const pinnedDeps = portalNetworkDeps({ PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal: async () => [url] }, accountId);
    // The browser going away cancels the model call on the coordinator at once (cancel-on-close.ts).
    const pinned = { ...pinnedDeps, transport: cancelOnClose(pinnedDeps.transport!, coordinatorHost(url)) };
    const backend = networkBackend(pinned, { ...networkTargetFor(compute), ...(picked.choice ? { coordinatorChoice: picked.choice } : {}) });
    const coordinator = portalCoordinatorTransport({ PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal: async () => [url] }, accountId);
    const call: WebToolCall = (path, payload, signal) => coordinator("POST", path, { ...payload, accountId }, signal);
    // The chat runs on the user's own machine ("My machines", or Auto resolved to it): searches and
    // page reads are free (within the coordinator's daily free caps; past them they're paid).
    const ownMachine = compute.target === "mine";
    let modelCSats = 0;
    let fullContent = "";
    let failedText = "";
    // The reply's background tasks (its web searches and page reads; src/common/background-tasks.ts):
    // each change is a `tasks` chunk with the whole list, for the "N running tasks" link.
    const tasks = new TaskBoard();
    const noteTask = (e: { type: string; [k: string]: unknown }) => {
      if (tasks.apply(e)) out.send({ tasks: tasks.list(), now: Date.now() });
    };
    const sendEvent = (e: IdeStreamEvent) => {
      noteTask(e);
      if (e.type === "text") {
        if (/^(\n\n)?Error contacting model: /.test(e.content)) {
          failedText = e.content.replace(/^\n\n/, "").replace(/^Error contacting model: /, "");
          return;
        }
        fullContent += e.content;
        out.send({ content: e.content });
      } else if (e.type === "retract") {
        // A call that broke off and is tried again: its text leaves the reply here and on the page.
        fullContent = retractText(fullContent, e.chars);
        out.send({ retract: e.chars });
      } else if (e.type === "status") {
        out.send({ status: e.message });
      } else if (e.type === "web") {
        out.send({ web: { searches: e.searches, pages: e.pages, cSats: e.cSats, sources: e.sources, ...(e.free ? { free: true } : {}) } });
      } else if (e.type === "usage") {
        modelCSats += Number.isFinite(e.cSats) ? e.cSats : 0;
      }
    };
    const web = new WebToolSession({ call, emit: sendEvent, signal: ac.signal, ownMachine, origin: portalChatOrigin(conversationId) });
    // What the agent loop did (portal_web_loop): model turns, the tools it called (names only),
    // whether the model ever answered with a tool call, and for the first model call whether the
    // tool definitions went with it and how it ended.
    const loop: { turns: number; toolCalls: string[]; modelReturnedToolCall: boolean; grounded?: boolean; first: null | { toolsSent: number; toolCallsReturned: number; finishReason: string | null } } = { turns: 0, toolCalls: [] as string[], modelReturnedToolCall: false, first: null as null | { toolsSent: number; toolCallsReturned: number; finishReason: string | null } };
    const chatFn = backendChat(
      async function* (r, signal) {
        loop.turns++;
        let finishReason: string | null = null;
        let returned = 0;
        for await (const p of backend(r, signal)) {
          if ("toolCalls" in p) returned += p.toolCalls.length;
          if ("done" in p) finishReason = returned ? "tool_calls" : (p as { stopReason?: string }).stopReason ?? null;
          yield p;
        }
        if (returned) loop.modelReturnedToolCall = true;
        loop.first ??= { toolsSent: r.tools?.length ?? 0, toolCallsReturned: returned, finishReason };
      },
      (cSats) => sendEvent({ type: "usage", cSats, where: computeLabel(compute) }),
      ac.signal,
      { cacheKey: promptCacheKey("portal-chat", conversationId), origin: portalChatOrigin(conversationId) },
    );
    // Grounding (docs/web-tool.md): a question that needs fresh facts is searched once by the server
    // before the model's first turn (same web.run: same billing, caps and per-reply limits).
    // A named network model refused for capacity mid-turn: that call (and the rest of the turn) on the
    // default cloud model, on a coordinator that serves it; same account and limits (agent-loop.ts).
    let ranOn: ChatCompute = compute;
    const capacityFallback = fallbackTo && compute.target === "network"
      ? {
          from: compute.model,
          model: fallbackTo,
          stayForTurn: true as const,
          chat: (() => {
            const fbCompute: ChatCompute = { target: "network", model: fallbackTo, computeClass: "any" };
            let built: ReturnType<typeof backendChat> | undefined;
            return async (r: Parameters<ReturnType<typeof backendChat>>[0], onDelta?: Parameters<ReturnType<typeof backendChat>>[1]) => {
              if (!built) {
                const fbPicked: { url: string | null; choice?: CoordinatorChoice } = await capacity.pick({ kind: "network", model: fallbackTo, computeClass: "any" }, [], where).catch(() => ({ url: null }));
                if (!fbPicked.url) throw new Error(`no_capacity: no coordinator serves ${fallbackTo}`);
                const fbUrl = fbPicked.url;
                const fbDeps = portalNetworkDeps({ PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal: async () => [fbUrl] }, accountId);
                const fbBackend = networkBackend({ ...fbDeps, transport: cancelOnClose(fbDeps.transport!, coordinatorHost(fbUrl)) }, { ...networkTargetFor(fbCompute), ...(fbPicked.choice ? { coordinatorChoice: fbPicked.choice } : {}) });
                built = backendChat(fbBackend, (cSats) => sendEvent({ type: "usage", cSats, where: computeLabel(fbCompute) }), ac.signal, { cacheKey: promptCacheKey("portal-chat", conversationId), origin: portalChatOrigin(conversationId) });
              }
              ranOn = fbCompute;
              return built(r, onDelta);
            };
          })(),
        }
      : undefined;
    const grounding = webGrounding(web, messages);
    Object.assign(loop, { grounded: Boolean(grounding.prefetch) });
    out.status("Thinking...");
    try {
      await runAgentLoop({
        chat: chatFn,
        ...(capacityFallback ? { capacityFallback } : {}),
        systemPrompt: () => `${chatAppPrompt(client)}\n\n${webSystemNote(new Date(), { cite: "ask" })}`,
        messages,
        ...grounding,
        sendEvent,
        isCancelled: () => ac.signal.aborted,
        tools: webToolSchemas(),
        runTool: makeToolRunner({
          execute: (tool, args) => {
            if (loop.toolCalls.length < 20) loop.toolCalls.push(String(tool).slice(0, 40));
            return isWebTool(tool) ? web.run(tool, args) : Promise.resolve({ error: `${tool} isn't available in this chat.` });
          },
          sendEvent,
          waitForApproval: async () => false,
          captureBeforeWrite: () => null,
          turnId: conversationId,
          decide: (tool) => (isWebTool(tool) ? { action: "run", reason: "web access is on" } : { action: "refuse", reason: "Only the web tool is available in this chat." }),
        }),
      });
    } catch (err) {
      req.log.warn({ err }, "portal_web_chat_failed");
      failedText ||= (err as Error).message || "stream_interrupted";
    }
    req.log.info({ userId, compute: { target: compute.target, model: "model" in compute ? compute.model : null }, ...loop, failed: Boolean(failedText), aborted: ac.signal.aborted }, "portal_web_loop");
    if (ac.signal.aborted) return reply;
    noteTask({ type: "turn_end", stopped: false });
    const usage = web.usage();
    const sources = citedSources(fullContent, usage.sources);
    const cSatsSpent = Number((modelCSats + usage.cSats).toFixed(6));
    if (!fullContent && failedText) {
      const paymentRequired = /\b402\b|insufficient|out of csats|not enough csats/i.test(failedText);
      return out.fail(paymentRequired ? 402 : 502, { error: failedText, ...(paymentRequired ? { code: OUT_OF_CSATS_CODE } : {}), compute: computeLabel(compute) });
    }
    if (fullContent.length > 0) {
      await store!.addMessage({ messageId: randomUUID(), conversationId, role: "assistant", content: fullContent + sourcesMarkdown(sources), ...(cSatsSpent > 0 ? { creditsSpent: cSatsSpent } : {}) });
    }
    const footer = webFooter(usage);
    out.send({ done: true, compute: computeLabel(ranOn), cSatsSpent, ...(footer ? { web: { searches: usage.searches, pages: usage.pages, cSats: usage.cSats, sources, footer, ...(usage.free ? { free: true } : {}) } } : {}) });
    return out.end();
  }

  /** The Web toggle's state for the chat's compute: set up, the model can call tools, cSats for a search. */
  app.get("/portal/api/web/status", async (req, reply) => {
    const user = await getCurrentUser(req as any);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const q = (req.query ?? {}) as { model?: unknown; target?: unknown };
    const target = typeof q.target === "string" ? q.target : "auto";
    const model = typeof q.model === "string" ? q.model.slice(0, 200) : "";
    // The coordinator's own chat (no compute) has no tool loop; a named model must call tools.
    const toolsSupported = target === "default" ? false : target === "auto" || !model ? true : modelCallsTools(model);
    const accountId = accountIdFor(user.userId);
    // Own machine: "My machines", or Auto when one of your machines has a model that calls tools
    // (the chat's web branch picks it then). The query only names the target; the portal checks.
    const ownMachine =
      target === "mine" || (target === "auto" && !!deps.ownMachineModels && (await deps.ownMachineModels(user.userId).catch(() => [] as string[])).some((m) => modelCallsTools(m)));
    // A fresh look (the page asks after a web reply and when the chat changes): the next reply asks again too.
    forgetWebAvailability(accountId);
    const r = await portalCoordinatorTransport({ PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal }, accountId)("POST", "/v1/tools/web/status", { accountId, ...(ownMachine ? { ownMachine: true } : {}) }).catch(() => ({ status: 502, json: {} as Record<string, unknown> }));
    if (r.status !== 200) return reply.send({ available: false, configured: false, toolsSupported, reason: "unreachable", message: "Couldn't reach EdgeCoder to check web search." });
    const st = r.json as { configured?: boolean; free?: boolean; message?: string };
    const configured = st.configured === true;
    const reason = webStatusReason(r.json, toolsSupported);
    const limits = webReplyLimitsFromEnv();
    return reply.send({ ...st, configured, free: ownMachine && st.free === true, ownMachine, toolsSupported, available: reason === null, reason, ...(reason === "free_used" ? { message: FREE_USED_NOTE } : {}), maxSearchesPerReply: limits.searches, maxReadsPerReply: limits.reads });
  });

  /**
   * Auto (the page's default): your own online machines first (free), then the network's best fit.
   * When the network turns it down for cSats the answer is that, in words the page turns into
   * "Couldn't run: out of cSats" with Buy cSats; any other refusal goes to the coordinator's own chat.
   */
  async function runAuto(
    req: FastifyRequest,
    reply: FastifyReply,
    out: ChatResponse,
    userId: string,
    conversationId: string,
    compute: ChatCompute,
    messages: Array<{ role: "user" | "assistant" | "system"; content: string }>,
    chatPayload: Record<string, unknown>,
  ) {
    const network = () =>
      runOnNetwork(req, reply, out, userId, conversationId, compute, messages, async (refusal) => {
        if (refusal instanceof ChatBackendError && refusal.status === 402) {
          return out.fail(402, { error: refusal.message, code: OUT_OF_CSATS_CODE, compute: computeLabel(compute) });
        }
        out.status("Answering with EdgeCoder's own model (free, slower)...");
        return runDefaultChat(req, reply, out, conversationId, chatPayload);
      });
    const own = deps.ownMachineModels ? await deps.ownMachineModels(userId).catch(() => [] as string[]) : [];
    // Which way Auto went (your own machine's model, or none found): the log answers "why not mine?".
    req.log.info({ ownModels: own.slice(0, 5) }, "portal_auto_chat_own_machines");
    if (own.length === 0) return network();
    return runOnNetwork(req, reply, out, userId, conversationId, { target: "mine", model: own[0] }, messages, network);
  }

  /** The coordinator's own chat (POST /portal/chat): a named model there, or its default. */
  async function runDefaultChat(req: FastifyRequest, reply: FastifyReply, out: ChatResponse, conversationId: string, chatPayload: Record<string, unknown>) {
    if (!store) return out.fail(503, { error: "portal_database_not_configured" });
    const ac = new AbortController();
    reply.raw.on("close", () => ac.abort());

    // #39: send the chat to a coordinator that reports a model to answer with, preferring the
    // configured primary. If it fails before anything was streamed, try one other.
    const tried: string[] = [];
    let lastError = "";
    let stream: OpenedDefaultChat | undefined;
    let drainWaited = false;
    while (!stream && tried.length < CHAT_MAX_COORDINATOR_ATTEMPTS) {
      const { url, known } = await capacity.pick({ kind: "chat" }, tried);
      if (!url) {
        if (tried.length > 0) break;
        if (known === 0) return out.fail(502, { error: "no_coordinators_available" });
        return out.fail(503, { ...NO_COMPUTE_BODY });
      }
      tried.push(url);
      const opened = await openDefaultChat(url, chatPayload, ac.signal);
      if ("events" in opened) {
        stream = opened;
        break;
      }
      lastError = opened.reason;
      if (ac.signal.aborted) return reply; // the browser went away
      // A coordinator restarting for a deploy: once, wait its moment and ask again (its replacement answers).
      if (opened.drainingWaitMs !== undefined && !drainWaited) {
        drainWaited = true;
        tried.pop();
        await new Promise((r) => setTimeout(r, opened.drainingWaitMs));
        continue;
      }
      capacity.markFailed(url);
      if (!opened.retry) break;
    }

    if (!stream) {
      // Upstream error text stays in the log; the client gets a fixed error.
      logger.warn({ coordinators: tried.length, lastError: lastError.slice(0, 500) }, "chat: all coordinators failed");
      return out.fail(502, {
        error: "all_coordinators_failed",
        triedCount: tried.length,
      });
    }

    // Stream SSE response from coordinator to browser
    let fullContent = "";
    let usage: DefaultChatUsage | undefined;
    const relay = (e: DefaultChatEvent) => {
      if (e.usage) usage = e.usage;
      if (e.warning) out.send({ warning: e.warning });
      if (e.content) {
        fullContent += e.content;
        out.send({ content: e.content });
      }
    };
    try {
      relay(stream.first);
      for await (const e of stream.events) relay(e);
    } catch {
      // Tokens already reached the browser, so this is not retried on another coordinator.
      out.send({ error: "stream_interrupted" });
    }

    const replyUsage = defaultReplyUsage(usage);
    await saveReply(req, conversationId, fullContent, undefined, replyUsage);
    out.send({ done: true, usage: replyUsage });
    return out.end();
  }
}
