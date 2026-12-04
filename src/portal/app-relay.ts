// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The signed-in app's own relay (owner, 2026-12-01: "the signed-in account is the identity").
 *
 * A desktop app (or terminal) signed in to an account reaches that account's other devices through
 * the portal with its own session, not through the network agent that may run on the same computer:
 * hosting (earning cSats for network jobs) is enrolled separately and can be on any account, and it
 * never decides whose bits, chats or Code sessions an app shows or runs.
 *
 *   app -> POST /portal/api/app/sync (routes/app-relay.ts, its portal session) every ~2 s:
 *          its bits and Code sessions when they changed, the results of the commands it ran;
 *          answered with the commands waiting for it.
 *   web / iPhone / another desktop -> the existing bot and code routes (routes/bots.ts, routes/code.ts)
 *          with agentId "app-<deviceId>": the command is queued here for that app; its result is
 *          read back by command id, by the same account only.
 *
 * Every connected app of an account is listed and used at the same time (several Macs, terminals):
 * a device is "connected" while it synced within APP_CONNECTED_MS. Nothing here names a machine to
 * the clients (the views drop machine names); the device's name stays for Settings.
 *
 * Kept in portal_onboarding (no new table or migration), sealed with the chat key bound to the account:
 *   appsnap:<userId>  each device's last snapshot (written when it changes)
 *   appconn:<userId>  each device's last sync time and the command queue (small, written often)
 * At most APP_MAX_DEVICES devices; one that hasn't synced in APP_DEVICE_TTL_MS is dropped. An account
 * delete removes both rows (account-admin.ts USER_DELETE_PLAN).
 */

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ChatCipher } from "./chat-crypto.js";
import { APP_CONN_KEY_PREFIX, APP_SNAP_KEY_PREFIX } from "./account-admin.js";
import { MAX_SNAPSHOT_BYTES, MAX_RESULT_BYTES } from "../common/bot-relay.js";

export { APP_CONN_KEY_PREFIX, APP_SNAP_KEY_PREFIX };
/** An app's machine id in the bot and code routes: "app-" + its device id. */
export const APP_AGENT_PREFIX = "app-";
export const APP_MAX_DEVICES = 10;
/** Synced within this long: connected (the app syncs every ~2 s). */
export const APP_CONNECTED_MS = 20_000;
/** The last-seen time is written at most this often while nothing else changes. */
export const APP_SEEN_WRITE_MS = 8_000;
export const APP_DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A command no app took (or answered) in this long expires. */
export const APP_COMMAND_TTL_MS = 2 * 60_000;
/** An answered command is kept this long for its sender to read. */
export const APP_RESULT_KEEP_MS = 10 * 60_000;
export const APP_MAX_COMMANDS = 100;
/** All queued commands together (a code message may carry images). */
export const APP_MAX_QUEUED_BYTES = 12 * 1024 * 1024;
/** The app's sync body: two snapshots, a few results. */
export const APP_SYNC_BODY_LIMIT = 2 * MAX_SNAPSHOT_BYTES + 4 * MAX_RESULT_BYTES + 64 * 1024;

export const appDeviceIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

/**
 * A device's own secret (security audit 2026-12-03, A2): the app sends it with every sync and
 * sign-out (APP_DEVICE_SECRET_HEADER). The first sync that carries one pins its sha256 to that
 * device id; from then on a sync, a command drain, a result or a sign-out for that id needs the
 * same secret (409 device_secret_mismatch otherwise), so another session of the account can no
 * longer speak for that device (forge its sessions' modes, take its commands, post its results).
 * Apps from before this send none: their syncs are taken as before until a secret is pinned for
 * the id. If someone pinned a device's id first, the real app picks a new device id on the 409
 * (app-relay-client.ts), so the race can't lock it out or capture its commands.
 */
export const APP_DEVICE_SECRET_HEADER = "x-edgecoder-device-secret";
export const appDeviceSecretSchema = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);
const secretHash = (secret: string) => createHash("sha256").update(`edgecoder-app-device\n${secret}`).digest("hex");
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const agentIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);

const resultSchema = z.object({
  commandId: z.string().regex(/^app-[A-Za-z0-9-]{8,64}$/),
  status: z.enum(["done", "refused", "failed"]),
  error: z.string().max(80).optional(),
  message: z.string().max(300).optional(),
  data: z.unknown().optional(),
});

