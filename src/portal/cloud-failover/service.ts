// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Cloud failover for desktop bits (docs/cloud-workspaces.md, Phase 1).
 *
 * A desktop bit whose Mac has been away for the grace period, with work due (its next run, or a
 * message from the web or the phone), continues as a *shadow cloud bit*: a row in the cloud bit
 * tables with `config.failover`, run by the cloud bit worker with the GitHub REST tools on the bit's
 * repository and the account's GitHub connection. One runner at a time: the cloud only queues work
 * while it holds the bit's lease (a compare-and-set keyed row, `cloudfailover:<userId>`), and hands
 * it back when the Mac returns (`cloud_handback`: hold, then release with the cloud's messages).
 *
 * Off unless CLOUD_FAILOVER_ENABLED=on. The status words (logic.ts runnerStatus) apply either way:
 * nothing says "offline".
 */

import { createHash } from "node:crypto";
import { CLOUD_FAILOVER_KEY_PREFIX } from "../account-admin.js";
import { cloudBranchSchema, type CloudBranch, type RemoteBotMessage, type RemoteBotSummary } from "../../common/bot-relay.js";
import type { BotSecrets } from "../cloud-bots/secrets.js";
import type { CloudBotStore } from "../cloud-bots/store.js";
import { DEFAULT_LIMITS, defaultColor, utcDayStart, type CloudBot, type CloudBotConfig, type CloudMessage } from "../cloud-bots/types.js";
import {
  DEFAULT_GRACE_MS,
  DEFAULT_MESSAGE_GRACE_MS,
  LEASE_TTL_MS,
  MAX_HOLD_MS,
  acquireLease,
  emptyAccountState,
  failoverBlock,
  githubRepoOf,
  leaseKey,
  leaseLive,
  nextDueAfter,
  parseAccountState,
  releaseLease,
  runnerStatus,
  updateLease,
  type FailoverAccountState,
  type Lease,
  type RunnerStatus,
} from "./logic.js";
import { boundTurn, type TurnDecision } from "../run-routing.js";

export const FAILOVER_KEY_PREFIX = CLOUD_FAILOVER_KEY_PREFIX;
/** The Mac app understands cloud_handback (its snapshot's features). */
export const HANDBACK_FEATURE = "cloud_handback";
/** The Mac app takes the cloud's branches on release and offers to pull them. */
export const BRANCH_FEATURE = "cloud_branch";
/** Messages handed back to the Mac at most, and characters each. */
const HANDBACK_MAX_MESSAGES = 30;
const HANDBACK_MESSAGE_CHARS = 4_000;
/** The Mac's last messages copied into a new failover as context. */
const SEED_MESSAGES = 20;

export interface FailoverMachine {
  agentId: string;
  machineName: string;
  online: boolean;
  controls: "on" | "view";
  reportedAtMs: number | null;
}

export interface MachineBots {
  machine: FailoverMachine;
  bots: RemoteBotSummary[];
  /** The Mac app's features from its snapshot (cloud_handback). */
  features?: string[];
}

export interface KeyedRows {
  getKeyedRow(key: string): Promise<{ state: unknown; version: number } | null>;
  compareAndSetKeyedRow(key: string, expectedVersion: number | null, state: unknown, nowMs: number): Promise<number | null>;
  listKeyedRows(prefix: string, limit?: number): Promise<Array<{ key: string; state: unknown; version: number }>>;
}

export interface FailoverConfig {
  enabled: boolean;
  /** Scheduled work waits this long after the Mac's last report (CLOUD_FAILOVER_GRACE_MINUTES). */
  graceMs: number;
  /** A message from the web or the phone waits this long (CLOUD_FAILOVER_MESSAGE_GRACE_MINUTES; default 2 min). */
  messageGraceMs?: number;
}

function minutesFromEnv(value: string | undefined, fallbackMs: number): number {
  const minutes = Number(value);
  return value !== undefined && value.trim() !== "" && Number.isFinite(minutes) && minutes >= 1 && minutes <= 24 * 60 ? Math.floor(minutes * 60_000) : fallbackMs;
}

export function failoverConfigFromEnv(env: Record<string, string | undefined> = process.env): FailoverConfig {
  return {
    enabled: /^(on|true|1|yes)$/i.test(String(env.CLOUD_FAILOVER_ENABLED ?? "").trim()),
    graceMs: minutesFromEnv(env.CLOUD_FAILOVER_GRACE_MINUTES, DEFAULT_GRACE_MS),
    messageGraceMs: minutesFromEnv(env.CLOUD_FAILOVER_MESSAGE_GRACE_MINUTES, DEFAULT_MESSAGE_GRACE_MS),
  };
}

export interface FailoverDeps {
  config: FailoverConfig;
  rows: KeyedRows;
  /** The account's GitHub connection (Sign in with GitHub, repo scope), or null. */
  githubToken: (userId: string) => Promise<string | null>;
  cloudStore: CloudBotStore;
  secrets: BotSecrets;
  runner?: { kick(): void } | null;
  now?: () => number;
  log?: { info: (o: object, msg: string) => void; warn: (o: object, msg: string) => void };
}

/** The routes' side: the account's machines with their bots, and a command to one machine. */
export interface FailoverIo {
  machinesFor(userId: string): Promise<MachineBots[]>;
  sendCommand(agentId: string, body: Record<string, unknown>): Promise<{ status: number; body: any }>;
}

/**
 * A shadow's daily budget: the desktop bit's (at most the cloud default), less what the desktop
 * reported spending today, so the Mac and its shadow together stay within the one budget. The day
 * boundaries differ (the Mac's local midnight, the cloud's UTC), so it is the Mac's last report's
 * figure; never below 0.001 (the limits must be positive: the runner then says the day is spent).
 */
export function shadowDayBudget(bot: Pick<RemoteBotSummary, "budgetCSatsPerDay" | "spentTodayCSats">): number {
  const cap = Math.min(DEFAULT_LIMITS.budgetCSatsPerDay, bot.budgetCSatsPerDay && bot.budgetCSatsPerDay > 0 ? bot.budgetCSatsPerDay : DEFAULT_LIMITS.budgetCSatsPerDay);
  const spent = Number.isFinite(bot.spentTodayCSats) && bot.spentTodayCSats > 0 ? bot.spentTodayCSats : 0;
  return Math.max(0.001, Number((cap - spent).toFixed(6)));
}

/** Fixed per account, machine and bot: the same shadow every time. */
export function shadowBotId(userId: string, agentId: string, botId: string): string {
  return `cfo_${createHash("sha256").update(`failover\n${userId}\n${agentId}\n${botId}`).digest("hex").slice(0, 16)}`;
}

interface AccountView {
  userId: string;
  state: FailoverAccountState;
  version: number | null;
  hasGithub: boolean;
  shadows: Map<string, CloudBot>;
  /** Shadows whose daily budget is spent. */
  spent: Set<string>;
  /** Shadows with a message from the web or the phone nobody answered yet. */
  pending: Set<string>;
}

export interface Answer {
  status: number;
  body: Record<string, unknown>;
}

export class CloudFailover {
  private readonly now: () => number;
  private io: FailoverIo | null = null;
  private sweeping = false;
  /** Messages to the cloud per account and minute (this portal machine), as for cloud bits. */
  private readonly sent = new Map<string, number[]>();

  constructor(private readonly d: FailoverDeps) {
    this.now = d.now ?? Date.now;
  }

  get enabled(): boolean {
    return this.d.config.enabled;
  }

  private get messageGraceMs(): number {
    return this.d.config.messageGraceMs ?? DEFAULT_MESSAGE_GRACE_MS;
  }

  attach(io: FailoverIo): void {
    this.io = io;
  }

  private key(userId: string) {
    return FAILOVER_KEY_PREFIX + userId;
  }

  /** The account's failover state, shadows and GitHub connection (one load per request). */
  private async load(userId: string, opts: { register?: boolean } = {}): Promise<AccountView> {
    const row = await this.d.rows.getKeyedRow(this.key(userId)).catch(() => null);
    let state = row ? parseAccountState(row.state) : emptyAccountState();
    let version = row ? row.version : null;
    // Seen with the flag on: the sweep looks after this account from now on.
    if (!row && opts.register && this.enabled) {
      const v = await this.d.rows.compareAndSetKeyedRow(this.key(userId), null, state, this.now()).catch(() => null);
      if (v !== null) version = v;
      else {
        const again = await this.d.rows.getKeyedRow(this.key(userId)).catch(() => null);
        if (again) {
          state = parseAccountState(again.state);
          version = again.version;
        }
      }
    }
    const [token, bots] = await Promise.all([
      this.enabled ? this.d.githubToken(userId).catch(() => null) : Promise.resolve(null),
      this.enabled ? this.d.cloudStore.listBots(userId).catch(() => [] as CloudBot[]) : Promise.resolve([] as CloudBot[]),
    ]);
    const shadows = new Map<string, CloudBot>();
    for (const b of bots) if (b.config.failover) shadows.set(b.id, b);
    const spent = new Set<string>();
    const pending = new Set<string>();
    const day = utcDayStart(this.now());
    await Promise.all(
      [...shadows.values()].map(async (b) => {
        const [u, waiting] = await Promise.all([this.d.cloudStore.usageSince(b.id, day).catch(() => null), this.pendingMessage(userId, b).catch(() => false)]);
        if (u && u.cSats >= b.config.limits.budgetCSatsPerDay) spent.add(b.id);
        if (waiting) pending.add(b.id);
      }),
    );
    return { userId, state, version, hasGithub: !!token, shadows, spent, pending };
  }

  private blockFor(view: AccountView, m: FailoverMachine, bot: RemoteBotSummary) {
    return failoverBlock({
      serverEnabled: this.enabled,
      accountEnabled: view.state.enabled,
      bot: bot as RemoteBotSummary & { remote?: string },
      machineControls: m.controls,
      hasGithubConnection: view.hasGithub,
      secretsEnabled: this.d.secrets.enabled,
      budgetSpent: view.spent.has(shadowBotId(view.userId, m.agentId, bot.id)),
    });
  }

  private statusFor(view: AccountView, m: FailoverMachine, bot: RemoteBotSummary): RunnerStatus {
    const lease = view.state.leases[leaseKey(m.agentId, bot.id)];
    return runnerStatus({
      machineName: m.machineName,
      online: m.online,
      lastHeardMs: m.reportedAtMs,
      nowMs: this.now(),
      graceMs: this.d.config.graceMs,
      messageGraceMs: this.messageGraceMs,
      pendingMessage: view.pending.has(shadowBotId(view.userId, m.agentId, bot.id)),
      block: this.blockFor(view, m, bot),
      cloudLease: this.enabled && leaseLive(lease, this.now()),
    });
  }

  /** `runner` for every bot in the list (and registers the account for the sweep). */
  async statuses(userId: string, machines: MachineBots[]): Promise<Map<string, RunnerStatus>> {
    const view = await this.load(userId, { register: machines.some((m) => m.bots.length > 0) });
    const out = new Map<string, RunnerStatus>();
    for (const m of machines) for (const b of m.bots) out.set(leaseKey(m.machine.agentId, b.id), this.statusFor(view, m.machine, b));
    return out;
  }

  /**
   * One bot's detail: its status, and while a shadow exists, the Mac's last messages followed by the
   * cloud's (never the context copied in; never a message the Mac already imported).
   */
  async detail(userId: string, m: FailoverMachine, bot: RemoteBotSummary): Promise<{ bot: RemoteBotSummary; runner: RunnerStatus }> {
    const view = await this.load(userId, { register: true });
    const runner = this.statusFor(view, m, bot);
    const shadow = view.shadows.get(shadowBotId(userId, m.agentId, bot.id));
    if (!shadow) return { bot, runner };
    const [{ items }, active] = await Promise.all([this.d.cloudStore.listMessages(userId, shadow.id, { limit: 30 }), this.d.cloudStore.activeRun(shadow.id)]);
    const tail = bot.tail ?? [];
    const imported = new Set(tail.map((x) => x.id));
    const from = tail.length ? tail[0].atMs : 0;
    const cloud: RemoteBotMessage[] = items
      .filter((x) => !x.meta?.seeded && x.createdAtMs >= from && !imported.has(`cloud-${x.id}`))
      .map((x) => ({ id: `cloud-${x.id}`, role: x.role, content: x.content, atMs: x.createdAtMs, ...(x.runId ? { runId: x.runId } : {}), ...(Array.isArray(x.meta?.steps) ? { steps: x.meta!.steps as RemoteBotMessage["steps"] } : {}) }));
    const merged = [...tail, ...cloud].sort((a, b) => a.atMs - b.atMs);
    const running = runner.state === "cloud" && active?.status === "running";
    return {
      bot: { ...bot, tail: merged, messageCount: (bot.messageCount ?? tail.length) + cloud.length, ...(running ? { status: "running", activity: "Running in the cloud" } : {}) },
      runner,
    };
  }

  /**
   * A bit's next turn by the one routing rule (run-routing.ts boundTurn): its desktop while it's
   * connected; else the cloud once the failover grace says so (a waiting message: the message grace;
   * a scheduled run: the full grace); else wait. The bot relay asks this too (routes/bots.ts).
   */
  turnFor(m: Pick<FailoverMachine, "agentId" | "online" | "reportedAtMs">, o: { nowMs?: number; pendingMessage?: boolean; nextDueMs?: number | null } = {}): TurnDecision {
    return boundTurn({ agentId: m.agentId, online: m.online, lastHeardMs: m.reportedAtMs, nowMs: o.nowMs ?? this.now(), graceMs: this.d.config.graceMs, messageGraceMs: this.messageGraceMs, pendingMessage: o.pendingMessage ?? true, nextDueMs: o.nextDueMs ?? null });
  }

  /**
   * A message from the web or the phone while the Mac is away: kept with the shadow and run in the
   * cloud now (past the grace period) or when the grace period ends. null: not for the cloud (the
   * Mac is online, or this bit can't fail over); the caller sends it to the Mac as before.
   */
  async message(userId: string, m: FailoverMachine, bot: RemoteBotSummary, content: string): Promise<Answer | null> {
    if (!this.enabled) return null;
    if (this.turnFor(m).where === "desktop") return null;
    const view = await this.load(userId, { register: true });
    const runner = this.statusFor(view, m, bot);
    if (!runner.canMessage) return null;
    const nowMs = this.now();
    const recent = (this.sent.get(userId) ?? []).filter((t) => nowMs - t < 60_000);
    if (recent.length >= 20) return { status: 429, body: { error: "rate_limited", message: "Too many messages; try again in a minute." } };
    this.sent.set(userId, [...recent, nowMs]);
    if (this.sent.size > 10_000) this.sent.delete(this.sent.keys().next().value!);
    const shadow = await this.ensureShadow(view, m, bot, null);
    const msg = await this.d.cloudStore.addMessage({ botId: shadow.id, userId, role: "user", content, runId: null, meta: { via: "web" }, createdAtMs: nowMs });
    if (this.turnFor(m, { nowMs }).where === "cloud") {
      await this.takeOver(userId, m, bot, "message").catch((err) => this.d.log?.warn({ err: (err as Error).message }, "cloud_failover_takeover_failed"));
    }
    const data = { queued: true, messageId: msg.id, cloud: true };
    return { status: 200, body: { ok: true, commandId: msg.id, result: { commandId: msg.id, status: "done", data } } };
  }

  /** Make or refresh the shadow from the Mac's last report (and seal the token under its id). */
  private async ensureShadow(view: AccountView, m: FailoverMachine, bot: RemoteBotSummary, token: string | null): Promise<CloudBot> {
    const id = shadowBotId(view.userId, m.agentId, bot.id);
    const nowMs = this.now();
    const existing = view.shadows.get(id) ?? (await this.d.cloudStore.getBot(view.userId, id));
    const repo = githubRepoOf(bot.repository) ?? githubRepoOf((bot as { remote?: string }).remote);
    const config: CloudBotConfig = {
      color: /^#[0-9a-fA-F]{6}$/.test(bot.color) ? bot.color : defaultColor(id),
      ...(bot.avatarShape ? { avatarShape: bot.avatarShape as CloudBotConfig["avatarShape"] } : {}),
      web: true,
      schedule: null,
      github: repo ? { repo, triggers: [] } : null,
      limits: {
        ...DEFAULT_LIMITS,
        budgetCSatsPerDay: shadowDayBudget(bot),
        maxRunsPerDay: Math.min(DEFAULT_LIMITS.maxRunsPerDay, bot.maxRunsPerDay > 0 ? bot.maxRunsPerDay : DEFAULT_LIMITS.maxRunsPerDay),
      },
      failover: { agentId: m.agentId, botId: bot.id, machineName: m.machineName, ...(existing?.config.failover?.seededThroughMs ? { seededThroughMs: existing.config.failover.seededThroughMs } : {}) },
    };
    const sealed = token && this.d.secrets.enabled ? this.d.secrets.encrypt(token, id) : undefined;
    const fields = { name: bot.name.slice(0, 60) || "Bit", role: (bot.role ?? "").slice(0, 80), instructions: (bot.instructions ?? "").slice(0, 8_000) };
    if (!existing) {
      const r = await this.d.cloudStore.createBot({ id, userId: view.userId, requestId: `failover:${m.agentId}:${bot.id}`.slice(0, 200), ...fields, compute: "auto", config, githubTokenSealed: sealed ?? null, nextRunAtMs: null, nextPollAtMs: null, nowMs });
      view.shadows.set(id, r.bot);
      return r.bot;
    }
    const updated = await this.d.cloudStore.updateBot(view.userId, id, { ...fields, config, ...(sealed !== undefined ? { githubTokenSealed: sealed } : {}) }, nowMs);
    const out = updated ?? existing;
    view.shadows.set(id, out);
    return out;
  }

  /** Save the state if nobody changed it meanwhile; false on a conflict (the caller tries next time). */
  private async save(view: AccountView, next: FailoverAccountState): Promise<boolean> {
    const v = await this.d.rows.compareAndSetKeyedRow(this.key(view.userId), view.version, next, this.now()).catch(() => null);
    if (v === null) return false;
    view.version = v;
    view.state = next;
    return true;
  }

  /**
   * The cloud takes the lease for one bit and queues its work. Fresh leases add an event and copy
   * the Mac's latest messages in as context. Returns the lease, or null (blocked, or another portal
   * machine changed the state first).
   */
  private async takeOver(userId: string, m: FailoverMachine, bot: RemoteBotSummary, why: "message" | "schedule", view0?: AccountView): Promise<Lease | null> {
    const view = view0 ?? (await this.load(userId));
    if (this.blockFor(view, m, bot)) return null;
    const token = await this.d.githubToken(userId).catch(() => null);
    if (!token) return null;
    const nowMs = this.now();
    const key = leaseKey(m.agentId, bot.id);
    const id = shadowBotId(userId, m.agentId, bot.id);
    const acquired = acquireLease(view.state, key, { nowMs, shadowBotId: id, machineName: m.machineName, nextDueMs: bot.nextRun?.atMs ?? null });
    if (!(await this.save(view, acquired.state))) return null;
    const shadow = await this.ensureShadow(view, m, bot, token);
    if (acquired.fresh) await this.seed(userId, shadow, m, bot, nowMs);
    await this.queue(userId, shadow, acquired.lease, bot, why, view);
    this.d.log?.info({ userId, agentId: m.agentId, botId: bot.id, epoch: acquired.lease.epoch, why }, "cloud_failover_takeover");
    return acquired.lease;
  }

  /** The event that starts a failover, and the Mac's latest messages (as context, never handed back). */
  private async seed(userId: string, shadow: CloudBot, m: FailoverMachine, bot: RemoteBotSummary, nowMs: number): Promise<void> {
    const through = shadow.config.failover?.seededThroughMs ?? 0;
    const fresh = (bot.tail ?? []).filter((x) => x.atMs > through && (x.role === "user" || x.role === "assistant" || x.role === "event")).slice(-SEED_MESSAGES);
    for (const x of fresh) {
      await this.d.cloudStore.addMessage({ botId: shadow.id, userId, role: x.role as CloudMessage["role"], content: String(x.content ?? "").slice(0, 20_000), runId: null, meta: { seeded: true }, createdAtMs: x.atMs });
    }
    const last = fresh.length ? fresh[fresh.length - 1].atMs : through;
    await this.d.cloudStore.addMessage({ botId: shadow.id, userId, role: "event", content: "Continuing in the cloud while its desktop app is away. Changes on that computer that aren't on GitHub aren't visible here.", runId: null, meta: { failover: true }, createdAtMs: Math.max(nowMs, last + 1) });
    if (last > through && shadow.config.failover) {
      await this.d.cloudStore.updateBot(userId, shadow.id, { config: { ...shadow.config, failover: { ...shadow.config.failover, seededThroughMs: last } } }, nowMs);
    }
  }

  /** Queue the shadow's run: an unanswered message, or a due scheduled run (then the next one is set). */
  private async queue(userId: string, shadow: CloudBot, lease: Lease, bot: RemoteBotSummary, why: "message" | "schedule", view: AccountView): Promise<void> {
    const nowMs = this.now();
    const store = this.d.cloudStore;
    if (why === "schedule") {
      const kind = bot.nextRun?.kind ?? "schedule";
      await store.addMessage({ botId: shadow.id, userId, role: "event", content: kind === "heartbeat" ? "Check-in (in the cloud)" : `Scheduled run (${bot.schedule || kind}, in the cloud)`, runId: null, meta: { trigger: "schedule" }, createdAtMs: nowMs });
      const next = nextDueAfter({ kind, dueMs: lease.nextDueMs ?? nowMs, nowMs, everyMs: everyMsOf(bot.schedule), heartbeatMinutes: bot.heartbeatMinutes });
      await this.save(view, updateLease(view.state, leaseKey(shadow.config.failover!.agentId, shadow.config.failover!.botId), lease.epoch, { nextDueMs: next }));
    }
    const { runId } = await store.enqueueRun({ userId, botId: shadow.id, trigger: why === "message" ? "message" : "schedule", source: why === "message" ? "" : "failover", nowMs });
    void runId;
    this.d.runner?.kick();
  }

  /** Whether the shadow has a message nobody answered and no run for it. */
  private async pendingMessage(userId: string, shadow: CloudBot | undefined): Promise<boolean> {
    if (!shadow) return false;
    const [{ items }, active] = await Promise.all([this.d.cloudStore.listMessages(userId, shadow.id, { limit: 1 }), this.d.cloudStore.activeRun(shadow.id)]);
    return !active && items.length > 0 && items[items.length - 1].role === "user";
  }

  /**
   * The Mac is back: stop the cloud's run, hold the Mac's own runs until it has stopped (Macs that
   * support it), then hand the cloud's messages back and let the lease go.
   */
  private async handBack(view: AccountView, mb: MachineBots, bot: RemoteBotSummary, lease: Lease): Promise<void> {
    const io = this.io!;
    const m = mb.machine;
    const userId = view.userId;
    const key = leaseKey(m.agentId, bot.id);
    const nowMs = this.now();
    const shadow = view.shadows.get(lease.shadowBotId);
    const active = shadow ? await this.d.cloudStore.activeRun(shadow.id) : null;
    if (active) await this.d.cloudStore.requestCancel(userId, lease.shadowBotId).catch(() => false);
    const accountId = `acct-${userId}`;
    const supports = (mb.features ?? []).includes(HANDBACK_FEATURE);
    if (supports && active) {
      // Hold the Mac's own runs until the cloud run has stopped (sent again at most once a minute).
      if (!lease.holdSentAtMs || nowMs - lease.holdSentAtMs > 60_000) {
        await io.sendCommand(m.agentId, { accountId, botId: bot.id, action: "cloud_handback", args: { state: "hold", epoch: lease.epoch, untilMs: nowMs + Math.min(MAX_HOLD_MS, 5 * 60_000), messages: [] } }).catch(() => null);
        await this.save(view, updateLease(view.state, key, lease.epoch, { holdSentAtMs: nowMs, untilMs: nowMs + LEASE_TTL_MS }));
      }
      return;
    }
    if (supports && shadow) {
      const { messages, branches } = await this.handbackMessages(userId, shadow, lease);
      const send = (args: Record<string, unknown>) => io.sendCommand(m.agentId, { accountId, botId: bot.id, action: "cloud_handback", args }).catch(() => ({ status: 502, body: {} }));
      const base = { state: "release", epoch: lease.epoch, messages };
      // The branches the cloud pushed, so the Mac can offer to pull them (Macs with "cloud_branch").
      const withBranches = branches.length && (mb.features ?? []).includes(BRANCH_FEATURE);
      let r = await send(withBranches ? { ...base, branches } : base);
      // A coordinator from before "branches" refuses the key: hand back without it rather than never.
      if (withBranches && r.status === 400) r = await send(base);
      if (r.status !== 200) return; // try again next sweep (the Mac ignores an epoch it already imported)
    }
    await this.save(view, releaseLease(view.state, key, lease.epoch));
    this.d.log?.info({ userId, agentId: m.agentId, botId: bot.id, epoch: lease.epoch, imported: supports }, "cloud_failover_handback");
  }

  /** What the cloud said during this lease, and the edgecoder/cloud/* branches its runs pushed (newest last). */
  private async handbackMessages(userId: string, shadow: CloudBot, lease: Lease) {
    const { items } = await this.d.cloudStore.listMessages(userId, shadow.id, { limit: 40 });
    const out: Array<{ id: string; role: "user" | "assistant" | "event"; content: string; atMs: number }> = [];
    const branches = new Map<string, CloudBranch>();
    for (const x of items) {
      if (x.meta?.seeded || x.createdAtMs < lease.sinceMs) continue;
      out.push({ id: x.id, role: x.role, content: x.content.length > HANDBACK_MESSAGE_CHARS ? `${x.content.slice(0, HANDBACK_MESSAGE_CHARS - 1)}…` : x.content, atMs: x.createdAtMs });
      const prs = Array.isArray(x.meta?.pullRequests) ? (x.meta!.pullRequests as Array<Record<string, unknown>>) : [];
      for (const p of prs) {
        const parsed = cloudBranchSchema.safeParse({
          branch: p?.branch,
          ...(typeof p?.url === "string" && p.url ? { url: p.url.slice(0, 500) } : {}),
          ...(typeof p?.number === "number" ? { number: p.number } : {}),
          ...(typeof p?.title === "string" ? { title: p.title.slice(0, 200) } : {}),
        });
        if (!parsed.success) continue;
        branches.delete(parsed.data.branch);
        branches.set(parsed.data.branch, parsed.data);
      }
    }
    return { messages: out.slice(-HANDBACK_MAX_MESSAGES), branches: [...branches.values()].slice(-5) };
  }

  /** One account: take over what's due, renew live leases, hand back to Macs that came back. */
  async sweepAccount(userId: string): Promise<void> {
    if (!this.io) return;
    const view = await this.load(userId);
    if (view.version === null) return;
    const machines = await this.io.machinesFor(userId);
    const nowMs = this.now();
    const seen = new Set<string>();
    for (const mb of machines) {
      const m = mb.machine;
      for (const bot of mb.bots) {
        const key = leaseKey(m.agentId, bot.id);
        seen.add(key);
        const lease = view.state.leases[key];
        if (this.turnFor(m, { nowMs, pendingMessage: false }).where === "desktop") {
          if (lease) await this.handBack(view, mb, bot, lease);
          continue;
        }
        const block = this.blockFor(view, m, bot);
        if (block) {
          if (lease) {
            await this.d.cloudStore.requestCancel(userId, lease.shadowBotId).catch(() => false);
            await this.save(view, releaseLease(view.state, key, lease.epoch));
          }
          continue;
        }
        const shadow = view.shadows.get(shadowBotId(userId, m.agentId, bot.id));
        const pending = await this.pendingMessage(userId, shadow);
        if (lease && leaseLive(lease, nowMs) && shadow) {
          const renewed = acquireLease(view.state, key, { nowMs, shadowBotId: shadow.id, machineName: m.machineName, nextDueMs: lease.nextDueMs });
          if (!(await this.save(view, renewed.state))) continue;
          const active = await this.d.cloudStore.activeRun(shadow.id);
          if (active) continue;
          if (pending) await this.queue(userId, shadow, renewed.lease, bot, "message", view);
          else if (renewed.lease.nextDueMs !== null && renewed.lease.nextDueMs <= nowMs) await this.queue(userId, shadow, renewed.lease, bot, "schedule", view);
          continue;
        }
        const nextDueMs = lease ? lease.nextDueMs : (bot.nextRun?.atMs ?? null);
        if (this.turnFor(m, { nowMs, pendingMessage: pending, nextDueMs }).where === "cloud") {
          await this.takeOver(userId, m, bot, pending ? "message" : "schedule", view).catch((err) => this.d.log?.warn({ err: (err as Error).message }, "cloud_failover_takeover_failed"));
        }
      }
    }
    // A lease whose bot no longer shows (deleted on the Mac, machine removed) ends when it runs out.
    for (const [key, lease] of Object.entries(view.state.leases)) {
      if (!seen.has(key) && !leaseLive(lease, nowMs)) await this.save(view, releaseLease(view.state, key, lease.epoch));
    }
  }

  /** Every account with a failover row (any portal machine; the lease's compare-and-set keeps it to one). */
  async sweep(limit = 500): Promise<void> {
    if (!this.enabled || !this.io || this.sweeping) return;
    this.sweeping = true;
    try {
      const rows = await this.d.rows.listKeyedRows(FAILOVER_KEY_PREFIX, limit);
      for (const r of rows) {
        const userId = r.key.slice(FAILOVER_KEY_PREFIX.length);
        if (!userId) continue;
        await this.sweepAccount(userId).catch((err) => this.d.log?.warn({ err: (err as Error).message }, "cloud_failover_sweep_failed"));
      }
    } finally {
      this.sweeping = false;
    }
  }

  start(intervalMs = 30_000): () => void {
    const t = setInterval(() => void this.sweep().catch(() => undefined), intervalMs);
    t.unref?.();
    return () => clearInterval(t);
  }

  /** The account's switch, for its settings. */
  async settings(userId: string): Promise<Answer> {
    const view = await this.load(userId);
    return { status: 200, body: { serverEnabled: this.enabled, enabled: view.state.enabled, github: view.hasGithub, graceMinutes: Math.round(this.d.config.graceMs / 60_000), messageGraceMinutes: Math.round(Math.min(this.d.config.graceMs, this.messageGraceMs) / 60_000) } };
  }

  async saveSettings(userId: string, enabled: boolean): Promise<Answer> {
    for (let i = 0; i < 3; i++) {
      const view = await this.load(userId);
      if (await this.save(view, { ...view.state, enabled })) return this.settings(userId);
    }
    return { status: 409, body: { error: "busy", message: "Try again." } };
  }
}

/** An "every N minutes/hours/days" schedule's period (the Mac's words), or null for daily and cron. */
export function everyMsOf(schedule: string | undefined): number | null {
  const m = /^\s*every\s+(\d+)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)\s*$/i.exec(schedule ?? "");
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  const ms = unit.startsWith("d") ? 86_400_000 : unit.startsWith("h") ? 3_600_000 : 60_000;
  return n > 0 ? n * ms : null;
}
