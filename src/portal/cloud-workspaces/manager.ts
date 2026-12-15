// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The portal's side of cloud workspaces (docs/cloud-workspaces.md, Phase 2): one Fly Machine per
 * workspace (one account, one Code session), made only by the Code failover (never through an API a
 * client can call), suspended after 10 minutes without a tool call, destroyed after 24 hours idle or
 * when the Mac takes the session back. The branch is the state.
 *
 * Each workspace has its own bearer secret: 32 random bytes, sealed in the portal database with
 * PORTAL_BOT_SECRETS_KEY (bound to the workspace id); the machine gets only its SHA-256. Calls go to
 * the executor through Fly's proxy (https://<app>.fly.dev, `fly-force-instance-id`), which starts a
 * suspended machine on the first request.
 *
 * Caps: CLOUD_WORKSPACES_MAX_PER_ACCOUNT live workspaces per account (2), CLOUD_WORKSPACES_MAX_TOTAL
 * across the service. Running time is metered and priced at CLOUD_WORKSPACES_CSATS_PER_VCPU_MINUTE;
 * with the session's model spend it counts towards the daily caps (logic.ts codeBlock), and it is
 * charged to the owner's wallet in batches (billing.ts): from the sweep, and on suspend and destroy.
 * A charge the wallet can't cover suspends the workspace.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { BotSecrets } from "../cloud-bots/secrets.js";
import type { SettleResult, WorkspaceBilling } from "./billing.js";
import type { FetchLike, FlyMachines } from "./fly.js";
import { idleAction, utcDay, workspaceCostCSats, type WorkspaceConfig } from "./logic.js";
import type { WorkspaceRow, WorkspaceStore } from "./store.js";

export interface WorkspaceManagerDeps {
  config: WorkspaceConfig;
  store: WorkspaceStore;
  /** null when FLY_WORKSPACES_TOKEN is unset: nothing is created. */
  fly: Pick<FlyMachines, "create" | "waitFor" | "start" | "suspend" | "destroy" | "get"> | null;
  secrets: BotSecrets;
  /** Charges running time to the wallet; null: metered only (no portal signing / tests). */
  billing?: WorkspaceBilling | null;
  /** Plans (src/portal/plans/): the account's workspaces at once, by its plan; null: config.maxPerAccount. */
  maxPerAccountFor?: (userId: string) => Promise<number | null>;
  /** Calls to the executor (tests: a fake). */
  fetch?: FetchLike;
  /** Where the executor is reached (default https://<app>.fly.dev). */
  executorBase?: string;
  now?: () => number;
  log?: { info: (o: object, msg: string) => void; warn: (o: object, msg: string) => void };
}

/**
 * `cloneFailed`: the repository was asked for but couldn't be cloned (no GitHub connection for a
 * private repository, no access, gone), so the workspace runs without it (an empty project).
 */
export type OpenResult = { ok: true; workspace: WorkspaceRow; created: boolean; cloneFailed?: string } | { ok: false; reason: "off" | "account_full" | "service_full" | "failed"; message: string };

export class ExecutorError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const binding = (id: string) => `workspace:${id}`;

export class WorkspaceManager {
  private readonly now: () => number;
  private readonly fetch: FetchLike;
  private sweeping = false;

  constructor(private readonly d: WorkspaceManagerDeps) {
    this.now = d.now ?? Date.now;
    this.fetch = d.fetch ?? ((url, init) => fetch(url, init) as never);
  }

  /** Workspaces can be made: the flag is on, Fly is set up and secrets can be sealed. */
  get available(): boolean {
    return this.d.config.enabled && !!this.d.fly && this.d.secrets.enabled && !!(this.d.executorBase ?? this.d.config.executorUrl);
  }

  get store(): WorkspaceStore {
    return this.d.store;
  }

  private get base(): string {
    return (this.d.executorBase ?? this.d.config.executorUrl).replace(/\/$/, "");
  }

  async counts(userId: string): Promise<{ account: number; total: number }> {
    const [account, total] = await Promise.all([this.d.store.countLive(userId), this.d.store.countLive()]);
    return { account, total };
  }

  /** Today's spend (workspace time and model calls) of the session and of the account. */
  async spentToday(userId: string, sessionKey: string): Promise<{ session: number; account: number }> {
    const day = utcDay(this.now());
    const [session, account] = await Promise.all([this.d.store.spentToday(userId, day, sessionKey), this.d.store.spentToday(userId, day)]);
    return { session, account };
  }

