// The bots list, shared by the sidebar and the bot page; refreshed every few seconds while the
// app is open (a local call to :4304), faster while a bot is working.
import { get, writable } from "svelte/store";
import { botsMachine, fetchAccountBits, forgetDesktopBits, listBots, putDesktopBits, type CloudBotSummary } from "./api";
import { thisMacAgentId } from "./network-enrollment";
import { accountBits, desktopBitsReport, desktopDeviceId, shouldReport, type RemoteBit } from "./account-bits";
import { stuckText, type Bot } from "./bots";
import { notify } from "./toast";

export const bots = writable<Bot[]>([]);
/** The bot whose conversation is open in the chat tab, or null for an ordinary chat. */
export const activeBotId = writable<string | null>(null);
/** The account's cloud bots (from the portal; they run on EdgeCoder's servers, not here). */
export const cloudBots = writable<CloudBotSummary[]>([]);
/** The account's bits on its other desktops (account-bits.ts): opened here, driven through the portal's relay. */
export const remoteBits = writable<RemoteBit[]>([]);
/** The other desktop's bit open in the chat tab, or null. */
export const activeRemoteBitId = writable<string | null>(null);
/** The cloud bot open in the chat tab, or null. */
export const activeCloudBotId = writable<string | null>(null);

/** The account's bits from the portal: its cloud bits, and its other machines' bits. */
export async function refreshCloudBots(): Promise<CloudBotSummary[]> {
  try {
    const res = await fetchAccountBits();
    if (!res) {
      cloudBots.set([]);
      remoteBits.set([]);
      return [];
    }
    const { cloud, remote } = accountBits(res, new Set(get(bots).map((b) => b.id)), desktopDeviceId());
    cloudBots.set(cloud);
    remoteBits.set(remote);
    return cloud;
  } catch {
    return [];
  }
}

let lastReport: { json: string; atMs: number } | null = null;
/** This Mac's agent id (looked up once; null without an agent). */
let agentId: Promise<string | null> | null = null;

/** This Mac's bits to the account (so the web's sidebar lists them too): when they change, and every few minutes. */
export async function reportBits(list: Bot[], now = Date.now()): Promise<void> {
  try {
    agentId ??= thisMacAgentId().catch(() => null);
    const report = desktopBitsReport(list, botsMachine(), desktopDeviceId(), now, await agentId);
    if (!shouldReport(report, lastReport, now)) return;
    await putDesktopBits(report);
    lastReport = { json: JSON.stringify(report), atMs: now };
  } catch {
    /* signed out or offline: tried again on the next poll */
  }
}

/**
 * Signing out: this Mac's bits leave the account's other devices. Call before the session token is
 * cleared (the request is made with it); the next sign-in reports again.
 */
export function forgetThisDesktop(): void {
  lastReport = null;
  void forgetDesktopBits(desktopDeviceId()).catch(() => {});
  remoteBits.set([]);
  activeRemoteBitId.set(null);
}

let timer: ReturnType<typeof setTimeout> | undefined;
let polling = 0;

/** Bots already announced as stuck (one toast each time a bot gets stuck). */
const stuckSeen = new Map<string, number>();

/** Say so when a bot pauses itself because it kept hitting the same problem. */
export function announceStuck(list: Bot[], say: (text: string, id: string) => void = (t, id) => notify(t, "info", id)): void {
  for (const b of list) {
    if (!b.stuck) {
      stuckSeen.delete(b.id);
      continue;
    }
    if (stuckSeen.get(b.id) === b.stuck.atMs) continue;
    stuckSeen.set(b.id, b.stuck.atMs);
    say(stuckText(b.name, b.stuck), `bot-stuck-${b.id}`);
  }
}

/** Cloud branches already announced (one line per failover). */
const cloudSeen = new Map<string, number>();

/** The one-line notice when a bit comes back from the cloud with a branch to pull (the ask itself is on the bit). */
export function announceCloudBranch(list: Bot[], say: (text: string, id: string) => void = (t, id) => notify(t, "info", id)): void {
  for (const b of list) {
    if (!b.cloudBranch) {
      cloudSeen.delete(b.id);
      continue;
    }
    if (cloudSeen.get(b.id) === b.cloudBranch.epoch) continue;
    cloudSeen.set(b.id, b.cloudBranch.epoch);
    say(`${b.name} continued in the cloud: pull its branch?`, `bot-cloud-${b.id}`);
  }
}

export async function refreshBots(): Promise<Bot[]> {
  try {
    const list = await listBots();
    bots.set(list);
    announceStuck(list);
    announceCloudBranch(list);
    // Only a list the local service gave (a failed read never reports "no bits").
    void reportBits(list);
    return list;
  } catch {
    return [];
  }
}

/** Keep the list fresh; returns a stop function. */
export function pollBots(): () => void {
  polling++;
  const loop = async () => {
    const [list, cloud] = await Promise.all([refreshBots(), refreshCloudBots()]);
    const busy = list.some((b) => b.status === "running" || b.status === "needs_approval") || cloud.some((b) => b.status === "running");
    if (polling > 0) timer = setTimeout(loop, busy ? 2_000 : 8_000);
  };
  void loop();
  return () => {
    polling = Math.max(0, polling - 1);
    if (polling === 0) clearTimeout(timer);
  };
}