/** POST /portal/api/app/sync. `code`/`bots` left out: unchanged since the last sync. */
export const appSyncSchema = z.object({
  deviceId: appDeviceIdSchema,
  machineName: z.string().max(80).optional(),
  kind: z.enum(["desktop", "terminal"]).optional().default("desktop"),
  /** This computer's hosting agent, when it has one: that agent's own listing is left out (this app is the same computer). */
  agentId: agentIdSchema.optional(),
  code: z.object({ controls: z.enum(["on", "view"]), projects: z.array(z.record(z.string(), z.unknown())).max(200), sessions: z.array(z.record(z.string(), z.unknown())).max(50) }).optional(),
  bots: z.object({ controls: z.enum(["on", "view"]), features: z.array(z.string().max(40)).max(20).optional(), bots: z.array(z.record(z.string(), z.unknown())).max(50) }).optional(),
  results: z.array(resultSchema).max(20).optional(),
});
export type AppSync = z.infer<typeof appSyncSchema>;

export interface AppDeviceSnapshot {
  deviceId: string;
  machineName: string;
  kind: "desktop" | "terminal";
  agentId?: string;
  code?: AppSync["code"];
  bots?: AppSync["bots"];
  /** When its snapshot last changed. */
  reportedAtMs: number;
}

export interface AppCommand {
  commandId: string;
  deviceId: string;
  kind: "bot" | "code";
  /** For a bot command: { botId, action, args }; for code: { action, args }. requestedBy is the account that asked. */
  body: Record<string, unknown>;
  requestedBy: string;
  state: "queued" | "sent" | "done" | "refused" | "failed" | "expired";
  result?: { status: string; error?: string; message?: string; data?: unknown };
  createdAtMs: number;
  sentAtMs?: number;
  doneAtMs?: number;
  bytes: number;
}

interface ConnState {
  seen: Record<string, number>;
  commands: AppCommand[];
  /** Each device's pinned secret (sha256), A2. Dropped with the device. */
  keys?: Record<string, string>;
}

/** sync()/forget() refused: this device id's pinned secret doesn't match. */
export const DEVICE_SECRET_MISMATCH = "device_secret_mismatch" as const;

/** portal_onboarding keyed rows (PortalStore.getKeyedRow / compareAndSetKeyedRow / deleteKeyedRow). */
export interface AppRelayRows {
  getKeyedRow(key: string): Promise<{ state: unknown; version: number } | null>;
  compareAndSetKeyedRow(key: string, expectedVersion: number | null, state: unknown, nowMs: number): Promise<number | null>;
}

/** What the bot and code routes see of an app: the same shape a coordinator answers for an agent. */
export interface AppMachine {
  agentId: string;
  deviceId: string;
  hostAgentId?: string;
  connected: boolean;
  lastSeenMs: number | null;
  reportedAtMs: number;
  machineName: string;
  code?: AppSync["code"];
  bots?: AppSync["bots"];
}

export function isAppAgentId(agentId: string): boolean {
  return agentId.startsWith(APP_AGENT_PREFIX);
}

const aad = (kind: "snap" | "conn", userId: string) => `edgecoder-app${kind}:${userId}`;

export class AppRelay {
  constructor(
    private readonly rows: AppRelayRows,
    private readonly cipher: ChatCipher = ChatCipher.fromEnv(),
    private readonly now: () => number = Date.now,
  ) {}

  private async read<T>(kind: "snap" | "conn", userId: string, empty: T): Promise<{ value: T; version: number | null }> {
    const row = await this.rows.getKeyedRow((kind === "snap" ? APP_SNAP_KEY_PREFIX : APP_CONN_KEY_PREFIX) + userId);
    if (!row) return { value: empty, version: null };
    const sealed = (row.state as { sealed?: unknown } | null)?.sealed;
    if (typeof sealed === "string") {
      try {
        return { value: JSON.parse(this.cipher.open(sealed, aad(kind, userId))) as T, version: row.version };
      } catch {
        // Unreadable (key changed, tampered with): start over on the next write.
      }
    }
    return { value: empty, version: row.version };
  }

