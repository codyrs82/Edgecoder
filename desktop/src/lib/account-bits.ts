// The account's bits beyond this Mac, and this Mac's report of its own (src/portal/desktop-bits.ts).
//
// The web's sidebar lists every bit on the account: cloud bits, bits a desktop's hosting agent
// relays, and bits a desktop app reports itself. This app reports its bits to the account it is
// signed in to (so the web shows them even when no hosting agent runs here), and lists the account's
// other bits beside its own, so every app shows the same bits. A bit is an account item: no row names
// the machine it runs on (owner, 2026-12-01), and each bit is listed once. Another desktop's bit
// opens here in the app (RemoteBitView.svelte), driven through the portal's relay. Pure parts here;
// bots-store.ts runs them.
import type { CloudBotSummary } from "./api";
import { botStatusLine, readableSummary, type Bot } from "./bots";
import { colorFromName, shapeFor } from "./bot-avatar";

/** A bit that runs through another desktop app of the account. */
export interface RemoteBit {
  id: string;
  name: string;
  role: string;
  color?: string;
  avatarShape?: string;
  status: string;
  enabled: boolean;
  /** The line under its name (its desktop's own words when it reported them). */
  statusLine: string;
  atMs?: number;
  /** The relay that drives it (its desktop's agent), when one lists it; absent for a bit only reported. */
  agentId?: string;
  /** Its desktop app is connected now (only for a relayed bit). */
  connected: boolean;
}

