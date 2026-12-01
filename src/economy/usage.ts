// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Usage: one record per request an account made (a model call, a code job, a reservation), with
 * what ran it, where, for how long and what it cost. The coordinator writes a record when the
 * request settles; the usage page summarizes them.
 */

import type { SpendOrigin } from "../common/spend-origin.js";

/** "web": an account's free web calls for one day (own machine; no cSats), or one paid web call (webTool, for the Activity list); kept apart, not listed as requests. */
export type UsageKind = "inference" | "job" | "reservation" | "web";

/** Where a call ran, as its buyer sees it (src/swarm/served-by.ts): never an agent id, account or address. */
export interface UsageWhere {
  /** `lin-•••3f2a`, or "your machine (Mac)". */
  label: string;
  own: boolean;
  /** "Datacenter GPU (gpu.dc40)". */
  hardware?: string;
  region?: string;
  city?: string;
}
export type UsagePlacement = "network" | "mine" | "reserved";

export interface UsageRecord {
  id: string;
  accountId: string;
  atMs: number;
  kind: UsageKind;
  placement: UsagePlacement;
  /** Model requested (inference), or the model a reservation needed. */
  model?: string;
  /** Class that ran it (or was requested, when it never ran). */
  computeClass?: string;
  agentId?: string;
  /** What sent it: a connection's name, "EdgeCoder chat", "hosted API", ... */
  source?: string;
  ok: boolean;
  durationMs: number;
  costMsat: number;
  /** Tokens the model read and wrote (inference, when the agent reported them). */
  promptTokens?: number;
  outputTokens?: number;
  /** A model call whose cost was past its reserve: what the balance covered at settle (part of costMsat), and what it could not. */
  overflowMsat?: number;
  unpaidMsat?: number;
  /** For a `model: "auto"` call: "routed to <model> on <class> because <reason>". */
  routing?: string;
  /** kind "web": the day's free web searches and page reads (src/swarm/coordinator/routes/web-tools.ts). */
  webFree?: { searches: number; reads: number };
  /** What spent it (src/common/spend-origin.ts): the buyer's chat, session, Bit or key. Only ever shown to this account. */
  origin?: SpendOrigin;
  /** How the call was priced: by tokens, the class power floor, or per second (job-pricing.ts). */
  basis?: "tokens" | "power_floor" | "per_second";
  /** Prompt tokens the host read from its cache (cloud models that report them). */
  cachedPromptTokens?: number;
  /** Where it ran (masked), when known at settle. */
  where?: UsageWhere;
  /** kind "web" (paid): which tool, and the ledger row it was charged with (credit_transactions.tx_id). */
  webTool?: "web_search" | "read_page";
  ledgerTxId?: string;
}

export interface UsageSlice {
  key: string;
  requests: number;
  cSats: number;
  seconds: number;
  promptTokens: number;
  outputTokens: number;
}

export interface UsageSummary {
  sinceMs: number;
  totals: { requests: number; cSats: number; seconds: number; failed: number; promptTokens: number; outputTokens: number };
  byDay: Array<{ day: string; requests: number; cSats: number }>;
  byModel: UsageSlice[];
  byClass: UsageSlice[];
  bySource: UsageSlice[];
  byPlacement: UsageSlice[];
  /** Newest first. */
  records: UsageRecord[];
  /** Free web calls on your own machine in the window (not requests: no cSats moved). */
  webFree: { searches: number; reads: number };
}

const round = (n: number, d = 3) => Number(n.toFixed(d));
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function slice(records: UsageRecord[], keyOf: (r: UsageRecord) => string | undefined): UsageSlice[] {
  const m = new Map<string, UsageSlice>();
  for (const r of records) {
    const key = keyOf(r) || "other";
    const s = m.get(key) ?? { key, requests: 0, cSats: 0, seconds: 0, promptTokens: 0, outputTokens: 0 };
    s.requests++;
    s.promptTokens += r.promptTokens ?? 0;
    s.outputTokens += r.outputTokens ?? 0;
    s.cSats += r.costMsat / 1000;
    s.seconds += r.durationMs / 1000;
    m.set(key, s);
  }
  return [...m.values()].map((s) => ({ ...s, cSats: round(s.cSats), seconds: round(s.seconds, 1) })).sort((a, b) => b.cSats - a.cSats || b.requests - a.requests);
}

/** Summarize an account's records since `sinceMs` (every day in the window appears, even empty). */
export function summarizeUsage(all: UsageRecord[], sinceMs: number, nowMs = Date.now(), maxRecords = 500): UsageSummary {
  const inWindow = all.filter((r) => r.atMs >= sinceMs);
  const webFree = inWindow.filter((r) => r.kind === "web").reduce((t, r) => ({ searches: t.searches + (r.webFree?.searches ?? 0), reads: t.reads + (r.webFree?.reads ?? 0) }), { searches: 0, reads: 0 });
  const records = inWindow.filter((r) => r.kind !== "web").sort((a, b) => b.atMs - a.atMs);
  const days = new Map<string, { day: string; requests: number; cSats: number }>();
  for (let t = sinceMs; t <= nowMs; t += 86_400_000) days.set(dayOf(t), { day: dayOf(t), requests: 0, cSats: 0 });
  days.set(dayOf(nowMs), days.get(dayOf(nowMs)) ?? { day: dayOf(nowMs), requests: 0, cSats: 0 });
  for (const r of records) {
    const d = days.get(dayOf(r.atMs)) ?? { day: dayOf(r.atMs), requests: 0, cSats: 0 };
    d.requests++;
    d.cSats += r.costMsat / 1000;
    days.set(d.day, d);
  }
  return {
    sinceMs,
    totals: {
      requests: records.length,
      cSats: round(records.reduce((n, r) => n + r.costMsat, 0) / 1000),
      seconds: round(records.reduce((n, r) => n + r.durationMs, 0) / 1000, 1),
      failed: records.filter((r) => !r.ok).length,
      promptTokens: records.reduce((n, r) => n + (r.promptTokens ?? 0), 0),
      outputTokens: records.reduce((n, r) => n + (r.outputTokens ?? 0), 0),
    },
    byDay: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)).map((d) => ({ ...d, cSats: round(d.cSats) })),
    byModel: slice(records, (r) => r.model),
    byClass: slice(records, (r) => r.computeClass),
    bySource: slice(records, (r) => r.source),
    byPlacement: slice(records, (r) => r.placement),
    records: records.slice(0, maxRecords),
    webFree,
  };
}

/** In-memory store when there's no database (development, tests); newest kept. */
export class MemoryUsageStore {
  private readonly rows: UsageRecord[] = [];
  constructor(private readonly cap = 50_000) {}
  add(r: UsageRecord): void {
    this.rows.push(r);
    if (this.rows.length > this.cap) this.rows.splice(0, this.rows.length - this.cap);
  }
  forAccount(accountId: string, sinceMs: number): UsageRecord[] {
    return this.rows.filter((r) => r.accountId === accountId && r.atMs >= sinceMs);
  }
}
