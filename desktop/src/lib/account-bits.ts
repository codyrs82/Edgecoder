// The account's bits beyond this Mac, and this Mac's report of its own (src/portal/desktop-bits.ts).
//
// The web's sidebar lists every bit on the account: cloud bits, bits a Mac's hosting agent relays,
// and bits a desktop app reports itself. This app reports its bits to the account it is signed in
// to (so the web shows them even when no hosting agent runs here), and lists the account's other
// bits beside its own, so both sidebars show the same bits. Others' bits are read-only here: they
// open on the web. Pure parts here; bots-store.ts runs them.
import type { CloudBotSummary } from "./api";
import { botStatusLine, type Bot } from "./bots";

/** A bit on another of the account's machines (or reported by another desktop app). */
export interface RemoteBit {
  id: string;
  name: string;
  role: string;
  color?: string;
  avatarShape?: string;
  status: string;
  /** The line under its name (the Mac's own words when it reported them). */
  statusLine: string;
  atMs?: number;
  machineName: string;
  /** Its page on the web (opened in the browser). */
  href: string;
}

/** What GET /portal/api/bots answers (the parts used here). */
export interface AccountBitsResponse {
  bots?: Array<Record<string, unknown> & { id: string; runtime?: string }>;
  desktopBits?: Array<{ id: string; name: string; role?: string; color?: string; avatarShape?: string; status: string; statusLine?: string; atMs?: number; deviceId: string; machineName: string }>;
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
  if (status === "paused") return lastRun?.summary && lastRun.status !== "failed" ? `Paused · ${lastRun.summary}` : "Paused";
  if (status === "error") return "Last run failed";
  return lastRun?.summary || "Idle";
}

/**
 * The account's cloud bits, and its bits on other machines that aren't this Mac's own (`localIds`)
 * nor reported by this app (`deviceId`). `portal` is the portal's base URL for their web pages.
 */
export function accountBits(res: AccountBitsResponse, localIds: Set<string>, deviceId: string, portal: string): { cloud: CloudBotSummary[]; remote: RemoteBit[] } {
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
    const machine = (b.machine ?? {}) as { agentId?: string; machineName?: string };
    const lastRun = (b.lastRun ?? null) as { startedAtMs?: number; endedAtMs?: number } | null;
    remote.push({
      id: b.id, name: str(b.name), role: str(b.role), color: str(b.color) || undefined, avatarShape: str(b.avatarShape) || undefined,
      status: str(b.status) || "idle", statusLine: relayedLine(b), atMs: lastRun?.endedAtMs ?? lastRun?.startedAtMs ?? (b.last as { atMs?: number } | undefined)?.atMs,
      machineName: str(machine.machineName) || "another machine",
      href: `${portal}/portal/bots?m=${encodeURIComponent(str(machine.agentId))}&b=${encodeURIComponent(b.id)}`,
    });
  }
  for (const b of res.desktopBits ?? []) {
    if (b.deviceId === deviceId || seen.has(b.id)) continue;
    seen.add(b.id);
    remote.push({
      id: b.id, name: b.name, role: b.role ?? "", color: b.color, avatarShape: b.avatarShape, status: b.status,
      statusLine: b.statusLine ?? "", atMs: b.atMs, machineName: b.machineName || "another Mac", href: `${portal}/portal/bots`,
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
export function desktopBitsReport(bots: Bot[], machineName: string, deviceId: string, now = Date.now()) {
  return {
    deviceId,
    machineName: machineName.slice(0, 80),
    bits: bots.slice(0, 50).map((b) => {
      const at = botRowTime(b);
      return {
        id: b.id,
        name: b.name.slice(0, 120),
        role: (b.role ?? "").slice(0, 120),
        ...(COLOR.test(b.color ?? "") ? { color: b.color } : {}),
        ...(SHAPE.test(b.avatarShape ?? "") ? { avatarShape: b.avatarShape } : {}),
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