/** What GET /portal/api/bots answers (the parts used here). */
export interface AccountBitsResponse {
  bots?: Array<Record<string, unknown> & { id: string; runtime?: string }>;
  desktopBits?: Array<{ id: string; name: string; role?: string; color?: string; avatarShape?: string; status: string; enabled?: boolean; statusLine?: string; atMs?: number; deviceId: string }>;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** A relayed bit's line in the desktop's words (botStatusLine), from what the relay sends. */
function relayedLine(b: Record<string, unknown>): string {
  const status = str(b.status);
  const activity = str(b.activity);
  const lastRun = (b.lastRun ?? null) as { summary?: string; status?: string } | null;
  if (status === "running") return activity && !/^(Auto|Compute): /.test(activity) ? `Working: ${activity}` : "Working…";
  if (status === "needs_approval") return "Needs approval";
  if (status === "over_budget") return "Budget spent";
  if (status === "needs_folder") return "Needs folder";
  const summary = readableSummary(lastRun?.summary);
  if (status === "paused") return summary && lastRun?.status !== "failed" ? `Paused · ${summary}` : "Paused";
  if (status === "error") return "Last run failed";
  return summary || "Idle";
}

/**
 * The account's cloud bits, and its bits on its other desktops, each once: never one of this Mac's
 * own (`localIds`, which win), nor this app's own report coming back (`deviceId`), and a bit both
 * relayed and reported is the relayed one (it can be driven from here).
 */
export function accountBits(res: AccountBitsResponse, localIds: Set<string>, deviceId: string): { cloud: CloudBotSummary[]; remote: RemoteBit[] } {
  const cloud: CloudBotSummary[] = [];
  const remote: RemoteBit[] = [];
  const seen = new Set(localIds);
  for (const b of res.bots ?? []) {
    if (b.runtime === "cloud") {
      cloud.push(b as unknown as CloudBotSummary);
      continue;
    }
    if (seen.has(b.id)) continue;
    seen.add(b.id);
    const machine = (b.machine ?? {}) as { agentId?: string; online?: boolean };
    const lastRun = (b.lastRun ?? null) as { startedAtMs?: number; endedAtMs?: number } | null;
    remote.push({
      id: b.id, name: str(b.name), role: str(b.role), color: str(b.color) || undefined, avatarShape: str(b.avatarShape) || undefined,
      status: str(b.status) || "idle", enabled: b.enabled !== false, statusLine: relayedLine(b),
      atMs: lastRun?.endedAtMs ?? lastRun?.startedAtMs ?? (b.last as { atMs?: number } | undefined)?.atMs,
      ...(str(machine.agentId) ? { agentId: str(machine.agentId) } : {}),
      connected: machine.online === true,
    });
  }
  for (const b of res.desktopBits ?? []) {
    if (b.deviceId === deviceId || seen.has(b.id)) continue;
    seen.add(b.id);
    remote.push({
      id: b.id, name: b.name, role: b.role ?? "", color: b.color, avatarShape: b.avatarShape, status: b.status, enabled: b.enabled !== false,
      statusLine: readableSummary(b.statusLine ?? "") || (b.status === "paused" ? "Paused" : "Idle"), atMs: b.atMs, connected: false,
    });
  }
  return { cloud, remote };
}

/** The time a bit's sidebar row shows: its last run's end, else its start. */
export function botRowTime(bot: Pick<Bot, "lastRun">): number | undefined {
  return bot.lastRun ? (bot.lastRun.endedAtMs ?? bot.lastRun.startedAtMs) : undefined;
}

/** A cloud bit's row time: its last run, else its last message (the web's botSidebarTime). */
export function cloudRowTime(bot: CloudBotSummary & { last?: { atMs?: number } }): number | undefined {
  const run = bot.lastRun as { startedAtMs?: number; endedAtMs?: number } | undefined;
  return run?.endedAtMs ?? run?.startedAtMs ?? bot.last?.atMs ?? (bot.tail?.length ? bot.tail[bot.tail.length - 1].atMs : undefined);
}

/** A cloud bit's line (the same words on the web). */
export function cloudLine(bot: CloudBotSummary): string {
  return bot.status === "running" ? (bot.activity ?? "Working…") : bot.enabled ? "Idle" : "Paused";
}

const COLOR = /^#[0-9A-Fa-f]{3,8}$/;
const SHAPE = /^[a-z0-9-]{1,40}$/;

/** This Mac's bits as the portal keeps them: only what the sidebar row shows. */
export function desktopBitsReport(bots: Bot[], machineName: string, deviceId: string, now = Date.now(), agentId: string | null = null) {
  return {
    deviceId,
    machineName: machineName.slice(0, 80),
    // This Mac's hosting agent, when it has one (its enrollment doesn't decide whose bits these are).
    ...(agentId && /^[A-Za-z0-9._:-]{1,128}$/.test(agentId) ? { agentId } : {}),
    bits: bots.slice(0, 50).map((b) => {
      const at = botRowTime(b);
      // The avatar this app draws (BotAvatar: the bit's shape and colour, else the ones from its name),
      // so the web and the iPhone draw the same character, never a letter.
      const color = COLOR.test(b.color ?? "") ? b.color : colorFromName(b.name);
      const shape = shapeFor(b);
      return {
        id: b.id,
        name: b.name.slice(0, 120),
        role: (b.role ?? "").slice(0, 120),
        color,
        ...(SHAPE.test(shape) ? { avatarShape: shape } : {}),
        status: /^[a-z_]{1,32}$/.test(b.status) ? b.status : "idle",
        enabled: b.enabled !== false,
        statusLine: botStatusLine(b, now).replace(/\s+/g, " ").trim().slice(0, 200),
        ...(at ? { atMs: Math.max(0, Math.floor(at)) } : {}),
      };
    }),
  };
}

/** A report is sent when it changed, else at least this often (the web's "last reported"). */
export const REPORT_EVERY_MS = 5 * 60_000;

/** Whether to send `report` now, given the last one sent (its JSON) and when. */
export function shouldReport(report: unknown, last: { json: string; atMs: number } | null, now = Date.now()): boolean {
  if (!last) return true;
  return JSON.stringify(report) !== last.json || now - last.atMs >= REPORT_EVERY_MS;
}

const DEVICE_KEY = "edgecoder-device-id";

/** This install's id for its report (random, kept in localStorage). */
export function desktopDeviceId(): string {
  try {
    const have = localStorage.getItem(DEVICE_KEY);
    if (have && /^[A-Za-z0-9_-]{8,64}$/.test(have)) return have;
    const id = `d_${crypto.randomUUID().replace(/-/g, "")}`;
    localStorage.setItem(DEVICE_KEY, id);
    return id;
  } catch {
    return "d_unsaved_device";
  }
}
