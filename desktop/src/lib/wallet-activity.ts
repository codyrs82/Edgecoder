// The Wallet's Activity, Usage and plan budget as the desktop shows them (docs/wallet-activity.md).
// Pure: the coordinator's items (one per model call, job, web call, workspace day or ledger row)
// in words, with the one short line each row shows and the details its expand shows.

import { activityText, fmtNum, reasonText } from "./wallet-format";

export interface SpendOriginView {
  kind: "chat" | "code" | "cloud-code" | "bit" | "api" | "helper";
  id?: string;
  title?: string;
  machine?: string;
  parentId?: string;
  parentTitle?: string;
  encrypted?: boolean;
}

export interface ActivityItem {
  id: string;
  kind: "model_call" | "code_job" | "web_search" | "page_read" | "cloud_workspace" | "entry";
  type: "spend" | "earn";
  cSats: number;
  reason: string;
  atMs: number;
  rows?: number;
  status?: "in_progress";
  taskId?: string;
  setAsideCSats?: number;
  extraCSats?: number;
  returnedCSats?: number;
  failed?: boolean;
  origin?: SpendOriginView;
  model?: string;
  computeClass?: string;
  where?: { label: string; own: boolean; hardware?: string; region?: string; city?: string };
  promptTokens?: number;
  outputTokens?: number;
  cachedPromptTokens?: number;
  durationMs?: number;
  basis?: "tokens" | "power_floor" | "per_second";
  routing?: string;
  minutes?: number;
  coordinator?: string;
  bucket?: "plan";
  expiresAtMs?: number;
}

/** An older coordinator's ledger row (`recent`). */
export interface LedgerRowView { type: string; cSats: number; reason: string; taskId?: string; atMs: number; coordinator?: string }

/** `items` when the coordinator sends them, else the older rows as one item each. */
export function activityList(items: ActivityItem[] | null | undefined, recent: LedgerRowView[] | null | undefined): ActivityItem[] {
  if (Array.isArray(items)) return items;
  return (recent ?? []).map((r, i) => ({
    id: `row:${r.atMs}:${i}`, kind: "entry" as const, type: r.type === "earn" ? ("earn" as const) : ("spend" as const), cSats: Math.abs(Number(r.cSats) || 0),
    reason: r.reason, atMs: r.atMs, ...(r.taskId ? { taskId: r.taskId } : {}), ...(r.coordinator ? { coordinator: r.coordinator } : {}),
  }));
}

export const CLASS_LABEL: Record<string, string> = { cpu: "CPU", apple: "Apple silicon", gpu: "GPU", "gpu.dc": "Datacenter GPU", cloud: "Cloud hosted" };
export const CATEGORY_LABEL: Record<string, string> = { ...CLASS_LABEL, workspace: "Cloud workspace time", web: "Web tools", other: "Other" };
export const categoryLabel = (k: string) => CATEGORY_LABEL[k] ?? k;
export const classLabel = (c: string | undefined) => (c ? CLASS_LABEL[c] ?? c : "");

const KIND_TITLE: Record<string, string> = { model_call: "Model call", code_job: "Code job", web_search: "Web search", page_read: "Page read", cloud_workspace: "Cloud workspace time" };

/** "Model call", "Web search", or the ledger row's words. */
export function itemTitle(it: ActivityItem): string {
  if (it.kind !== "entry") return KIND_TITLE[it.kind];
  if (/^tool:web_search_refund/.test(it.reason)) return "Web search refunded";
  if (/^tool:read_page_refund/.test(it.reason)) return "Page read refunded";
  return activityText({ reason: it.reason, coordinator: it.coordinator });
}

/** What spent it: "BTIG proposal", "Encrypted chat", "Code on Cody's Mac", "Helper of BTIG proposal". */
export function originName(o: SpendOriginView | undefined): string {
  if (!o) return "";
  if (o.encrypted && o.kind !== "helper") return "Encrypted chat";
  switch (o.kind) {
    case "chat": return o.title ?? "Chat";
    case "code": return o.title ?? (o.machine ? `Code on ${o.machine}` : "Code");
    case "cloud-code": return o.title ?? "Code in the cloud";
    case "bit": return o.title ?? "Bit";
    case "api": return o.title ? `API key ${o.title}` : "API key";
    case "helper": {
      const parent = o.encrypted ? "Encrypted chat" : o.parentTitle ?? "a session";
      return o.title && !o.encrypted ? `${o.title} · Helper of ${parent}` : `Helper of ${parent}`;
    }
  }
  return "";
}

