// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The Wallet's Activity list, one row per thing (docs/wallet-activity.md): a model call's set-aside
 * (inference_reserve), any overflow taken at settle (inference_reserve again) and its "unused
 * set-aside returned" (task_submit_refund) are one item with the net cost; a cloud workspace's
 * 5-minute charges are one item per workspace and day; a web search or page read is named as such.
 * Each item carries what the account's own usage record says about it: what spent it (the chat,
 * session, Bit, API key or helper; src/common/spend-origin.ts), the model, class, where it ran
 * (masked), tokens, duration and pricing basis.
 *
 * Pure. Privacy: details come only from `usage`, the account's own usage records, and only onto the
 * account's own spends (buyer reasons). An earnings row (the account's machine ran someone's call)
 * is never matched to a record, so a host never sees a buyer's titles.
 */

import type { SpendOrigin } from "../common/spend-origin.js";
import type { UsageRecord, UsageWhere } from "./usage.js";
import { normalizeComputeClass } from "./compute-classes.js";

export interface LedgerRow {
  txId?: string;
  type: string;
  credits: number;
  reason: string;
  relatedTaskId?: string;
  timestampMs: number;
  bucket?: "plan" | "bought";
  expiresAtMs?: number;
}

export type ActivityItemKind = "model_call" | "code_job" | "web_search" | "page_read" | "cloud_workspace" | "entry";

export interface ActivityItem {
  /** Stable within a list: the task, workspace-day or ledger row. */
  id: string;
  kind: ActivityItemKind;
  /** spend (cSats left the balance) or earn. */
  type: "spend" | "earn";
  /** Net cSats, ≥ 0 (the sign is `type`). */
  cSats: number;
  /** The first row's reason (older labels key on it). */
  reason: string;
  /** When it started (its first row). */
  atMs: number;
  /** Ledger rows folded into it. */
  rows: number;
  /** A model call or job still running: only its set-aside has moved. */
  status?: "in_progress";
  taskId?: string;
  setAsideCSats?: number;
  /** Taken past the set-aside at settle. */
  extraCSats?: number;
  returnedCSats?: number;
  origin?: SpendOrigin;
  model?: string;
  computeClass?: string;
  where?: UsageWhere;
  promptTokens?: number;
  outputTokens?: number;
  cachedPromptTokens?: number;
  durationMs?: number;
  basis?: "tokens" | "power_floor" | "per_second";
  /** Auto: "routed to <model> on <class> because <reason>" (the full line, for a "Why" disclosure). */
  routing?: string;
  /** Auto, in a few words: "Picked for agent work; no machine free" (routingWhy). */
  routingWhy?: string;
  /** The request failed (nothing or part of it was charged). */
  failed?: boolean;
  /** cloud_workspace: running minutes charged in it. */
  minutes?: number;
  /** A routing-fee earning: the coordinator that routed the call. */
  coordinator?: string;
  /** Plans (ledger buckets): "plan" on plan grants and expiries. */
  bucket?: "plan";
  expiresAtMs?: number;
}

/** Spends and returns of a task the account submitted (never an earnings row of a task it ran). */
const TASK_SPEND = new Set(["inference_reserve", "task_reserve", "task_submit"]);
const TASK_RETURN = "task_submit_refund";
/** Plan draws and returns only move cSats between the account's own buckets (src/db/plan-ledger.ts): not activity. */
const isPlanInternal = (reason: string) => reason.startsWith("plan_draw:") || reason.startsWith("plan_return:");
/** A call with no settle row yet, this young, is still running (older: its whole set-aside was used). */
export const IN_PROGRESS_MAX_MS = 15 * 60_000;

