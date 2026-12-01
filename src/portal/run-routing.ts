// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Where a bit's or Code session's work runs (owner, 2026-12-01): bits, chats and sessions are
 * account items, and nobody picks a computer for them. Work runs in the cloud. Only a step that
 * needs a computer (local files, a folder, local tools) uses one of the account's connected
 * desktop apps or terminals, chosen here:
 *
 *   1. the one the user is working in now (the device that sent the message),
 *   2. else one that has the item's folder,
 *   3. else the most recently active connected one;
 *   4. none connected: the cloud.
 *
 * A step that needs a particular folder (`folderRequired`) only goes to a device that has it.
 * Without the cloud on this server, work that doesn't need a computer still uses a connected
 * one (most recently active first) rather than wait.
 *
 * An item already bound to a desktop (made before this rule, or running there now) keeps going
 * there while that desktop is connected; when it disconnects mid-run, the existing cloud failover
 * rules decide when the cloud continues (src/portal/cloud-failover/logic.ts: failoverDue).
 * Clients show where something ran only as a neutral note (`ranNote`), never a machine name.
 */

import { failoverDue } from "./cloud-failover/logic.js";

/** One of the account's desktop apps or terminals, as the relay reports it. */
export interface RunDevice {
  agentId: string;
  /** Connected now (the item can be driven there). */
  connected: boolean;
  /** Its last report or activity (ms); null: never. */
  lastActiveMs: number | null;
  /** It has the item's folder (a project the session or bit works in). */
  hasFolder?: boolean;
}

export interface RouteInput {
  devices: RunDevice[];
  /** The step needs a computer: local files, a folder, local tools. */
  needsLocal: boolean;
  /** Only a device with the folder can run it (a session in a desktop project). */
  folderRequired?: boolean;
  /** The device the user is working in now (it sent the message); null from the web or the phone. */
  interactingAgentId?: string | null;
  /** Cloud runners are available on this server. */
  cloudAvailable: boolean;
}

export type RouteWhy = "interacting" | "has_folder" | "recent";
export type RouteDecision =
  | { where: "cloud" }
  | { where: "desktop"; agentId: string; why: RouteWhy }
  /** Nothing can run it now (no cloud here, and no connected device that can). */
  | { where: "none" };

const recency = (d: RunDevice) => d.lastActiveMs ?? 0;

/** Where a new item's (or a step's) work runs. */
export function pickRunner(i: RouteInput): RouteDecision {
  const attached = i.devices.filter((d) => d.connected);
  const candidates = i.folderRequired ? attached.filter((d) => d.hasFolder) : attached;
  if (!i.needsLocal && i.cloudAvailable) return { where: "cloud" };
  if (!candidates.length) return i.cloudAvailable && !i.folderRequired ? { where: "cloud" } : { where: "none" };
  const here = i.interactingAgentId ? candidates.find((d) => d.agentId === i.interactingAgentId) : undefined;
  if (here) return { where: "desktop", agentId: here.agentId, why: "interacting" };
  const sorted = [...candidates].sort((a, b) => recency(b) - recency(a));
  const withFolder = sorted.find((d) => d.hasFolder);
  if (withFolder) return { where: "desktop", agentId: withFolder.agentId, why: "has_folder" };
  return { where: "desktop", agentId: sorted[0].agentId, why: "recent" };
}

export interface TurnInput {
  /** The desktop the item is bound to (made there, or running there now). */
  boundAgentId: string;
  devices: RunDevice[];
  cloudAvailable: boolean;
  nowMs: number;
  /** The failover grace periods (cloud-failover/logic.ts). */
  graceMs: number;
  messageGraceMs?: number;
  /** A message from the web or the phone is waiting. */
  pendingMessage: boolean;
  /** Its next scheduled run, if any. */
  nextDueMs?: number | null;
}

export type TurnDecision =
  | { where: "desktop"; agentId: string }
  | { where: "cloud" }
  /** The desktop is away but still inside its grace period: the turn waits for it (or for the cloud). */
  | { where: "wait" };

/**
 * The next turn of an item bound to a desktop: that desktop while it's connected; once it's away,
 * the cloud as soon as the existing failover rules say so (message grace, then the schedule grace).
 */
export function routeTurn(i: TurnInput): TurnDecision {
  const bound = i.devices.find((d) => d.agentId === i.boundAgentId);
  if (bound?.connected) return { where: "desktop", agentId: bound.agentId };
  if (!i.cloudAvailable) return { where: "wait" };
  const due = failoverDue({ nowMs: i.nowMs, lastHeardMs: bound?.lastActiveMs ?? null, graceMs: i.graceMs, messageGraceMs: i.messageGraceMs, pendingMessage: i.pendingMessage, nextDueMs: i.nextDueMs });
  return due ? { where: "cloud" } : { where: "wait" };
}

/** One desktop an item is bound to, as the failover services and the relays see it. */
export interface BoundTurnInput {
  agentId: string;
  online: boolean;
  /** Its last report (ms); null: never. */
  lastHeardMs: number | null;
  nowMs: number;
  graceMs: number;
  messageGraceMs?: number;
  pendingMessage: boolean;
  nextDueMs?: number | null;
  /** The failover services are the cloud, so it's there unless a caller says otherwise. */
  cloudAvailable?: boolean;
}

/**
 * `routeTurn` for an item bound to one desktop: the one place the cloud failover services
 * (cloud-failover/service.ts, cloud-workspaces/code-failover.ts) and the bot and code relays
 * (routes/bots.ts, routes/code.ts) decide whether a turn goes to the desktop, waits, or runs in the cloud.
 */
export function boundTurn(i: BoundTurnInput): TurnDecision {
  return routeTurn({
    boundAgentId: i.agentId,
    devices: [{ agentId: i.agentId, connected: i.online, lastActiveMs: i.lastHeardMs }],
    cloudAvailable: i.cloudAvailable ?? true,
    nowMs: i.nowMs,
    graceMs: i.graceMs,
    messageGraceMs: i.messageGraceMs,
    pendingMessage: i.pendingMessage,
    nextDueMs: i.nextDueMs,
  });
}

/** The one neutral note about where something ran (never a machine's name). */
export function ranNote(d: { where: string }): string {
  return d.where === "desktop" ? "Ran on Desktop" : d.where === "cloud" ? "Ran in the cloud" : "";
}