/** "Chat", "Code on Cody's Mac", "Code in the cloud", "Bit", "API key", "Helper". */
export function originKindLabel(o: SpendOriginView | undefined): string {
  if (!o) return "";
  if (o.kind === "code") return o.machine ? `Code on ${o.machine}` : "Code";
  return ({ chat: "Chat", "cloud-code": "Code in the cloud", bit: "Bit", api: "API key", helper: "Helper" } as Record<string, string>)[o.kind] ?? "";
}

const shorten = (s: string, n = 40) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The row's one short line: what spent it · model · class (or "your machine"). Empty when there is nothing to say. */
export function itemSecondary(it: ActivityItem): string {
  const parts: string[] = [];
  const name = originName(it.origin);
  if (name) parts.push(shorten(name));
  if (it.model && it.model !== "auto") parts.push(it.model);
  if (it.where?.own) parts.push("your machine");
  else if (it.computeClass) parts.push(classLabel(it.computeClass));
  if (it.kind === "cloud_workspace" && it.minutes !== undefined) parts.push(`${fmtNum(it.minutes, 1)} min`);
  if (it.failed) parts.push("failed");
  return parts.join(" · ");
}

/** "−9.42", "+27", or "in progress (set aside 36.449)". */
export function itemAmount(it: ActivityItem): string {
  if (it.status === "in_progress") return `in progress (set aside ${fmtNum(it.setAsideCSats ?? it.cSats, 3)})`;
  return `${it.type === "earn" ? "+" : "−"}${fmtNum(Math.abs(it.cSats), 3)}`;
}

const BASIS: Record<string, string> = { tokens: "by tokens", power_floor: "power floor", per_second: "per second" };
const secs = (ms: number) => (ms < 60_000 ? `${fmtNum(ms / 1000, 1)} s` : `${fmtNum(ms / 60_000, 1)} min`);

/** The expand's lines, as [label, value]. */
export function itemDetails(it: ActivityItem): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (it.origin) {
    out.push(["Used by", originName(it.origin)]);
    const kind = originKindLabel(it.origin);
    if (kind && kind !== originName(it.origin)) out.push(["Kind", kind]);
  }
  if (it.model) out.push(["Model", it.model]);
  const where = [it.computeClass ? classLabel(it.computeClass) : "", it.where ? (it.where.own ? "your machine" : it.where.label) : "", it.where?.city ?? it.where?.region ?? ""].filter(Boolean).join(" · ");
  if (where) out.push(["Ran on", where]);
  if (it.where?.hardware) out.push(["Hardware", it.where.hardware]);
  if (it.promptTokens !== undefined || it.outputTokens !== undefined) {
    out.push(["Tokens", `${fmtNum(it.promptTokens ?? 0, 0)} in · ${fmtNum(it.outputTokens ?? 0, 0)} out${it.cachedPromptTokens ? ` · ${fmtNum(it.cachedPromptTokens, 0)} cached` : ""}`]);
  }
  if (it.durationMs) out.push(["Time", secs(it.durationMs)]);
  if (it.basis) out.push(["Priced", BASIS[it.basis] ?? it.basis]);
  if (it.routing) out.push(["Auto", it.routing]);
  if (it.minutes !== undefined) out.push(["Minutes", fmtNum(it.minutes, 1)]);
  if (it.setAsideCSats !== undefined) out.push(["Set aside", `${fmtNum(it.setAsideCSats, 3)} cSats`]);
  if (it.extraCSats) out.push(["Taken at settle", `${fmtNum(it.extraCSats, 3)} cSats`]);
  if (it.returnedCSats !== undefined) out.push(["Returned", `${fmtNum(it.returnedCSats, 3)} cSats`]);
  if (it.kind === "entry" && !out.length) out.push(["Entry", reasonText(it.reason)]);
  return out;
}

export interface ActivityGroup { key: string; label: string; count: number; cSats: number; items: ActivityItem[] }