const base = (reason: string) => String(reason ?? "").replace(/:.*/, "");
const r3 = (n: number) => Number(n.toFixed(3));
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function groupKey(t: LedgerRow): string {
  const b = base(t.reason);
  if (TASK_SPEND.has(b) && t.relatedTaskId) return `task:${t.relatedTaskId}`;
  if (b === TASK_RETURN) {
    // task_submit_refund:<task> (the refund row names its task in the reason; related_task_id when set).
    const task = t.relatedTaskId ?? (String(t.reason).length > TASK_RETURN.length + 1 ? String(t.reason).slice(TASK_RETURN.length + 1) : "");
    if (task) return `task:${task}`;
  }
  if (b === "cloud_workspace" && t.relatedTaskId && t.type === "spend") return `ws:${t.relatedTaskId}:${dayOf(t.timestampMs)}`;
  return `tx:${t.txId ?? `${t.timestampMs}:${t.reason}:${t.credits}`}`;
}

function usageDetail(u: UsageRecord): Partial<ActivityItem> {
  return {
    ...(u.origin ? { origin: u.origin } : {}),
    ...(u.model ? { model: u.model } : {}),
    ...(u.computeClass ? { computeClass: u.computeClass } : {}),
    ...(u.where ? { where: u.where } : {}),
    ...(u.promptTokens !== undefined ? { promptTokens: u.promptTokens } : {}),
    ...(u.outputTokens !== undefined ? { outputTokens: u.outputTokens } : {}),
    ...(u.cachedPromptTokens ? { cachedPromptTokens: u.cachedPromptTokens } : {}),
    ...(u.durationMs > 0 ? { durationMs: Math.round(u.durationMs) } : {}),
    ...(u.basis ? { basis: u.basis } : {}),
    ...(u.routing ? { routing: u.routing } : {}),
    ...(u.routing && routingWhy(u.routing) ? { routingWhy: routingWhy(u.routing) } : {}),
  };
}

const JOB_WORDS: Record<string, string> = {
  agentic: "agent work", chat: "chat", "code edit": "code edits", "code review": "code review", tests: "tests", refactor: "refactoring",
  summarize: "a summary", extract: "extraction", classify: "sorting", "long context": "a long prompt",
};

/**
 * An Auto routing line in a few words for the Activity detail: what the call was picked for and the
 * deciding reason ("Picked for agent work; no machine free"). The full line stays behind "Why".
 */
export function routingWhy(routing: string): string | undefined {
  const line = String(routing ?? "");
  if (!line) return undefined;
  if (line.includes("re-placed")) return /cloud overflow/.test(line) ? "Moved to the cloud; no machine could start it" : "Moved; no machine picked it up";
  const because = line.indexOf(" because ");
  const why = because >= 0 ? line.slice(because + 9) : line;
  const job = /^([a-z ]+?) · complexity/.exec(why)?.[1];
  const forWhat = job && JOB_WORDS[job] ? `Picked for ${JOB_WORDS[job]}` : "Picked automatically";
  const reason =
    /cloud overflow/.test(why) ? "no machine free" :
    /spilled:/.test(why) ? "bigger models busy" :
    /nothing ≥ \d/.test(why) ? "nothing bigger available" :
    /session affinity: (prompt cached|the best fit is last turn)/.test(why) ? "same machine as last turn" :
    /most capable that fits/.test(why) ? "most capable" :
    /fastest that fits/.test(why) ? "fastest" :
    /cheapest that fits/.test(why) ? "cheapest" :
    /most reliable that fits/.test(why) ? "most reliable" :
    /the only (model that fits|available model)/.test(why) ? "only fit" : "";
  return reason ? `${forWhat}; ${reason}` : forWhat;
}

export interface ActivityItemsInput {
  history: LedgerRow[];
  /** The account's own usage records (by task id, and by ledgerTxId for paid web calls). */
  usage: UsageRecord[];
  /** A routing-fee row's coordinator. */
  coordinatorFor?: (taskId: string) => string | undefined;
  nowMs?: number;
  limit?: number;
}

