// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Bits that live on the account's desktop apps, as each app last reported them (routes/desktop-bits.ts).
 *
 * A Mac's bits also reach the web through its hosting agent (src/common/bot-relay.ts), but only while
 * that agent runs and is enrolled to this account. The desktop app reports its own list straight to
 * the account it is signed in to, so the web's sidebar shows the same bits the Mac does. What is kept
 * is what the Mac's sidebar row shows (name, role, avatar, status, the one-line status, its time):
 * no instructions, folders or messages. Clients list them as ordinary bits (no machine name: owner,
 * 2026-12-01) and open them in the app; a bit's conversation and controls come through the relay
 * (routes/bots.ts) whenever its desktop app's agent is connected to this account.
 *
 * One bit, one row: a bit id reported by several devices is listed once (the most recently active
 * copy), a bit a relay or the cloud already lists is left out, and a device that signed out (DELETE) is
 * dropped. Its hosting agent's enrollment plays no part (the signed-in account is the identity).
 *
 * Kept in portal_onboarding under `desktopbits:<userId>` (no new table or migration), sealed at rest
 * with the chat key (chat-crypto.ts) bound to the account. A device that stops reporting is dropped
 * after DESKTOP_BITS_TTL_MS; at most DESKTOP_BITS_MAX_DEVICES devices are kept (oldest report goes).
 * An account delete removes the row (account-admin.ts USER_DELETE_PLAN).
 */

import { z } from "zod";
import { ChatCipher } from "./chat-crypto.js";
import { DESKTOP_BITS_KEY_PREFIX } from "./account-admin.js";
import { resolvedBitAvatar, withoutPathsNote } from "../common/bit-avatars.js";

export { DESKTOP_BITS_KEY_PREFIX };
export const DESKTOP_BITS_MAX_DEVICES = 10;
export const DESKTOP_BITS_MAX_PER_DEVICE = 50;
/** A device that hasn't reported in this long is left out (and dropped on the next write). */
export const DESKTOP_BITS_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const text = (max: number) => z.string().max(max).transform((s) => s.replace(/\s+/g, " ").trim());

export const desktopBitSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
  name: text(120),
  role: text(120).optional().default(""),
  color: z.string().regex(/^#[0-9A-Fa-f]{3,8}$/).optional(),
  avatarShape: z.string().regex(/^[a-z0-9-]{1,40}$/).optional(),
  status: z.string().regex(/^[a-z_]{1,32}$/),
  enabled: z.boolean().optional().default(true),
  /** The Mac sidebar's one line (desktop/src/lib/bots.ts botStatusLine). */
  statusLine: text(200).optional().default(""),
  /** The row's time: the last run's end or start. */
  atMs: z.number().int().nonnegative().optional(),
});
export type DesktopBit = z.infer<typeof desktopBitSchema>;

export const desktopBitsReportSchema = z.object({
  deviceId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  machineName: text(80).optional().default(""),
  /** This desktop's hosting agent (its node id), when it has one: its report goes when that agent leaves the account. */
  agentId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional(),
  bits: z.array(desktopBitSchema).max(DESKTOP_BITS_MAX_PER_DEVICE),
});
export type DesktopBitsReport = z.infer<typeof desktopBitsReportSchema>;

export interface DesktopBitsDevice {
  deviceId: string;
  machineName: string;
  agentId?: string;
  reportedAtMs: number;
  bits: DesktopBit[];
}

/** portal_onboarding keyed rows (PortalStore.getKeyedRow / compareAndSetKeyedRow). */
export interface DesktopBitsRows {
  getKeyedRow(key: string): Promise<{ state: unknown; version: number } | null>;
  compareAndSetKeyedRow(key: string, expectedVersion: number | null, state: unknown, nowMs: number): Promise<number | null>;
}

export function desktopBitsAad(userId: string): string {
  return `edgecoder-desktopbits:${userId}`;
}