/** Spends grouped by what spent them (chat, session, Bit…): "BTIG proposal · 12 calls · 48.3 cSats". Newest group first. */
export function groupByOrigin(items: ActivityItem[], sinceMs = 0): ActivityGroup[] {
  const groups = new Map<string, ActivityGroup>();
  for (const it of items) {
    if (it.atMs < sinceMs || it.type !== "spend") continue;
    const o = it.origin;
    const key = o ? `${o.kind}:${o.id ?? originName(o)}` : "other";
    const g = groups.get(key) ?? { key, label: o ? originName(o) : "Other", count: 0, cSats: 0, items: [] };
    g.count++;
    g.cSats += it.cSats;
    g.items.push(it);
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => ({ ...g, cSats: Number(g.cSats.toFixed(3)) })).sort((a, b) => (b.items[0]?.atMs ?? 0) - (a.items[0]?.atMs ?? 0));
}

/** "BTIG proposal · 12 calls · 48.3 cSats". */
export function groupLine(g: ActivityGroup): string {
  return `${shorten(g.label)} · ${g.count} ${g.count === 1 ? "call" : "calls"} · ${fmtNum(g.cSats, 3)} cSats`;
}

export interface SpendCategoryView { key: string; cSats: number; pct: number; count?: number }
export interface WalletSpendView { sinceMs: number | null; untilMs: number | null; totalCSats: number | null; categories: SpendCategoryView[] | null }

/** The plan's current period start (monthly: a month before its end), else the first of this month (local time). */
export function usagePeriodStart(plan: { termEndMs?: number | null; tier?: string | null } | null | undefined, nowMs = Date.now()): { sinceMs: number; label: string } {
  if (plan?.termEndMs && plan.tier && plan.tier !== "free" && plan.termEndMs > nowMs) {
    const d = new Date(plan.termEndMs);
    d.setMonth(d.getMonth() - 1);
    if (d.getTime() <= nowMs) return { sinceMs: d.getTime(), label: "This plan period" };
  }
  const n = new Date(nowMs);
  return { sinceMs: new Date(n.getFullYear(), n.getMonth(), 1).getTime(), label: "This month" };
}

/** What the plan's cSats left cover at today's prices: hours per class, and cloud workspace hours. */
export function planCoverage(planCSats: number, classes: Record<string, { cSatsPerSecondBaseTier?: number }> | null | undefined, workspaceCSatsPerHour: number | null | undefined): Array<{ key: string; label: string; hours: number }> {
  const out: Array<{ key: string; label: string; hours: number }> = [];
  if (!(planCSats > 0)) return out;
  for (const k of ["cpu", "gpu", "apple", "gpu.dc"]) {
    const rate = Number(classes?.[k]?.cSatsPerSecondBaseTier);
    if (rate > 0) out.push({ key: k, label: CLASS_LABEL[k], hours: planCSats / rate / 3600 });
  }
  if (workspaceCSatsPerHour && workspaceCSatsPerHour > 0) out.push({ key: "workspace", label: "Cloud workspace", hours: planCSats / workspaceCSatsPerHour });
  return out;
}

/** "≈ 12 h", "≈ 1.5 h", "≈ 2,400 h". */
export function hoursText(h: number): string {
  return `≈ ${fmtNum(h, h < 10 ? 1 : 0)} h`;
}

/** The chat-turn fields that name a chat in the Activity: its title, or only that it is encrypted (no title then). */
export function chatSpendFields(title: string | null | undefined, e2eOn: boolean): { chatTitle?: string; chatEncrypted?: true } {
  if (e2eOn) return { chatEncrypted: true };
  const t = (title ?? "").trim();
  return t && t !== "New chat" ? { chatTitle: t.slice(0, 80) } : {};
}