/** Newest first, `limit` items. */
export function activityItems(input: ActivityItemsInput): ActivityItem[] {
  const nowMs = input.nowMs ?? Date.now();
  const limit = input.limit ?? 40;
  const byTask = new Map<string, UsageRecord>();
  const byTx = new Map<string, UsageRecord>();
  for (const u of input.usage) {
    if (u.ledgerTxId) byTx.set(u.ledgerTxId, u);
    else if (u.kind === "inference" || u.kind === "job") byTask.set(u.id, u);
  }
  const groups = new Map<string, LedgerRow[]>();
  for (const t of input.history) {
    if (isPlanInternal(String(t.reason ?? ""))) continue;
    const k = groupKey(t);
    const g = groups.get(k);
    if (g) g.push(t);
    else groups.set(k, [t]);
  }
  const items: ActivityItem[] = [];
  for (const [key, rowsUnsorted] of groups) {
    const rows = [...rowsUnsorted].sort((a, b) => a.timestampMs - b.timestampMs);
    const first = rows[0]!;
    const b = base(first.reason);
    if (key.startsWith("task:")) {
      const taskId = key.slice(5);
      const spends = rows.filter((r) => r.type === "spend");
      const returns = rows.filter((r) => r.type !== "spend");
      const setAside = spends[0] ? Number(spends[0].credits) : 0;
      const extra = spends.slice(1).reduce((n, r) => n + Number(r.credits), 0);
      const returned = returns.reduce((n, r) => n + Number(r.credits), 0);
      const net = setAside + extra - returned;
      const u = byTask.get(taskId);
      const kind: ActivityItemKind = u?.kind === "job" || b === "task_reserve" || b === "task_submit" ? "code_job" : "model_call";
      const inProgress = returns.length === 0 && !u && nowMs - first.timestampMs < IN_PROGRESS_MAX_MS;
      items.push({
        id: key, kind, type: net < 0 ? "earn" : "spend", cSats: r3(Math.abs(net)), reason: first.reason, atMs: first.timestampMs, rows: rows.length, taskId,
        ...(inProgress ? { status: "in_progress" as const } : {}),
        ...(spends.length ? { setAsideCSats: r3(setAside) } : {}),
        ...(extra > 0 ? { extraCSats: r3(extra) } : {}),
        ...(returns.length ? { returnedCSats: r3(returned) } : {}),
        ...(u ? usageDetail(u) : {}),
        ...(u && !u.ok ? { failed: true } : {}),
      });
      continue;
    }
    if (key.startsWith("ws:")) {
      const total = rows.reduce((n, r) => n + Number(r.credits), 0);
      items.push({ id: key, kind: "cloud_workspace", type: "spend", cSats: r3(total), reason: first.reason, atMs: first.timestampMs, rows: rows.length, taskId: first.relatedTaskId });
      continue;
    }
    // One ledger row.
    const t = first;
    const web = b === "tool" ? String(t.reason).slice(5) : "";
    const kind: ActivityItemKind = web === "web_search" ? "web_search" : web === "read_page" ? "page_read" : "entry";
    const u = t.txId && kind !== "entry" && t.type === "spend" ? byTx.get(t.txId) : undefined;
    const coordinator = b === "routing_fee" && input.coordinatorFor ? input.coordinatorFor(t.relatedTaskId ?? String(t.reason).slice("routing_fee:".length)) : undefined;
    items.push({
      id: key, kind, type: t.type === "spend" ? "spend" : "earn", cSats: r3(Math.abs(Number(t.credits))), reason: t.reason, atMs: t.timestampMs, rows: 1,
      ...(t.relatedTaskId ? { taskId: t.relatedTaskId } : {}),
      ...(u?.origin ? { origin: u.origin } : {}),
      ...(coordinator ? { coordinator } : {}),
      ...(t.bucket === "plan" ? { bucket: "plan" as const } : {}),
      ...(t.expiresAtMs !== undefined ? { expiresAtMs: t.expiresAtMs } : {}),
    });
  }
  return items.sort((a, b) => b.atMs - a.atMs || a.id.localeCompare(b.id)).slice(0, limit);
}