  /** Read, change, compare-and-set; retried on a concurrent write. `change` returns null for "nothing to write". */
  private async update<T, R>(kind: "snap" | "conn", userId: string, empty: () => T, change: (v: T) => { next: T | null; out: R }): Promise<R | null> {
    for (let attempt = 0; attempt < 6; attempt++) {
      const { value, version } = await this.read(kind, userId, empty());
      const { next, out } = change(value);
      if (next === null) return out;
      const state = { v: 1, sealed: this.cipher.seal(JSON.stringify(next), aad(kind, userId)) };
      if ((await this.rows.compareAndSetKeyedRow((kind === "snap" ? APP_SNAP_KEY_PREFIX : APP_CONN_KEY_PREFIX) + userId, version, state, this.now())) !== null) return out;
    }
    return null;
  }

  /** The account's apps that synced lately (connected or not), newest first. */
  async machines(userId: string): Promise<AppMachine[]> {
    const [snap, conn] = await Promise.all([this.read<AppDeviceSnapshot[]>("snap", userId, []), this.read<ConnState>("conn", userId, { seen: {}, commands: [] })]);
    const t = this.now();
    return snap.value
      .filter((d) => (conn.value.seen[d.deviceId] ?? d.reportedAtMs) > t - APP_DEVICE_TTL_MS)
      .map((d) => {
        const seen = conn.value.seen[d.deviceId] ?? null;
        return {
          agentId: APP_AGENT_PREFIX + d.deviceId,
          deviceId: d.deviceId,
          ...(d.agentId ? { hostAgentId: d.agentId } : {}),
          connected: seen !== null && t - seen < APP_CONNECTED_MS,
          lastSeenMs: seen,
          reportedAtMs: Math.max(d.reportedAtMs, seen ?? 0),
          machineName: d.machineName,
          ...(d.code ? { code: d.code } : {}),
          ...(d.bots ? { bots: d.bots } : {}),
        };
      })
      .sort((a, b) => (b.lastSeenMs ?? 0) - (a.lastSeenMs ?? 0));
  }