/** The Plan card (Settings > Wallet): the plan, its dates and this month's allowance in words. */
export interface PlanCardView {
  title: string;
  /** "Renews on 2026-12-31", "Ends on …", "Ended; renew by …"; null on Free. */
  dateLine: string | null;
  autoRenew: boolean | null;
  /** This month's allowance: used and left (cSats), and the share used (0..1); null without one. */
  allowance: { usedCSats: number; leftCSats: number; monthCSats: number; usedShare: number; resetsOn: string | null } | null;
  changeLine: string | null;
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const tierWord = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

export function planCard(p: {
  tier: string | null; label?: string; cycle: string | null; termEndMs: number | null; inGrace: boolean; graceEndsMs: number | null;
  autoRenew: boolean; pendingChange: { tier: string; cycle: string } | null; next: { tier: string; startMs: number } | null;
  allowance: { planCSats: number | null; monthCSats: number | null; monthEndMs: number | null } | null;
}): PlanCardView {
  const tier = p.tier ?? "free";
  const name = p.label ?? tierWord(tier);
  const paid = tier !== "free" && p.termEndMs !== null;
  const title = paid && p.cycle ? `${name} · ${p.cycle === "annual" ? "annual" : "monthly"}` : name;
  let dateLine: string | null = null;
  if (paid) {
    const end = p.termEndMs!;
    if (p.inGrace) dateLine = p.graceEndsMs ? `Ended; renew by ${isoDay(p.graceEndsMs)}` : "Ended";
    else if (p.next) dateLine = `Renewed; next term from ${isoDay(p.next.startMs)}`;
    else if (p.autoRenew && !p.pendingChange) dateLine = `Renews on ${isoDay(end)}`;
    else dateLine = `Ends on ${isoDay(end)}`;
  }
  const pc = p.pendingChange;
  const changeLine = paid && pc ? `Changes to ${tierWord(pc.tier)}${pc.tier !== "free" ? ` (${pc.cycle})` : ""} at the renewal` : null;
  let allowance: PlanCardView["allowance"] = null;
  const a = p.allowance;
  if (paid && a && typeof a.monthCSats === "number" && a.monthCSats > 0 && typeof a.planCSats === "number") {
    // Spends take the oldest plan cSats first: last month's rollover goes before this month's allowance.
    const leftCSats = Math.max(0, Math.min(a.planCSats, a.monthCSats));
    const usedCSats = a.monthCSats - leftCSats;
    allowance = { usedCSats, leftCSats, monthCSats: a.monthCSats, usedShare: usedCSats / a.monthCSats, resetsOn: a.monthEndMs ? isoDay(a.monthEndMs) : null };
  }
  return { title, dateLine, autoRenew: paid ? p.autoRenew : null, allowance, changeLine };
}

/** The account's plan from GET /portal/api/plans (src/portal/plans/service.ts view); buying is on the web. */
export interface PlanStateView {
  enabled: boolean;
  tier: string | null;
  label?: string;
  cycle: "monthly" | "annual" | null;
  termEndMs: number | null;
  inGrace: boolean;
  graceEndsMs: number | null;
  autoRenew: boolean;
  /** A downgrade or change of cycle taking effect at the renewal. */
  pendingChange: { tier: string; cycle: string } | null;
  /** A renewal already paid. */
  next: { tier: string; cycle: string; startMs: number } | null;
  notice: string | null;
  /** Plan cSats left (rollover included), this month's allowance and when the month ends. */
  allowance: { planCSats: number | null; monthCSats: number | null; monthEndMs: number | null } | null;
}

/** The fields the apps show from the Plans API answer (tolerant of older portals). */
export function parsePlanState(raw: unknown): PlanStateView | null {
  const j = (raw ?? {}) as { enabled?: unknown; current?: Record<string, unknown>; notice?: unknown; allowance?: Record<string, unknown> | null };
  const c = j.current;
  if (!c || typeof c !== "object") return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  const pc = c.pendingChange as { tier?: unknown; cycle?: unknown } | null | undefined;
  const nx = c.next as { tier?: unknown; cycle?: unknown; startMs?: unknown } | null | undefined;
  const cycle = str(c.cycle);
  const label = str(c.label);
  const a = j.allowance;
  return {
    enabled: j.enabled !== false,
    tier: str(c.tier),
    ...(label ? { label } : {}),
    cycle: cycle === "monthly" || cycle === "annual" ? cycle : null,
    termEndMs: num(c.termEndMs),
    inGrace: c.inGrace === true,
    graceEndsMs: num(c.graceEndsMs),
    autoRenew: c.autoRenew === true,
    pendingChange: pc && str(pc.tier) && str(pc.cycle) ? { tier: str(pc.tier)!, cycle: str(pc.cycle)! } : null,
    next: nx && str(nx.tier) && num(nx.startMs) !== null ? { tier: str(nx.tier)!, cycle: str(nx.cycle) ?? "", startMs: num(nx.startMs)! } : null,
    notice: str(j.notice),
    allowance: a && typeof a === "object" ? { planCSats: num(a.planCSats), monthCSats: num(a.monthCSats), monthEndMs: num(a.monthEndMs) } : null,
  };
}