/** The devices after one report: this device replaced, stale ones dropped, the newest DESKTOP_BITS_MAX_DEVICES kept. */
export function applyReport(devices: DesktopBitsDevice[], report: DesktopBitsReport, nowMs: number): DesktopBitsDevice[] {
  const cutoff = nowMs - DESKTOP_BITS_TTL_MS;
  const others = devices.filter((d) => d.deviceId !== report.deviceId && d.reportedAtMs > cutoff);
  const mine: DesktopBitsDevice = { deviceId: report.deviceId, machineName: report.machineName || "Your Mac", ...(report.agentId ? { agentId: report.agentId } : {}), reportedAtMs: nowMs, bits: report.bits };
  return [mine, ...others].sort((a, b) => b.reportedAtMs - a.reportedAtMs).slice(0, DESKTOP_BITS_MAX_DEVICES);
}

export class DesktopBits {
  constructor(
    private readonly rows: DesktopBitsRows,
    private readonly cipher: ChatCipher = ChatCipher.fromEnv(),
    private readonly now: () => number = Date.now,
  ) {}

  private key(userId: string): string {
    return DESKTOP_BITS_KEY_PREFIX + userId;
  }

  private async read(userId: string): Promise<{ devices: DesktopBitsDevice[]; version: number | null }> {
    const row = await this.rows.getKeyedRow(this.key(userId));
    if (!row) return { devices: [], version: null };
    const sealed = (row.state as { sealed?: unknown } | null)?.sealed;
    let devices: DesktopBitsDevice[] = [];
    if (typeof sealed === "string") {
      try {
        const parsed = JSON.parse(this.cipher.open(sealed, desktopBitsAad(userId)));
        if (Array.isArray(parsed)) devices = parsed as DesktopBitsDevice[];
      } catch {
        // Unreadable (key changed, row tampered with): empty; the next report replaces it.
      }
    }
    return { devices, version: row.version };
  }

  /** The account's devices that reported lately, newest first. */
  async list(userId: string): Promise<DesktopBitsDevice[]> {
    const cutoff = this.now() - DESKTOP_BITS_TTL_MS;
    return (await this.read(userId)).devices.filter((d) => d.reportedAtMs > cutoff);
  }

  /** One device's list replaces what it reported before (a retry on a concurrent write). */
  async report(userId: string, report: DesktopBitsReport): Promise<boolean> {
    return this.write(userId, (devices) => applyReport(devices, report, this.now()));
  }

  /** A device signed out: its bits go (the other devices' stay). */
  async forget(userId: string, deviceId: string): Promise<boolean> {
    return this.write(userId, (devices) => devices.filter((d) => d.deviceId !== deviceId));
  }

  private async write(userId: string, change: (devices: DesktopBitsDevice[]) => DesktopBitsDevice[]): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { devices, version } = await this.read(userId);
      if (version === null && devices.length === 0 && change([]).length === 0) return true;
      const next = change(devices);
      const state = { v: 1, sealed: this.cipher.seal(JSON.stringify(next), desktopBitsAad(userId)) };
      if ((await this.rows.compareAndSetKeyedRow(this.key(userId), version, state, this.now())) !== null) return true;
    }
    return false;
  }
}

/**
 * What GET /portal/api/bots adds: each reported bit no relay or cloud already lists (`listedIds`), once.
 * A bit id two devices report (a copied bits file, or a Mac that got a new device id) is the copy
 * that ran most recently. The account a device's hosting agent is enrolled to doesn't matter: the app
 * reported them signed in to this account (owner, 2026-12-01). Each comes with its real avatar (shape
 * and colour, resolved as the desktop draws it) and its line without the raw "(Files used so far…" note.
 */
export function desktopBitsView(devices: DesktopBitsDevice[], listedIds: Set<string>): Array<DesktopBit & { deviceId: string; machineName: string; reportedAtMs: number }> {
  const best = new Map<string, DesktopBit & { deviceId: string; machineName: string; reportedAtMs: number }>();
  for (const d of devices) {
    for (const b of d.bits) {
      if (listedIds.has(b.id)) continue;
      const have = best.get(b.id);
      if (have && (have.atMs ?? 0) >= (b.atMs ?? 0)) continue;
      best.set(b.id, { ...b, ...resolvedBitAvatar(b), statusLine: withoutPathsNote(b.statusLine ?? ""), deviceId: d.deviceId, machineName: d.machineName, reportedAtMs: d.reportedAtMs });
    }
  }
  return [...best.values()];
}