  /**
   * One app's sync: its snapshot (when sent), its results, its last-seen time; answers the commands
   * waiting for it (marked sent: each runs once). null: the portal was too busy to save it.
   */
  async sync(userId: string, s: AppSync, deviceSecret?: string): Promise<{ commands: Array<Pick<AppCommand, "commandId" | "kind" | "body" | "requestedBy">> } | typeof DEVICE_SECRET_MISMATCH | null> {
    const t = this.now();
    // The device's secret first (pinned on first sight), before anything of this sync is kept.
    const pin = await this.pin(userId, s.deviceId, deviceSecret);
    if (pin !== "ok") return pin;
    if (s.code || s.bots || s.machineName !== undefined || s.agentId !== undefined) {
      const saved = await this.update<AppDeviceSnapshot[], true>("snap", userId, () => [], (devices) => {
        const prev = devices.find((d) => d.deviceId === s.deviceId);
        const mine: AppDeviceSnapshot = {
          deviceId: s.deviceId,
          machineName: (s.machineName ?? prev?.machineName ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
          kind: s.kind,
          ...((s.agentId ?? prev?.agentId) ? { agentId: s.agentId ?? prev?.agentId } : {}),
          ...((s.code ?? prev?.code) ? { code: s.code ?? prev?.code } : {}),
          ...((s.bots ?? prev?.bots) ? { bots: s.bots ?? prev?.bots } : {}),
          reportedAtMs: s.code || s.bots ? t : (prev?.reportedAtMs ?? t),
        };
        if (prev && JSON.stringify({ ...prev, reportedAtMs: 0 }) === JSON.stringify({ ...mine, reportedAtMs: 0 })) return { next: null, out: true };
        const others = devices.filter((d) => d.deviceId !== s.deviceId && d.reportedAtMs > t - APP_DEVICE_TTL_MS);
        return { next: [mine, ...others].sort((a, b) => b.reportedAtMs - a.reportedAtMs).slice(0, APP_MAX_DEVICES), out: true };
      });
      if (!saved) return null;
    }
    return this.update<ConnState, { commands: Array<Pick<AppCommand, "commandId" | "kind" | "body" | "requestedBy">> } | typeof DEVICE_SECRET_MISMATCH>("conn", userId, () => ({ seen: {}, commands: [] }), (conn) => {
      let changed = false;
      const commands = prune(conn.commands, t);
      if (commands.length !== conn.commands.length) changed = true;
      for (const r of s.results ?? []) {
        const c = commands.find((x) => x.commandId === r.commandId && x.deviceId === s.deviceId);
        if (!c || (c.state !== "sent" && c.state !== "queued")) continue;
        let data = r.data;
        if (data !== undefined && Buffer.byteLength(JSON.stringify(data)) > MAX_RESULT_BYTES) data = undefined;
        c.state = r.status;
        c.result = { status: r.status, ...(r.error ? { error: r.error } : {}), ...(r.message ? { message: r.message } : {}), ...(data !== undefined ? { data } : {}) };
        c.doneAtMs = t;
        // The message (and its images) isn't needed once answered.
        c.body = { action: c.body.action, ...(c.body.botId ? { botId: c.body.botId } : {}) };
        c.bytes = 0;
        changed = true;
      }
      const out = commands.filter((c) => c.deviceId === s.deviceId && c.state === "queued");
      for (const c of out) {
        c.state = "sent";
        c.sentAtMs = t;
        changed = true;
      }
      const lastSeen = conn.seen[s.deviceId] ?? 0;
      if (t - lastSeen >= APP_SEEN_WRITE_MS) changed = true;
      // Checked again in this write: a secret pinned since pin() above wins.
      const pinned = conn.keys?.[s.deviceId];
      if (pinned && !(deviceSecret && sameHash(pinned, secretHash(deviceSecret)))) return { next: null, out: DEVICE_SECRET_MISMATCH };
      const seen = Object.fromEntries(Object.entries({ ...conn.seen, [s.deviceId]: t }).filter(([, at]) => at > t - APP_DEVICE_TTL_MS).sort((a, b) => b[1] - a[1]).slice(0, APP_MAX_DEVICES * 2));
      const keys = keysFor(conn.keys, seen);
      const reply = { commands: out.map((c) => ({ commandId: c.commandId, kind: c.kind, body: c.body, requestedBy: c.requestedBy })) };
      return { next: changed ? { seen, commands, ...(keys ? { keys } : {}) } : null, out: reply };
    });
  }

  /** "ok" (pinned now, already this secret's, or an app from before secrets on an unpinned id), a mismatch, or null (busy). */
  private async pin(userId: string, deviceId: string, deviceSecret: string | undefined): Promise<"ok" | typeof DEVICE_SECRET_MISMATCH | null> {
    return this.update<ConnState, "ok" | typeof DEVICE_SECRET_MISMATCH>("conn", userId, () => ({ seen: {}, commands: [] }), (conn) => {
      const pinned = conn.keys?.[deviceId];
      if (pinned) return { next: null, out: deviceSecret && sameHash(pinned, secretHash(deviceSecret)) ? "ok" : DEVICE_SECRET_MISMATCH };
      if (!deviceSecret) return { next: null, out: "ok" };
      return { next: { ...conn, keys: { ...(conn.keys ?? {}), [deviceId]: secretHash(deviceSecret) } }, out: "ok" };
    });
  }

  /** The app signed out: it leaves the account's lists (its queued commands fail). A device with a pinned secret needs it. */
  async forget(userId: string, deviceId: string, deviceSecret?: string): Promise<boolean | typeof DEVICE_SECRET_MISMATCH> {
    const { value } = await this.read<ConnState>("conn", userId, { seen: {}, commands: [] });
    const pinned = value.keys?.[deviceId];
    if (pinned && !(deviceSecret && sameHash(pinned, secretHash(deviceSecret)))) return DEVICE_SECRET_MISMATCH;
    const a = await this.update<AppDeviceSnapshot[], true>("snap", userId, () => [], (devices) => (devices.some((d) => d.deviceId === deviceId) ? { next: devices.filter((d) => d.deviceId !== deviceId), out: true } : { next: null, out: true }));
    const b = await this.update<ConnState, true>("conn", userId, () => ({ seen: {}, commands: [] }), (conn) => {
      if (!(deviceId in conn.seen) && !conn.commands.some((c) => c.deviceId === deviceId) && !conn.keys?.[deviceId]) return { next: null, out: true };
      const { [deviceId]: _gone, ...seen } = conn.seen;
      const { [deviceId]: _key, ...keys } = conn.keys ?? {};
      return { next: { seen, commands: conn.commands.filter((c) => c.deviceId !== deviceId), ...(Object.keys(keys).length ? { keys } : {}) }, out: true };
    });
    return !!a && !!b;
  }

  /**
   * A command for one of the account's apps, as a coordinator answers one for an agent:
   * 200 { commandId }, 409 agent_not_connected (no such app, or it isn't connected), 413/429.
   */
  async send(userId: string, agentId: string, kind: "bot" | "code", body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
    const deviceId = agentId.slice(APP_AGENT_PREFIX.length);
    const machine = (await this.machines(userId)).find((m) => m.deviceId === deviceId);
    if (!machine) return { status: 404, body: { error: "unknown_machine" } };
    if (!machine.connected) return { status: 409, body: { error: "agent_not_connected" } };
    const { accountId: _a, ...rest } = body;
    const bytes = Buffer.byteLength(JSON.stringify(rest));
    const commandId = `app-${randomUUID()}`;
    const t = this.now();
    const r = await this.update<ConnState, { status: number; body: Record<string, unknown> }>("conn", userId, () => ({ seen: {}, commands: [] }), (conn) => {
      const commands = prune(conn.commands, t);
      const queued = commands.reduce((n, c) => n + c.bytes, 0);
      if (commands.length >= APP_MAX_COMMANDS) return { next: null, out: { status: 429, body: { error: "too_many_commands", message: "Too many commands are waiting for that app. Try again in a minute." } } };
      if (queued + bytes > APP_MAX_QUEUED_BYTES) return { next: null, out: { status: 413, body: { error: "too_large", message: "That's too much to send at once. Try smaller images." } } };
      commands.push({ commandId, deviceId, kind, body: rest, requestedBy: `acct-${userId}`, state: "queued", createdAtMs: t, bytes });
      return { next: { ...conn, commands }, out: { status: 200, body: { commandId } } };
    });
    return r ?? { status: 503, body: { error: "busy", message: "Try again." } };
  }

  /** A command's state as a coordinator answers it: { commandId, agentId, status: sent|done|refused|failed|expired, result? }; null: unknown here. */
  async state(userId: string, commandId: string): Promise<{ commandId: string; agentId: string; status: string; result?: AppCommand["result"] } | null> {
    const { value } = await this.read<ConnState>("conn", userId, { seen: {}, commands: [] });
    const t = this.now();
    const c = value.commands.find((x) => x.commandId === commandId);
    if (!c) return null;
    const expired = (c.state === "queued" || c.state === "sent") && t - (c.sentAtMs ?? c.createdAtMs) > APP_COMMAND_TTL_MS;
    return { commandId, agentId: APP_AGENT_PREFIX + c.deviceId, status: expired ? "expired" : c.state === "queued" ? "sent" : c.state, ...(c.result ? { result: c.result } : {}) };
  }
}

/** The pinned secrets of devices still listed (a device dropped after APP_DEVICE_TTL_MS takes its pin with it). */
function keysFor(keys: Record<string, string> | undefined, seen: Record<string, number>): Record<string, string> | undefined {
  if (!keys) return undefined;
  const kept = Object.fromEntries(Object.entries(keys).filter(([id]) => id in seen));
  return Object.keys(kept).length ? kept : undefined;
}

/** Expired and long-answered commands go; the rest stay in order. */
function prune(commands: AppCommand[], t: number): AppCommand[] {
  return commands.filter((c) => (c.doneAtMs ? t - c.doneAtMs < APP_RESULT_KEEP_MS : t - (c.sentAtMs ?? c.createdAtMs) < APP_COMMAND_TTL_MS + APP_RESULT_KEEP_MS));
}

/** The account's app relay over the portal store (the same object for the bot and code routes), or null without a database. */
const relays = new WeakMap<object, AppRelay>();
export function appRelayFor(store: unknown, cipher?: ChatCipher, now?: () => number): AppRelay | null {
  const rows = store as Partial<AppRelayRows> | null | undefined;
  if (!rows || typeof rows !== "object" || typeof rows.getKeyedRow !== "function" || typeof rows.compareAndSetKeyedRow !== "function") return null;
  let r = relays.get(rows);
  if (!r) {
    r = new AppRelay(rows as AppRelayRows, cipher ?? ChatCipher.fromEnv(), now ?? Date.now);
    relays.set(rows, r);
  }
  return r;
}

/** Agent ids a set of apps stand in for (their computer's hosting agent): those agents' own listings are left out. */
export function hostAgentsOf(apps: AppMachine[]): Set<string> {
  return new Set(apps.map((a) => a.hostAgentId).filter((x): x is string => !!x));
}
