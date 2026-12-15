// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Cloud workspaces for Code sessions, the pure parts (docs/cloud-workspaces.md, Phase 2): settings
 * from the environment, which sessions can continue in the cloud, caps, cost, the permission mode a
 * session runs with in the cloud, the lines the session shows, and the workspace's idle rules.
 */

import { githubRepoOf } from "../cloud-failover/logic.js";

export const WORKSPACE_IDLE_SUSPEND_MS = 10 * 60_000;
export const WORKSPACE_IDLE_DESTROY_MS = 24 * 60 * 60_000;
/** The machine size (docs: shared-cpu-2x, 2 GB, 10 GB rootfs). */
export const WORKSPACE_GUEST = { cpu_kind: "shared", cpus: 2, memory_mb: 2048 } as const;
export const WORKSPACE_ROOTFS_GB = 10;
/** The executor's port inside the machine (behind Fly's proxy on 443). */
export const WORKSPACE_PORT = 8080;
export const CLOUD_BRANCH_PREFIX = "edgecoder/cloud/";
/** CLOUD_WORKSPACES_IMAGE's default: whatever was pushed last (deploy-workspaces.yml). Pin it in production. */
export const DEFAULT_WORKSPACE_IMAGE = "registry.fly.io/edgecoder-workspaces:latest";
/** An image reference: registry host, repository, then a tag, a sha256 digest, or both. */
export const WORKSPACE_IMAGE_RE = /^[a-z0-9][a-z0-9.-]*(:\d{1,5})?(\/[a-z0-9]+([._-][a-z0-9]+)*)+(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(@sha256:[0-9a-f]{64})?$/;

/**
 * The image new workspace machines are made from (CLOUD_WORKSPACES_IMAGE), and whether it is pinned:
 * a digest, or a tag other than `latest` (the workflow's git-<sha> tags never move). A pinned image
 * means every new workspace runs the same build, and a new build reaches workspaces only when the
 * setting changes. A malformed value falls back to the default (config.ts refuses it at startup).
 */
export function workspaceImage(value: string | undefined): { image: string; pinned: boolean } {
  const v = value?.trim() ?? "";
  const image = v && WORKSPACE_IMAGE_RE.test(v) ? v : DEFAULT_WORKSPACE_IMAGE;
  const digest = /@sha256:[0-9a-f]{64}$/.test(image);
  const tag = /:([A-Za-z0-9_][A-Za-z0-9_.-]*)(@|$)/.exec(image.slice(image.indexOf("/")))?.[1];
  return { image, pinned: digest || (!!tag && tag !== "latest") };
}

/** CLOUD_WORKSPACES_CSATS_PER_VCPU_MINUTE's default (docs/cloud-workspaces.md, "Costs"). */
export const DEFAULT_CSATS_PER_VCPU_MINUTE = 0.4;

export interface WorkspaceConfig {
  enabled: boolean;
  app: string;
  /** Where the executors are reached through Fly's proxy (CLOUD_WORKSPACES_EXECUTOR_URL, default https://<app>.fly.dev). */
  executorUrl: string;
  /** FLY_WORKSPACES_TOKEN set (never the token itself here). */
  hasToken: boolean;
  image: string;
  /** The image is a digest or a fixed tag (workspaceImage); `latest` is not. */
  imagePinned: boolean;
  region: string;
  maxTotal: number;
  maxPerAccount: number;
  sessionCSatsPerDay: number;
  accountCSatsPerDay: number;
  cSatsPerVcpuMinute: number;
  minBalanceCSats: number;
  /** Phase 2b: workspaces get the sandboxed shell and package installs (CLOUD_WORKSPACES_SHELL). */
  shell: boolean;
  /** After a fix, a failed command re-runs once in Auto (docs/failure-digest.md; CLOUD_WORKSPACES_FIX_RERUN, default on). */
  fixRerun: boolean;
}

function int(value: string | undefined, d: number, min: number, max: number): number {
  const n = Number(value);
  return value !== undefined && value.trim() !== "" && Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : d;
}

export function workspaceConfigFromEnv(env: Record<string, string | undefined> = process.env): WorkspaceConfig {
  const rate = Number(env.CLOUD_WORKSPACES_CSATS_PER_VCPU_MINUTE);
  const app = /^[a-z0-9-]{1,63}$/.test(env.CLOUD_WORKSPACES_APP ?? "") ? env.CLOUD_WORKSPACES_APP! : "edgecoder-workspaces";
  const executorUrl = String(env.CLOUD_WORKSPACES_EXECUTOR_URL ?? `https://${app}.fly.dev`).trim();
  const { image, pinned } = workspaceImage(env.CLOUD_WORKSPACES_IMAGE);
  return {
    enabled: /^(on|true|1|yes)$/i.test(String(env.CLOUD_WORKSPACES_ENABLED ?? "").trim()),
    app,
    // Malformed: no executor URL, so no workspace is made (WorkspaceManager.available).
    executorUrl: /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/?$/.test(executorUrl) ? executorUrl.replace(/\/$/, "") : "",
    hasToken: !!env.FLY_WORKSPACES_TOKEN?.trim(),
    image,
    imagePinned: pinned,
    region: /^[a-z]{3}$/.test(env.CLOUD_WORKSPACES_REGION ?? "") ? env.CLOUD_WORKSPACES_REGION! : "ord",
    maxTotal: int(env.CLOUD_WORKSPACES_MAX_TOTAL, 20, 0, 10_000),
    maxPerAccount: int(env.CLOUD_WORKSPACES_MAX_PER_ACCOUNT, 2, 1, 20),
    sessionCSatsPerDay: int(env.CLOUD_WORKSPACES_SESSION_CSATS_PER_DAY, 100, 1, 1_000_000),
    accountCSatsPerDay: int(env.CLOUD_WORKSPACES_ACCOUNT_CSATS_PER_DAY, 500, 1, 10_000_000),
    // Owner-approved 2026-11-30: 0.4 (a running shared-cpu-2x workspace is 0.8 cSats a minute, 48 an hour).
    cSatsPerVcpuMinute: env.CLOUD_WORKSPACES_CSATS_PER_VCPU_MINUTE !== undefined && Number.isFinite(rate) && rate >= 0 && rate <= 1_000 ? rate : DEFAULT_CSATS_PER_VCPU_MINUTE,
    minBalanceCSats: int(env.CLOUD_WORKSPACES_MIN_BALANCE_CSATS, 100, 0, 10_000_000),
    shell: /^(on|true|1|yes)$/i.test(String(env.CLOUD_WORKSPACES_SHELL ?? "").trim()),
    fixRerun: !/^(off|false|0|no)$/i.test(String(env.CLOUD_WORKSPACES_FIX_RERUN ?? "").trim()),
  };
}

// ---- Which sessions can continue in the cloud ----

/**
 * Why a Code session's turn can't run in the cloud right now, checked in this order (owner,
 * 2026-12-15: a session runs in the cloud whenever its Mac is away). Only billing and abuse limits
 * stop it, plus a server with the cloud off and another account's conversation. Nothing about the
 * session itself does: no GitHub connection, no remote or a repository that can't be cloned runs
 * without the repository (code-failover.ts runTurn), an end-to-end encrypted session runs with its
 * device's turn key (e2e-turn.ts), a session never synced starts its account copy, the account's
 * failover switch and the Mac's phone controls don't apply to the cloud.
 */
export type CodeBlock =
  | "server_off"
  | "workspaces_off"
  | "no_sync"
  | "unverified"
  | "unfunded"
  | "wallet_spent"
  | "budget"
  | "account_full"
  | "service_full";

/** The reason in a few words (lower case, for "Can't run it in the cloud: …"). */
export const CODE_BLOCK_TEXT: Record<CodeBlock, string> = {
  server_off: "the cloud isn't on for this server",
  workspaces_off: "the cloud isn't on for this server",
  no_sync: "this session belongs to another account",
  unverified: "verify your email to continue in the cloud",
  unfunded: "add cSats to continue in the cloud",
  wallet_spent: "your cSats balance is spent; add cSats to continue",
  budget: "today's cloud budget is spent; it resets at 00:00 UTC",
  account_full: "your other sessions are running in the cloud; send it again when one finishes",
  service_full: "the cloud is full right now; try again in a few minutes",
};

/** The one line a session shows for a block: the reason and its fix, as a sentence. */
export function codeBlockLine(block: CodeBlock): string {
  const t = CODE_BLOCK_TEXT[block];
  return `${t.charAt(0).toUpperCase()}${t.slice(1)}.`;
}

export interface CodeBlockInput {
  failoverEnabled: boolean;
  workspacesEnabled: boolean;
  /** The session's conversation is this account's, or there is none yet (it starts on the first message). */
  synced: boolean;
  verified: boolean;
  funded: boolean;
  /** A charge for workspace time found the wallet empty and no top-up has been seen since. */
  walletSpent?: boolean;
  /** Today's spend of this session and the account, in cSats. */
  sessionSpentToday: number;
  accountSpentToday: number;
  /** The account's other workspaces with a turn running now, and the service's live workspaces. */
  accountActive: number;
  totalActive: number;
  /** This session already has a workspace (caps on count don't apply to it). */
  hasWorkspace: boolean;
  config: Pick<WorkspaceConfig, "sessionCSatsPerDay" | "accountCSatsPerDay" | "maxPerAccount" | "maxTotal">;
}

export function codeBlock(i: CodeBlockInput): CodeBlock | null {
  if (!i.failoverEnabled) return "server_off";
  if (!i.workspacesEnabled) return "workspaces_off";
  if (!i.synced) return "no_sync";
  if (!i.verified) return "unverified";
  if (i.walletSpent) return "wallet_spent";
  if (!i.funded) return "unfunded";
  if (i.sessionSpentToday >= i.config.sessionCSatsPerDay || i.accountSpentToday >= i.config.accountCSatsPerDay) return "budget";
  if (!i.hasWorkspace && i.accountActive >= i.config.maxPerAccount) return "account_full";
  if (!i.hasWorkspace && i.totalActive >= i.config.maxTotal) return "service_full";
  return null;
}

/** owner/repo from a project's reported remote (only github.com counts). */
export function projectRepo(remote: unknown): string | null {
  return githubRepoOf(remote);
}

// ---- Permission modes ----

export type SessionMode = "ask" | "auto-edits" | "plan" | "auto" | "full";
export const FULL_ACCESS_NOTE = "Full access runs as Auto in the cloud";

/** The mode a session runs with in the cloud: the same, except Full access runs as Auto. */
export function cloudMode(mode: unknown): Exclude<SessionMode, "full"> {
  if (mode === "ask" || mode === "auto-edits" || mode === "plan" || mode === "auto") return mode;
  if (mode === "full") return "auto";
  return "ask";
}

/** Whether a file change needs the owner's approval in this mode (plan: never allowed). */
export function editPolicy(mode: Exclude<SessionMode, "full">): "allow" | "ask" | "refuse" {
  if (mode === "plan") return "refuse";
  if (mode === "ask") return "ask";
  return "allow";
}

// ---- Lines the session shows ----

/** The cloud's working branch for a session. */
export function workBranchFor(sessionKey: string): string {
  const id = sessionKey.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 12) || "session";
  return `${CLOUD_BRANCH_PREFIX}${id}`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The first cloud message: where it continues from, and what didn't follow from the Mac. */
export function continuingText(i: { /** @deprecated Unused: no machine names in Code copy. */ machineName?: string; branch: string | null; ahead?: number; dirty?: boolean; mode?: unknown }): string {
  const from = i.branch ? `origin/${i.branch}` : "the default branch";
  const parts = [`Continuing in the cloud while its desktop app is away, from ${from}.`];
  const ahead = Math.max(0, Math.floor(i.ahead ?? 0));
  const missing = [ahead > 0 ? plural(ahead, "commit") : "", i.dirty ? "uncommitted changes" : ""].filter(Boolean);
  if (missing.length) parts.push(`Its computer had ${missing.join(" and ")} that aren't on GitHub, so they aren't here.`);
  if (i.mode === "full") parts.push(`${FULL_ACCESS_NOTE}.`);
  return parts.join(" ");
}

/** The "machine" Code sessions started in the cloud are listed under (they belong to no Mac). */
export const CLOUD_SESSIONS_AGENT_ID = "cloud-workspaces";
/** Cloud sessions one account may keep. */
export const MAX_CLOUD_SESSIONS = 100;

/** The first message of a session started in the cloud. */
export function cloudStartText(i: { repo: string | null; branch: string | null; mode?: unknown }): string {
  const where = i.repo ? `on ${i.repo}, from ${i.branch ? `origin/${i.branch}` : "the default branch"}.` : "in a new, empty project. Choose a repo when you want to push its changes.";
  return `Working in the cloud ${where}${i.mode === "full" ? ` ${FULL_ACCESS_NOTE}.` : ""}`;
}

/** What the Mac shows when it takes the session back. */
export function handbackText(i: { turns: number; commits: number; branch: string }): string {
  return `Continued in the cloud: ${plural(i.turns, "turn")}, ${plural(i.commits, "commit")} on ${i.branch}`;
}

// ---- Cost and idle ----

/** cSats for running time at a rate per vCPU-minute (rounded to 3 decimals, like the ledger). */
export function workspaceCostCSats(runningMs: number, rate: number, vcpus: number = WORKSPACE_GUEST.cpus): number {
  if (!(runningMs > 0) || !(rate > 0)) return 0;
  return Math.round((runningMs / 60_000) * vcpus * rate * 1000) / 1000;
}

export type WorkspaceState = "creating" | "running" | "suspended" | "destroyed";

/** What the sweep does with a workspace: suspend after 10 min idle, destroy after 24 h idle. */
export function idleAction(i: { state: WorkspaceState; lastUsedAtMs: number; nowMs: number; busy?: boolean }): "suspend" | "destroy" | null {
  if (i.state === "destroyed") return null;
  const idle = i.nowMs - i.lastUsedAtMs;
  if (idle >= WORKSPACE_IDLE_DESTROY_MS) return "destroy";
  if (!i.busy && i.state === "running" && idle >= WORKSPACE_IDLE_SUSPEND_MS) return "suspend";
  return null;
}

/** The UTC day a time falls in (daily caps reset at 00:00 UTC). */
export function utcDay(ms: number): number {
  return Math.floor(ms / 86_400_000) * 86_400_000;
}
