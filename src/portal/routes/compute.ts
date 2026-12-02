// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Compute for a signed-in portal user, through a coordinator (portal service token, the account
 * named in the body): cSats balance and recent activity, reserved-capacity leases (reserve, list,
 * cancel), and the places a web chat can run (network model + class, your own machines, a lease).
 */

import type { FastifyInstance } from "fastify";
import { coordinatorRequest } from "../coordinator-request.js";
import { withPlanPriority } from "../plans/queue-priority.js";
import { z } from "zod";
import { RESERVATION_MAX_MINUTES, RESERVATION_MIN_MINUTES } from "../../economy/reservations.js";
import {
  cancelReservation,
  computeOverview,
  createReservation,
  listReservations,
  type NetworkDeps,
  type NetworkTarget,
  type Transport,
} from "../../apps/ide/network-inference.js";
import type { PortalStore } from "../store.js";
import { ownMachineModels } from "./machines.js";
import { cloudLabel, orderCloudModels } from "../../cloud-host/catalog.js";
import { isCuratedModel } from "../../common/model-curation.js";
import { moduleLogger } from "../../common/logger.js";
import { networkModelsFromEvery } from "../coordinator-fanout.js";

const logger = moduleLogger("portal-compute");

export interface ComputeRoutesDeps {
  store: PortalStore | undefined | null;
  getCurrentUser: (req: { headers: Record<string, unknown> }) => Promise<{ userId: string } | null>;
  PORTAL_SERVICE_TOKEN: string | undefined;
  discoverCoordinatorUrlsForPortal: () => Promise<string[]>;
  /** Every coordinator, for lookups of live machines (coordinator-fanout.ts); defaults to the discovered list. */
  everyCoordinatorUrl?: () => Promise<string[]>;
  EXTERNAL_HTTP_TIMEOUT_MS?: number;
}

export const accountIdFor = (userId: string) => `acct-${userId}`;