  /**
   * The session's workspace, made (and its repository cloned) if it has none. The caller holds the
   * session's lease. `token` is the account's GitHub connection, used for the clone only. An empty
   * `repo` (a session started with no repository) gets an empty git repository instead (/v1/init).
   *
   * `repoless`: when the clone fails (a private repository and no GitHub connection, no access), the
   * same machine gets an empty git repository instead and the turn still runs (`cloneFailed` says
   * why; the row's repo is then empty). `evictable`: the account's own workspaces that may go to make
   * room under its cap (no turn running in them), least recently used first.
   */
  async open(input: { userId: string; sessionKey: string; repo: string; branch: string | null; workBranch: string; leaseEpoch: number; token: string | null; repoless?: boolean; evictable?: (ws: WorkspaceRow) => boolean }): Promise<OpenResult> {
    if (!this.available) return { ok: false, reason: "off", message: "Cloud workspaces aren't set up on this server." };
    const existing = await this.d.store.liveForSession(input.userId, input.sessionKey);
    if (existing) {
      await this.d.store.update(existing.id, { leaseEpoch: input.leaseEpoch });
      return { ok: true, workspace: { ...existing, leaseEpoch: input.leaseEpoch }, created: false };
    }
    let { account, total } = await this.counts(input.userId);
    const maxPerAccount = (await this.d.maxPerAccountFor?.(input.userId).catch(() => null)) ?? this.d.config.maxPerAccount;
    if (account >= maxPerAccount && input.evictable) {
      // Idle workspaces of the account's other sessions make room (their branches are pushed; a later turn makes one anew).
      const idle = (await this.d.store.listLiveForUser(input.userId)).filter((w) => w.sessionKey !== input.sessionKey && input.evictable!(w))
        // Ones with a repository first (their work is pushed to GitHub); one without keeps commits only
        // in the workspace, so it goes last. Then least recently used first.
        .sort((a, b) => Number(!a.repo) - Number(!b.repo) || a.lastUsedAtMs - b.lastUsedAtMs);
      for (const w of idle.slice(0, account - maxPerAccount + 1)) {
        await this.destroy(w.id).catch((err) => this.d.log?.warn({ workspace: w.id, err: (err as Error).message.slice(0, 200) }, "cloud_workspace_evict_failed"));
        this.d.log?.info({ workspace: w.id }, "cloud_workspace_evicted");
      }
      ({ account, total } = await this.counts(input.userId));
    }
    if (account >= maxPerAccount) return { ok: false, reason: "account_full", message: "Your other sessions are running in the cloud; send it again when one finishes." };
    if (total >= this.d.config.maxTotal) return { ok: false, reason: "service_full", message: "The cloud is full right now." };

    const id = `ws_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const secret = randomBytes(32).toString("base64url");
    const nowMs = this.now();
    const row: WorkspaceRow = {
      id, userId: input.userId, sessionKey: input.sessionKey, machineId: null, state: "creating",
      secretSealed: this.d.secrets.encrypt(secret, binding(id)), leaseEpoch: input.leaseEpoch, repo: input.repo, branch: input.branch,
      workBranch: input.workBranch, createdAtMs: nowMs, lastUsedAtMs: nowMs, runningSinceMs: null, runningMs: 0, costCSats: 0,
      dayStartMs: utcDay(nowMs), dayCSats: 0, endedAtMs: null,
    };
    // Another portal machine may have made it meanwhile (the unique index on live sessions).
    if (!(await this.d.store.insert(row))) {
      const raced = await this.d.store.liveForSession(input.userId, input.sessionKey);
      return raced ? { ok: true, workspace: raced, created: false } : { ok: false, reason: "failed", message: "Couldn't record the workspace." };
    }
    try {
      const m = await this.d.fly!.create({
        name: id.replace(/_/g, "-"),
        region: this.d.config.region,
        image: this.d.config.image,
        env: {
          WORKSPACE_ID: id,
          WORKSPACE_TOKEN_SHA256: createHash("sha256").update(secret).digest("hex"),
          // Phase 2b: the sandboxed shell, and the package registries in the egress proxy.
          ...(this.d.config.shell ? { WORKSPACE_SHELL: "on", WORKSPACE_EGRESS_PACKAGES: "on" } : {}),
        },
        // Ids only: no account email, repository or file names in Fly's records.
        metadata: { edgecoder_workspace: id },
      });
      await this.d.store.update(id, { machineId: m.id });
      await this.d.fly!.waitFor(m.id, "started", 60);
      const started = this.now();
      await this.d.store.update(id, { state: "running", runningSinceMs: started, lastUsedAtMs: started });
      const ready = { ...row, machineId: m.id, state: "running" as const, runningSinceMs: started, lastUsedAtMs: started };
      // "started" is the VM, not the executor: Fly's proxy resets connections until it listens.
      await this.untilReachable(ready);
      let cloneFailed: string | undefined;
      if (input.repo) {
        try {
          await this.call(ready, "/v1/clone", { repo: input.repo, branch: input.branch, workBranch: input.workBranch, token: input.token ?? "" }, 300_000);
        } catch (err) {
          // Not cloned: the turn runs anyway, in an empty project on the same machine.
          if (!input.repoless || !(err instanceof ExecutorError) || err.status >= 500 && err.code !== "clone_failed") throw err;
          cloneFailed = err.message.slice(0, 200);
        }
      }
      if (!input.repo || cloneFailed !== undefined) {
        await this.call(ready, "/v1/init", { workBranch: input.workBranch }, 60_000);
        if (cloneFailed !== undefined) {
          await this.d.store.update(id, { repo: "" });
          ready.repo = "";
        }
      }
      this.d.log?.info({ workspace: id, machine: m.id, repoless: !ready.repo }, "cloud_workspace_created");
      return { ok: true, workspace: ready, created: true, ...(cloneFailed !== undefined ? { cloneFailed } : {}) };
    } catch (err) {
      this.d.log?.warn({ workspace: id, err: (err as Error).message.slice(0, 200) }, "cloud_workspace_create_failed");
      await this.destroy(id).catch(() => undefined);
      return { ok: false, reason: "failed", message: "The cloud workspace couldn't start." };
    }
  }

  /**
   * Wait until the executor answers through Fly's proxy (any answer, even an error, means it
   * listens); connection errors are retried for up to `timeoutMs`.
   */
  private async untilReachable(ws: WorkspaceRow, timeoutMs = 45_000): Promise<void> {
    const until = this.now() + timeoutMs;
    for (let i = 0; ; i++) {
      try {
        await this.call(ws, "/v1/git/status", {}, 10_000);
        return;
      } catch (err) {
        // The executor's own answer (it listens). Fly's proxy answers 502/503 with no error code of its
        // own while the machine's executor isn't listening yet: waited on like a reset connection.
        if (err instanceof ExecutorError && (err.status < 500 || err.code !== "failed")) return;
        if (this.now() >= until) throw err;
        await new Promise((r) => setTimeout(r, Math.min(500 * (i + 1), 2_000)));
      }
    }
  }

  /** One executor call (starting a suspended workspace first). Throws ExecutorError on an error answer. */
  async call<T = Record<string, unknown>>(ws: WorkspaceRow, route: string, body: Record<string, unknown>, timeoutMs = 120_000): Promise<T> {
    if (!ws.machineId || ws.state === "destroyed") throw new ExecutorError(410, "gone", "The workspace is gone.");
    const secret = this.d.secrets.decrypt(ws.secretSealed, binding(ws.id));
    if (!secret) throw new ExecutorError(500, "secret", "The workspace's secret doesn't open.");
    const nowMs = this.now();
    const resumed = ws.state === "suspended";
    if (resumed) {
      // Fly's proxy would start it too; starting it here meters the time from now.
      await this.d.fly?.start(ws.machineId).catch(() => undefined);
      await this.d.fly?.waitFor(ws.machineId, "started", 60).catch(() => undefined);
      ws.state = "running";
      ws.runningSinceMs = this.now();
    }
    ws.lastUsedAtMs = nowMs;
    // One write per call: the use time, and the restart when it was suspended.
    await this.d.store.update(ws.id, resumed ? { state: "running", runningSinceMs: ws.runningSinceMs, lastUsedAtMs: nowMs } : { lastUsedAtMs: nowMs });
    const res = await this.fetch(`${this.base}${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", "fly-force-instance-id": ws.machineId },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const out = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.status !== 200) throw new ExecutorError(res.status, String(out.error ?? "failed"), String(out.message ?? `workspace answered ${res.status}`).slice(0, 300));
    return out as T;
  }

  /** Running time since it was last metered, priced, added to the row (and today's spend). */
  private async meter(ws: WorkspaceRow, untilMs: number, extraCSats = 0): Promise<WorkspaceRow> {
    const fresh = (await this.d.store.get(ws.id)) ?? ws;
    const ranMs = fresh.state === "running" && fresh.runningSinceMs ? Math.max(0, untilMs - fresh.runningSinceMs) : 0;
    const add = workspaceCostCSats(ranMs, this.d.config.cSatsPerVcpuMinute) + Math.max(0, extraCSats);
    const day = utcDay(untilMs);
    const patch = {
      runningMs: fresh.runningMs + ranMs,
      runningSinceMs: fresh.state === "running" ? untilMs : fresh.runningSinceMs,
      costCSats: Math.round((fresh.costCSats + add) * 1000) / 1000,
      dayStartMs: day,
      dayCSats: Math.round(((fresh.dayStartMs === day ? fresh.dayCSats : 0) + add) * 1000) / 1000,
    };
    await this.d.store.update(ws.id, patch);
    return { ...fresh, ...patch };
  }

  /** Model spend for a turn, counted with the workspace's time towards the daily caps. */
  async addModelCost(workspaceId: string, cSats: number): Promise<void> {
    const ws = await this.d.store.get(workspaceId);
    if (ws && cSats > 0) await this.meter(ws, this.now(), cSats);
  }

  get billing(): WorkspaceBilling | null {
    return this.d.billing ?? null;
  }

  /** Charge what is metered (never throws: a failed charge stays pending for the next sweep). */
  private async charge(ws: WorkspaceRow, opts: { final?: boolean; ended?: boolean }): Promise<SettleResult | null> {
    if (!this.d.billing) return null;
    try {
      return await this.d.billing.settle(ws, opts);
    } catch (err) {
      this.d.log?.warn({ workspace: ws.id, err: (err as Error).message.slice(0, 200) }, "cloud_workspace_charge_failed");
      return null;
    }
  }

  async suspend(id: string, why: "idle" | "wallet" = "idle"): Promise<void> {
    const ws = await this.d.store.get(id);
    if (!ws || ws.state !== "running") return;
    const nowMs = this.now();
    await this.charge(await this.meter(ws, nowMs), { final: true });
    if (ws.machineId) await this.d.fly?.suspend(ws.machineId);
    await this.d.store.update(id, { state: "suspended", runningSinceMs: null });
    this.d.log?.info({ workspace: id, why }, "cloud_workspace_suspended");
  }

  /** Destroy the machine (the row stays for its cost). Safe to repeat. */
  async destroy(id: string): Promise<void> {
    const ws = await this.d.store.get(id);
    if (!ws || ws.state === "destroyed") return;
    const nowMs = this.now();
    await this.charge(await this.meter(ws, nowMs), { final: true, ended: true });
    if (ws.machineId) await this.d.fly?.destroy(ws.machineId);
    await this.d.store.update(id, { state: "destroyed", runningSinceMs: null, endedAtMs: nowMs, secretSealed: null });
    this.d.log?.info({ workspace: id }, "cloud_workspace_destroyed");
  }

  /** The Mac took the session back: its workspace goes. */
  async destroyForSession(userId: string, sessionKey: string): Promise<void> {
    const ws = await this.d.store.liveForSession(userId, sessionKey);
    if (ws) await this.destroy(ws.id);
  }

  /** The account is being deleted (account-deletion.ts): every live workspace of it goes. Safe to repeat. */
  async destroyAllForUser(userId: string): Promise<number> {
    const mine = await this.d.store.listLiveForUser(userId);
    for (const ws of mine) await this.destroy(ws.id);
    return mine.length;
  }

  /** Meter running workspaces, suspend idle ones (10 min), destroy long-idle ones (24 h). */
  async sweep(busy: (ws: WorkspaceRow) => boolean = () => false): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const nowMs = this.now();
      for (const ws of await this.d.store.listLive(500)) {
        const action = idleAction({ state: ws.state, lastUsedAtMs: ws.lastUsedAtMs, nowMs, busy: busy(ws) });
        try {
          if (action === "destroy") await this.destroy(ws.id);
          else if (action === "suspend") await this.suspend(ws.id);
          else if (ws.state === "running") {
            const charged = await this.charge(await this.meter(ws, nowMs), {});
            // The wallet couldn't cover the time: stop the machine (the session says the balance is spent).
            if (charged?.walletSpent) await this.suspend(ws.id, "wallet");
          } else if (ws.state === "creating" && nowMs - ws.createdAtMs > 10 * 60_000) await this.destroy(ws.id);
        } catch (err) {
          this.d.log?.warn({ workspace: ws.id, err: (err as Error).message.slice(0, 200) }, "cloud_workspace_sweep_failed");
        }
      }
      // Charges whose answer was lost (also of workspaces destroyed since) go again with their key.
      await this.d.billing?.retryPending().catch((err) => this.d.log?.warn({ err: (err as Error).message.slice(0, 200) }, "cloud_workspace_charge_retry_failed"));
    } finally {
      this.sweeping = false;
    }
  }
}