/** How far back the usage records are needed for these rows (the oldest of the newest `limit` groups, less a day). */
export function usageWindowStart(history: LedgerRow[], limit = 40): number {
  const times = history.map((t) => t.timestampMs).sort((a, b) => b - a);
  const oldest = times[Math.min(times.length, limit * 4) - 1] ?? Date.now();
  return oldest - 86_400_000;
}

/** Where a period's spend went (the Wallet's Usage card): compute classes, cloud workspace time, web tools. */
export const SPEND_CATEGORIES = ["cpu", "apple", "gpu", "gpu.dc", "cloud", "workspace", "web", "other"] as const;
export type SpendCategory = (typeof SPEND_CATEGORIES)[number];

export interface SpendBreakdown {
  sinceMs: number;
  untilMs: number;
  totalCSats: number;
  /** Every category with a spend, largest first; `pct` of the total (one decimal; they may not add to exactly 100). */
  categories: Array<{ key: SpendCategory; cSats: number; pct: number; count: number }>;
}

/**
 * The account's net spend since `sinceMs` by category: model calls and jobs by the class that ran
 * them (their usage record; "other" when unknown), cloud workspace time, web searches and page reads,
 * and machine reservations by their class (reservation refunds count against them).
 */
export function spendByCategory(input: { history: LedgerRow[]; usage: UsageRecord[]; sinceMs: number; nowMs?: number }): SpendBreakdown {
  const nowMs = input.nowMs ?? Date.now();
  const items = activityItems({ history: input.history.filter((t) => t.timestampMs >= input.sinceMs - IN_PROGRESS_MAX_MS), usage: input.usage, nowMs, limit: Number.MAX_SAFE_INTEGER });
  const reservationClass = new Map<string, string>();
  for (const u of input.usage) if (u.kind === "reservation" && u.computeClass) reservationClass.set(u.id.replace(/^usage-/, ""), u.computeClass);
  const totals = new Map<SpendCategory, { cSats: number; count: number }>();
  const add = (k: SpendCategory, cSats: number, count: number) => {
    const t = totals.get(k) ?? { cSats: 0, count: 0 };
    t.cSats += cSats;
    t.count += count;
    totals.set(k, t);
  };
  const classKey = (c: string | undefined): SpendCategory => {
    const n = normalizeComputeClass(c);
    return n ?? "other";
  };
  for (const it of items) {
    if (it.atMs < input.sinceMs || it.atMs > nowMs) continue;
    const b = base(it.reason);
    const signed = it.type === "spend" ? it.cSats : -it.cSats;
    if (it.kind === "model_call" || it.kind === "code_job") add(classKey(it.computeClass), signed, 1);
    else if (it.kind === "cloud_workspace") add("workspace", signed, 1);
    else if (it.kind === "web_search" || it.kind === "page_read" || (b === "tool" && it.type !== "spend")) add("web", signed, it.type === "spend" ? 1 : 0);
    else if (b === "compute_reservation" || b === "reservation_refund") add(classKey(reservationClass.get(it.taskId ?? String(it.reason).slice(String(it.reason).indexOf(":") + 1))), signed, b === "compute_reservation" ? 1 : 0);
  }
  const rows = [...totals.entries()].map(([key, t]) => ({ key, cSats: r3(Math.max(0, t.cSats)), count: t.count })).filter((r) => r.cSats > 0);
  const total = rows.reduce((n, r) => n + r.cSats, 0);
  return {
    sinceMs: input.sinceMs,
    untilMs: nowMs,
    totalCSats: r3(total),
    categories: rows.map((r) => ({ ...r, pct: total > 0 ? Math.round((r.cSats / total) * 1000) / 10 : 0 })).sort((a, b) => b.cSats - a.cSats || SPEND_CATEGORIES.indexOf(a.key) - SPEND_CATEGORIES.indexOf(b.key)),
  };
}
