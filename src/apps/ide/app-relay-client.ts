// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * This app's own relay to the account it is signed in to (src/portal/app-relay.ts has the portal's
 * half). Owner, 2026-12-01: the signed-in account is the identity. The desktop app tells the provider
 * who is signed in (PUT /v1/ide/app/identity: the account, the app's portal session, its device id);
 * from then on:
 *
 *   - this computer's bits and Code sessions are that account's: the provider's remote routes answer
 *     only that account (code-remote.ts, bot-remote.ts), whatever account a network agent on this
 *     computer is enrolled to for hosting (hosting earns cSats; it never decides whose items these are);
 *   - every ~2 s this client sends the account its bits and sessions (when they changed), and each
 *     session's transcript (session-account-sync.ts), runs the
 *     commands the portal queued for this app (a message from the web to one of its bits or sessions,
 *     a new session from the iPhone) through the same provider routes and checks the network agent's
 *     relay uses, and sends back their results.
 *
 * Several apps and terminals of one account do this at once; each is its own device. Signing out
 * (DELETE /v1/ide/app/identity) stops it and takes this app off the account's lists.
 */

import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { MAX_RESULT_BYTES } from "../../common/bot-relay.js";
import type { SessionAccountSync } from "./session-account-sync.js";

/** A call to this provider's own routes (fastify inject with the IDE token and a loopback host). */
export type LocalCall = (method: "GET" | "POST", url: string, body?: unknown) => Promise<{ status: number; json: unknown }>;
/** A call to the portal with the app's session. */
export type PortalCall = (method: "POST" | "PUT" | "DELETE", url: string, token: string, body?: unknown) => Promise<{ status: number; json: unknown }>;

export interface AppIdentity {
  portalUrl: string;
  token: string;
  /** acct-<userId> of the account signed in to the app. */
  accountId: string;
  deviceId: string;
  machineName: string;
  /** This computer's hosting agent (its node id), when it has one: the portal lists this app in its place. */
  agentId?: string;
  /** "terminal" for `edgecoder code` relaying on its own (src/terminal/account-relay.ts); the desktop app otherwise. */
  kind?: "desktop" | "terminal";
}

export const identitySchema = z
  .object({
    portalUrl: z.string().url().max(300).refine((u) => /^https?:\/\//.test(u), "http(s) only"),
    token: z.string().min(16).max(512),
    accountId: z.string().regex(/^acct-[A-Za-z0-9_.:-]{1,128}$/),
    deviceId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
    machineName: z.string().max(80).optional().default(""),
    agentId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional(),
    kind: z.enum(["desktop", "terminal"]).optional(),
  })
  .strict();

interface PortalCommand {
  commandId: string;
  kind: "bot" | "code";
  body: Record<string, unknown>;
  requestedBy: string;
}

export interface AppRelayClientDeps {
  local: LocalCall;
  portal: PortalCall;
  /** Every session's transcript into the account (session-account-sync.ts), after each sync. */
  sessions?: Pick<SessionAccountSync, "run">;
  /** The account's account changed (null: signed out here). */
  onAccount?: (accountId: string | null) => void;
  now?: () => number;
  log?: (msg: string) => void;
}

/** How often the app syncs when the portal says nothing else; at most this often after a failure. */
export const APP_SYNC_MS = 2_000;
const MAX_BACKOFF_MS = 30_000;

export class AppRelayClient {
  private identity: AppIdentity | null = null;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | null = null;
  private again = false;
  private lastCode = "";
  private lastBots = "";
  private sentMeta = "";
  private results: Array<Record<string, unknown>> = [];
  private inflight = new Set<string>();
  private failures = 0;
  private stopped = true;

  constructor(private readonly deps: AppRelayClientDeps) {}

  /** The account signed in to this app (null: nobody, or the app hasn't said). */
  account(): string | null {
    return this.identity?.accountId ?? null;
  }
  get deviceId(): string | null {
    return this.identity?.deviceId ?? null;
  }

  /** The app signed in (or re-sent who is signed in): start syncing for that account. */
  setIdentity(id: AppIdentity): void {
    const prev = this.identity;
    this.identity = id;
    if (!prev || prev.accountId !== id.accountId || prev.deviceId !== id.deviceId || prev.portalUrl !== id.portalUrl) {
      this.lastCode = this.lastBots = this.sentMeta = "";
      this.results = [];
      this.deps.onAccount?.(id.accountId);
      // One relay per provider: another device took over (the desktop app after a terminal relayed
      // here, or another account signed in), so the one before leaves its account's lists instead
      // of showing the same sessions twice.
      if (prev && (prev.deviceId !== id.deviceId || prev.accountId !== id.accountId || prev.portalUrl !== id.portalUrl)) {
        void this.deps.portal("DELETE", `${prev.portalUrl}/portal/api/app/devices/${encodeURIComponent(prev.deviceId)}`, prev.token).catch(() => undefined);
      }
    }
    if (this.stopped) {
      this.stopped = false;
      this.schedule(0);
    }
  }

  /** Signed out: stop, and take this app off the account's lists. */
  async clearIdentity(): Promise<void> {
    const prev = this.identity;
    this.identity = null;
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.deps.onAccount?.(null);
    if (prev) await this.deps.portal("DELETE", `${prev.portalUrl}/portal/api/app/devices/${encodeURIComponent(prev.deviceId)}`, prev.token).catch(() => undefined);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.sync(), ms);
    this.timer.unref?.();
  }

  /** One sync now (one at a time; a request meanwhile runs right after). */
  sync(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.syncOnce()
      .then((next) => {
        this.failures = 0;
        return next;
      })
      .catch((e) => {
        this.failures++;
        this.deps.log?.(`app relay: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
        return Math.min(MAX_BACKOFF_MS, APP_SYNC_MS * 2 ** Math.min(this.failures, 4));
      })
      .then((next) => {
        this.running = null;
        if (this.again) {
          this.again = false;
          this.schedule(0);
        } else this.schedule(next);
      });
    return this.running;
  }

  private async snapshotOf(url: string): Promise<Record<string, unknown> | null> {
    const r = await this.deps.local("GET", url).catch(() => null);
    return r && r.status === 200 && r.json && typeof r.json === "object" ? (r.json as Record<string, unknown>) : null;
  }

  /** Returns the delay before the next sync. */
  private async syncOnce(): Promise<number> {
    const id = this.identity;
    if (!id) return APP_SYNC_MS;
    const code = await this.snapshotOf(`/v1/ide/code/remote/snapshot?${new URLSearchParams({ account: id.accountId })}`);
    const bots = await this.snapshotOf(`/v1/ide/bots/remote/snapshot?${new URLSearchParams({ machine: id.machineName, controls: "on", account: id.accountId })}`);
    const codePart = code ? { controls: "on", projects: Array.isArray(code.projects) ? code.projects : [], sessions: Array.isArray(code.sessions) ? code.sessions : [] } : null;
    const botsPart = bots ? { controls: "on", features: Array.isArray(bots.features) ? bots.features : [], bots: Array.isArray(bots.bots) ? bots.bots : [] } : null;
    const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
    const codeHash = codePart ? hash(codePart) : "";
    const botsHash = botsPart ? hash(botsPart) : "";
    const meta = hash([id.machineName, id.agentId ?? ""]);
    const results = this.results.splice(0, 20);
    const body = {
      deviceId: id.deviceId,
      kind: id.kind ?? "desktop",
      ...(meta !== this.sentMeta ? { machineName: id.machineName, ...(id.agentId ? { agentId: id.agentId } : {}) } : {}),
      ...(codePart && codeHash !== this.lastCode ? { code: codePart } : {}),
      ...(botsPart && botsHash !== this.lastBots ? { bots: botsPart } : {}),
      ...(results.length ? { results } : {}),
    };
    let r: { status: number; json: unknown };
    try {
      r = await this.deps.portal("POST", `${id.portalUrl}/portal/api/app/sync`, id.token, body);
    } catch (e) {
      this.results.unshift(...results);
      throw e;
    }
    if (this.identity !== id) {
      // Signed out or handed over while this sync was on its way: it may have listed the device
      // again after its DELETE, so that device leaves the lists once more.
      const now = this.identity;
      if (!now || now.deviceId !== id.deviceId || now.accountId !== id.accountId || now.portalUrl !== id.portalUrl) {
        await this.deps.portal("DELETE", `${id.portalUrl}/portal/api/app/devices/${encodeURIComponent(id.deviceId)}`, id.token).catch(() => undefined);
      }
      return 0;
    }
    if (r.status === 401) {
      // The app's session ended: nothing is sent until the app signs in again.
      this.results = [];
      this.identity = null;
      this.stopped = true;
      this.deps.onAccount?.(null);
      return APP_SYNC_MS;
    }
    if (r.status !== 200) {
      // Results of commands that ran are kept for the next try (a 413 or 400 drops them: they'd fail again).
      if (r.status >= 500 || r.status === 429) this.results.unshift(...results);
      if (r.status === 413 || r.status === 400) this.lastCode = this.lastBots = "";
      throw new Error(`sync ${r.status}`);
    }
    if ("machineName" in body) this.sentMeta = meta;
    if (body.code) this.lastCode = codeHash;
    if (body.bots) this.lastBots = botsHash;
    const j = r.json as { accountId?: unknown; commands?: unknown; pollMs?: unknown };
    if (typeof j.accountId === "string" && j.accountId !== id.accountId) {
      // The session is another account's than the app said: the portal's word wins.
      this.identity = { ...id, accountId: j.accountId };
      this.lastCode = this.lastBots = "";
      this.deps.onAccount?.(j.accountId);
    }
    // The sessions' transcripts follow in the background (a long backfill never holds up commands).
    if (codePart && this.deps.sessions) void this.deps.sessions.run({ portalUrl: id.portalUrl, token: id.token, accountId: this.identity.accountId }, codePart.sessions as never).catch(() => undefined);
    const commands = (Array.isArray(j.commands) ? j.commands : []) as PortalCommand[];
    for (const c of commands) void this.run(c);
    const poll = typeof j.pollMs === "number" && j.pollMs >= 500 && j.pollMs <= 60_000 ? j.pollMs : APP_SYNC_MS;
    return commands.length ? 0 : poll;
  }

  /** One command from the portal, through this provider's own remote routes (their checks apply). */
  private async run(c: PortalCommand): Promise<void> {
    if (!c || typeof c.commandId !== "string" || this.inflight.has(c.commandId)) return;
    this.inflight.add(c.commandId);
    const body = (c.body ?? {}) as { action?: unknown; args?: unknown; botId?: unknown };
    let result: Record<string, unknown>;
    try {
      const r =
        c.kind === "bot"
          ? await this.deps.local("POST", "/v1/ide/bots/remote/command", { requestedBy: c.requestedBy, botId: body.botId, action: body.action, args: body.args ?? {}, controls: "on" })
          : await this.deps.local("POST", "/v1/ide/code/remote/command", { ...((body.args && typeof body.args === "object" ? body.args : {}) as Record<string, unknown>), requestedBy: c.requestedBy, action: body.action });
      const j = (r.json ?? {}) as { status?: unknown; error?: unknown; message?: unknown; data?: unknown };
      result = {
        commandId: c.commandId,
        status: j.status === "done" || j.status === "refused" ? j.status : "failed",
        ...(typeof j.error === "string" ? { error: j.error.slice(0, 80) } : j.status !== "done" && j.status !== "refused" ? { error: `provider_${r.status}` } : {}),
        ...(typeof j.message === "string" ? { message: j.message.slice(0, 300) } : {}),
        ...(j.data !== undefined ? { data: j.data } : {}),
      };
      if (result.data !== undefined && Buffer.byteLength(JSON.stringify(result.data)) > MAX_RESULT_BYTES) result = { commandId: c.commandId, status: "failed", error: "result_too_large" };
    } catch (e) {
      result = { commandId: c.commandId, status: "failed", error: "provider_unreachable", message: String((e as Error)?.message ?? e).slice(0, 200) };
    }
    this.inflight.delete(c.commandId);
    this.results.push(result);
    // A change shows on the other devices right away, and the result goes back now.
    this.lastCode = this.lastBots = "";
    void this.sync();
  }
}

/**
 *   PUT    /v1/ide/app/identity   { portalUrl, token, accountId, deviceId, machineName?, agentId? }   the app signed in (sent again now and then)
 *   GET    /v1/ide/app/identity   { accountId, deviceId } | { accountId: null }
 *   DELETE /v1/ide/app/identity   the app signed out
 * Behind the IDE token like every /v1/ide route (only this computer's own app can set it).
 */
export function registerAppIdentityRoutes(app: FastifyInstance, client: AppRelayClient): void {
  app.put("/v1/ide/app/identity", async (req, reply) => {
    const b = identitySchema.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "invalid_identity", message: b.error.issues[0]?.message });
    client.setIdentity({ ...b.data, portalUrl: b.data.portalUrl.replace(/\/+$/, "") });
    return reply.send({ ok: true, accountId: client.account(), deviceId: client.deviceId });
  });
  app.get("/v1/ide/app/identity", async () => ({ accountId: client.account(), deviceId: client.deviceId }));
  app.delete("/v1/ide/app/identity", async (_req, reply) => {
    await client.clearIdentity();
    return reply.send({ ok: true });
  });
}

/** The portal over HTTP (undici's request), JSON in and out. */
export function httpPortalCall(request: typeof import("undici").request, timeoutMs = 15_000): PortalCall {
  return async (method, url, token, body) => {
    const res = await request(url, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), "user-agent": "EdgeCoder-Desktop-AppRelay" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
    });
    const text = await res.body.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.statusCode, json };
  };
}

/** This provider's own routes, in process (the IDE token and a loopback Host, as the auth hook requires). */
export function injectLocalCall(app: FastifyInstance, token: () => string, port: number): LocalCall {
  return async (method, url, body) => {
    const r = await app.inject({ method, url, headers: { authorization: `Bearer ${token()}`, host: `127.0.0.1:${port}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { payload: JSON.stringify(body) } : {}) });
    let json: unknown = null;
    try {
      json = r.body ? JSON.parse(r.body) : null;
    } catch {
      json = null;
    }
    return { status: r.statusCode, json };
  };
}