/** Reach the coordinator as the portal; /account/* calls carry the account in the body. */
export function portalCoordinatorTransport(deps: Pick<ComputeRoutesDeps, "PORTAL_SERVICE_TOKEN" | "discoverCoordinatorUrlsForPortal">, accountId: string): Transport {
  return async (method, path, body, signal) => {
    const [base] = await deps.discoverCoordinatorUrlsForPortal();
    if (!base) return { status: 503, json: { error: "no_coordinator" } };
    // Plans step 3: a model call carries the buyer's queue priority (plans/queue-priority.ts), signed with the body.
    const payload = body !== undefined && path.startsWith("/account/") ? { ...(body as object), accountId } : await withPlanPriority(path, body, accountId);
    const res = await coordinatorRequest(`${base.replace(/\/$/, "")}${path}`, {
      method,
      // x-edgecoder-account: whose view a read is (GET /inference/models lists restricted models only to entitled accounts).
      headers: { ...(deps.PORTAL_SERVICE_TOKEN ? { "x-portal-service-token": deps.PORTAL_SERVICE_TOKEN } : {}), "x-edgecoder-account": accountId, ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
      headersTimeout: 70_000,
      bodyTimeout: 70_000,
      signal,
    });
    const text = await res.body.text();
    try {
      return { status: res.statusCode, json: JSON.parse(text) };
    } catch {
      // A non-JSON body (a proxy error page, a stack trace) is logged, not passed to the client.
      logger.warn({ method, path, status: res.statusCode, body: text.slice(0, 200) }, "coordinator returned non-JSON");
      return { status: res.statusCode, json: { error: "coordinator_bad_response" } };
    }
  };
}

/** Network deps that bill the given account (requests go through the coordinator as the portal). */
export function portalNetworkDeps(deps: Pick<ComputeRoutesDeps, "PORTAL_SERVICE_TOKEN" | "discoverCoordinatorUrlsForPortal">, accountId: string): NetworkDeps {
  return { forwarder: "", token: () => "", agentId: accountId, transport: portalCoordinatorTransport(deps, accountId) };
}

// ── Where a web chat runs ──

export const COMPUTE_CLASSES = ["cpu", "apple", "gpu", "gpu.dc"] as const;
const CLASS_LABELS: Record<string, string> = { cpu: "CPU", apple: "Apple", gpu: "GPU", "gpu.dc": "Datacenter GPU", cloud: "Cloud" };
export const classLabel = (cls: string | undefined) => (cls && cls !== "any" ? CLASS_LABELS[cls] ?? cls : "Any machine");

export const chatComputeSchema = z.discriminatedUnion("target", [
  // The network's best fit: the coordinator picks the model, the class and the machine (model "auto").
  z.object({ target: z.literal("auto") }),
  z.object({ target: z.literal("network"), model: z.string().min(1).max(200), computeClass: z.enum(["any", ...COMPUTE_CLASSES]).optional() }),
  z.object({ target: z.literal("mine"), model: z.string().min(1).max(200) }),
  z.object({ target: z.literal("reserved"), model: z.string().min(1).max(200), reservationId: z.string().min(1).max(100), computeClass: z.enum(COMPUTE_CLASSES).optional() }),
]);
export type ChatCompute = z.infer<typeof chatComputeSchema>;

/** What networkBackend takes for a chosen compute. */
export function networkTargetFor(c: ChatCompute): { model: string; computeClass?: string } & NetworkTarget {
  if (c.target === "mine") return { model: c.model, target: "mine" };
  if (c.target === "reserved") return { model: c.model, reservationId: c.reservationId };
  if (c.target === "auto") return { model: "auto", computeClass: "any" };
  return { model: c.model, computeClass: c.computeClass ?? "any" };
}

/** "Network · qwen3.5:9b · GPU", "My machines · qwen2.5-coder:7b", "Reserved GPU · qwen2.5-coder:32b". */
export function computeLabel(c: ChatCompute): string {
  if (c.target === "auto") return "Network · best fit";
  if (c.target === "mine") return `My machines · ${c.model}`;
  if (c.target === "reserved") return `Reserved ${c.computeClass ? classLabel(c.computeClass) : "machine"} · ${c.model}`;
  return c.computeClass && c.computeClass !== "any" ? `Network · ${c.model} · ${classLabel(c.computeClass)}` : `Network · ${c.model}`;
}

/** "42 min left", "1 h 5 min left", "ending". */
export function timeLeft(endMs: number, nowMs: number): string {
  const min = Math.floor((endMs - nowMs) / 60_000);
  if (min < 1) return "ending";
  if (min < 60) return `${min} min left`;
  return `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""} left`;
}

const fmtRate = (n: number) => (n >= 1 ? n.toFixed(2) : n >= 0.01 ? n.toFixed(3) : n.toPrecision(2));

/** restricted: a security research tier model (listed only to entitled accounts); never offered as a network call. */
/** cloudRank / cloudHint: a cloud model (src/cloud-host/catalog.ts), its order among cloud models and its hint. */
/** curated: EdgeCoder's pick (src/common/model-curation.ts); false: a community model a host added. */
export interface NetworkModelEntry { model: string; agents: number; classes: string[]; restricted?: string; cloudRank?: number; cloudHint?: string; curated?: boolean }
const isCloudEntry = (m: NetworkModelEntry) => typeof m.cloudRank === "number" || m.classes.includes("cloud");
export interface ReservationEntry { id: string; computeClass: string; model?: string; status: string; endMs: number; cSatsPerSecond?: number; models?: string[] }
/** A pinned compute (the picker's rows): everything but Auto. */
export type PinnedChatCompute = Exclude<ChatCompute, { target: "auto" }>;
/** community: a model a host added that EdgeCoder hasn't reviewed (network and reserved rows; your own machines run what you installed). */
export interface ComputeOption { id: string; group: "network" | "mine" | "reserved"; label: string; detail: string; compute: PinnedChatCompute; community?: true }

/** The compute picker's options: active leases first, then the network per model (any class and each class), then your own machines. */
export function computeOptions(
  models: NetworkModelEntry[],
  classes: Record<string, { label?: string; cSatsPerSecondBaseTier?: number }>,
  reservations: ReservationEntry[],
  nowMs: number,
  /** Models your own machines run for you (routes/machines.ts ownMachineModels), including ones they keep off the network. */
  ownModels: string[] = [],
): ComputeOption[] {
  const out: ComputeOption[] = [];
  const curated = new Map(models.map((m) => [m.model, m.curated === true || isCuratedModel(m.model)]));
  const community = (group: ComputeOption["group"], model: string) => group !== "mine" && !(curated.get(model) ?? isCuratedModel(model));
  const add = (group: ComputeOption["group"], compute: PinnedChatCompute, detail: string) =>
    out.push({ id: `${group}:${compute.model}:${"computeClass" in compute ? compute.computeClass ?? "any" : ""}:${"reservationId" in compute ? compute.reservationId : ""}`, group, label: computeLabel(compute), detail, compute, ...(community(group, compute.model) ? { community: true as const } : {}) });
  for (const r of reservations) {
    if (r.status !== "active" || r.endMs <= nowMs) continue;
    const ms = r.model ? [r.model] : r.models ?? [];
    const cls = (COMPUTE_CLASSES as readonly string[]).includes(r.computeClass) ? (r.computeClass as (typeof COMPUTE_CLASSES)[number]) : undefined;
    for (const m of ms) add("reserved", { target: "reserved", model: m, reservationId: r.id, ...(cls ? { computeClass: cls } : {}) }, `${timeLeft(r.endMs, nowMs)} · prepaid`);
  }
  const rate = (cls: string) => classes[cls]?.cSatsPerSecondBaseTier;
  // Cloud models in catalog rank order (the default cloud model first); the rest keep the coordinator's order.
  models = orderCloudModels(models, (m) => m.model, (m) => (isCloudEntry(m) ? m.cloudRank ?? 100 : undefined));
  for (const m of models) {
    // A restricted model runs only on your own machines or a lease you hold (docs/security-research-tier.md).
    if (m.restricted) continue;
    // A cloud model: priced per token at the provider's cost plus margin, served by the platform's cloud host.
    if (isCloudEntry(m)) {
      add("network", { target: "network", model: m.model, computeClass: "any" }, `${cloudLabel(m.cloudHint)} · hosted model API`);
      continue;
    }
    const agents = `${m.agents} machine${m.agents === 1 ? "" : "s"}`;
    const cheapest = m.classes.map(rate).filter((n): n is number => typeof n === "number").sort((a, b) => a - b)[0];
    add("network", { target: "network", model: m.model, computeClass: "any" }, `${agents}${cheapest !== undefined ? ` · from ${fmtRate(cheapest)} cSats/s` : ""}`);
    for (const cls of m.classes) {
      if (!(COMPUTE_CLASSES as readonly string[]).includes(cls)) continue;
      const r = rate(cls);
      add("network", { target: "network", model: m.model, computeClass: cls as (typeof COMPUTE_CLASSES)[number] }, r !== undefined ? `${fmtRate(r)} cSats/s` : classLabel(cls));
    }
  }
  // Cloud models run only on the platform's cloud hosts, never on your own machines.
  for (const m of models) if (!isCloudEntry(m)) add("mine", { target: "mine", model: m.model }, m.restricted ? "Security research · runs only on your own approved machines" : "Free · runs only on your own machines");
  // Your machines' own models the network does not list (kept off it: too big to share from there).
  const listed = new Set(models.map((m) => m.model));
  for (const model of ownModels) {
    if (listed.has(model)) continue;
    listed.add(model);
    add("mine", { target: "mine", model }, "Free · on your machine only (not shared on the network)");
  }
  return out;
}

export function registerComputeRoutes(app: FastifyInstance, deps: ComputeRoutesDeps): void {
  const { store } = deps;
  const userOf = async (req: unknown, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    if (!store) {
      reply.code(503).send({ error: "portal_database_not_configured" });
      return null;
    }
    const user = await deps.getCurrentUser(req as { headers: Record<string, unknown> });
    if (!user) reply.code(401).send({ error: "not_authenticated" });
    return user;
  };
  const net = (userId: string) => portalNetworkDeps(deps, accountIdFor(userId));
  const relay = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, r: { status: number; json: unknown }) => reply.code(r.status === 0 ? 502 : r.status).send(r.json);

  /** Balance (cSats), earnings and recent activity; also the price per class. */
  app.get("/portal/api/compute/summary", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const o = await computeOverview(net(user.userId)).catch(() => ({ connected: false as const }));
    if (!o.connected || !("account" in o) || !o.account) return reply.send({ connected: false, ...("classes" in o ? { classes: o.classes } : {}) });
    return reply.send({ connected: true, cSats: o.account.cSats, earnedSats: o.account.earnedSats, recent: o.account.recent ?? [], classes: o.classes ?? {} });
  });

  app.get("/portal/api/compute/reservations", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    return relay(reply, await listReservations(net(user.userId)).catch(() => ({ status: 502, json: { error: "coordinator_unreachable" } })));
  });

  app.post("/portal/api/compute/reservations", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const parsed = z
      .object({ computeClass: z.enum(COMPUTE_CLASSES), minutes: z.number().int().min(RESERVATION_MIN_MINUTES).max(RESERVATION_MAX_MINUTES), model: z.string().trim().min(1).max(200).optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_reservation" });
    return relay(reply, await createReservation(net(user.userId), parsed.data).catch(() => ({ status: 502, json: { error: "coordinator_unreachable" } })));
  });

  app.post("/portal/api/compute/reservations/cancel", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const parsed = z.object({ reservationId: z.string().min(1).max(100) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "reservation_required" });
    return relay(reply, await cancelReservation(net(user.userId), parsed.data.reservationId).catch(() => ({ status: 502, json: { error: "coordinator_unreachable" } })));
  });

  /** Where a web chat can run now (the chat page's compute picker). */
  app.get("/portal/api/compute/options", async (req, reply) => {
    const user = await userOf(req, reply);
    if (!user) return reply;
    const d = net(user.userId);
    const t = d.transport!;
    const every = deps.everyCoordinatorUrl ?? deps.discoverCoordinatorUrlsForPortal;
    const [cat, leases, own] = await Promise.all([
      // The network's models from every coordinator (each knows only its own machines), merged.
      every().then((urls) => networkModelsFromEvery(urls, { serviceToken: deps.PORTAL_SERVICE_TOKEN, account: accountIdFor(user.userId) })).catch(() => ({ status: 0, json: {} as Record<string, unknown> })),
      t("POST", "/account/reservations/list", {}).catch(() => ({ status: 0, json: {} as Record<string, unknown> })),
      // Your own machines' models, so one they run only for you (too big to share) can be picked too.
      store ? ownMachineModels({ PORTAL_SERVICE_TOKEN: deps.PORTAL_SERVICE_TOKEN ?? "", EXTERNAL_HTTP_TIMEOUT_MS: deps.EXTERNAL_HTTP_TIMEOUT_MS ?? 5_000, discoverCoordinatorUrlsForPortal: every, store }, user.userId).catch(() => [] as string[]) : Promise.resolve([] as string[]),
    ]);
    const models = cat.status === 200 ? ((cat.json.models as NetworkModelEntry[]) ?? []) : [];
    const classes = cat.status === 200 ? ((cat.json.classes as Record<string, { cSatsPerSecondBaseTier?: number }>) ?? {}) : {};
    const reservations = leases.status === 200 ? ((leases.json.reservations as ReservationEntry[]) ?? []) : [];
    return reply.send({ connected: cat.status === 200, options: computeOptions(models, classes, reservations, Date.now(), own) });
  });
}
