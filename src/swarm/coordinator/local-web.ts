// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Web calls on the owner's own machine, coordinator side (src/web-tool/local-web.ts has the chain).
 *
 *   - Which machine: only the requesting device's own agent (the signed caller, basis.ts), and only
 *     when its verified owner (agent_ownership) is the chat's account, it reported local web in a
 *     signed heartbeat in the last few minutes, and its mesh WebSocket proved its key. Never "another
 *     machine of the account", so never the machine serving the chat's model unless that machine is
 *     the requester itself. No requester agent (the portal: a browser or the phone can't prove one),
 *     or that agent can't do it: null, and the call runs on EdgeCoder's servers.
 *   - The frame is signed with this coordinator's identity key and goes only down that socket.
 *   - The answer settles only a command this coordinator sent to that very agent, once; it is
 *     cleaned again before anything uses it. No answer in time: null, and the caller falls back.
 */

import type { SearchResult } from "../../web-tool/brave.js";
import type { FetchedPage } from "../../web-tool/fetch-page.js";
import { cleanLocalPage, cleanLocalResults, createLocalWebFrame, LOCAL_READ_WAIT_MS, LOCAL_SEARCH_WAIT_MS, LOCAL_WEB_REPORT_TTL_MS, type LocalWebCapability, type LocalWebRequest, type LocalWebResult } from "../../web-tool/local-web.js";
import { agentControlConnected, sendAgentControlFrame } from "./model-control.js";

const MAX_PENDING = 2_000;

interface Pending {
  agentId: string;
  accountId: string;
  settle: (r: LocalWebResult | null) => void;
  timer: NodeJS.Timeout;
}
const pending = new Map<string, Pending>();
/** agentId -> what it reported in its last signed heartbeat. */
const reports = new Map<string, LocalWebCapability & { atMs: number }>();

/** A signed heartbeat's localWeb (absent: the agent does none, e.g. an older release). */
export function noteLocalWebReport(agentId: string, cap: LocalWebCapability | undefined, nowMs = Date.now()): void {
  if (!cap || (!cap.search && !cap.read)) reports.delete(agentId);
  else reports.set(agentId, { search: cap.search, read: cap.read, atMs: nowMs });
}

/**
 * The rule (docs/web-tool.md, "Where it runs"): a local_web frame goes only to the agent of the
 * device that made the call. Checked again right before any frame is sent.
 */
export function mayRunLocalWeb(targetAgentId: string, requesterAgentId: string | undefined): boolean {
  return typeof requesterAgentId === "string" && requesterAgentId.length > 0 && targetAgentId === requesterAgentId;
}

export interface LocalWebDeps {
  /** Owner account per agent (agent_ownership; agent-accounts.ts accountsFor). */
  accountsFor: (agentIds: string[], nowMs: number) => Promise<Map<string, string | null>>;
  connected: (agentId: string) => boolean;
  send: (agentId: string, frame: string) => boolean;
  coordinatorId: () => string;
  privateKeyPem: () => string;
  now?: () => number;
}

export class LocalWebRelay {
  constructor(private readonly d: LocalWebDeps) {}
  private now() {
    return this.d.now?.() ?? Date.now();
  }

  /**
   * The requesting device's agent when it can do `kind` now (its owner is the account, a fresh
   * report, an authenticated socket), else null. Never any other machine of the account.
   */
  async target(accountId: string, kind: keyof LocalWebCapability, requesterAgentId: string | undefined): Promise<string | null> {
    if (!requesterAgentId) return null;
    const now = this.now();
    const r = reports.get(requesterAgentId);
    if (!r || !r[kind] || now - r.atMs >= LOCAL_WEB_REPORT_TTL_MS || !this.d.connected(requesterAgentId)) return null;
    const owners = await this.d.accountsFor([requesterAgentId], now);
    return owners.get(requesterAgentId) === accountId ? requesterAgentId : null;
  }

  /** What the requesting device can do itself now (status). */
  async available(accountId: string, requesterAgentId: string | undefined): Promise<LocalWebCapability> {
    const [search, read] = await Promise.all([this.target(accountId, "search", requesterAgentId), this.target(accountId, "read", requesterAgentId)]);
    return { search: search !== null, read: read !== null };
  }

  /** Send one command to one agent and wait for its answer (null: undelivered, refused, failed or late). */
  private ask(agentId: string, requesterAgentId: string, accountId: string, request: LocalWebRequest, waitMs: number): Promise<LocalWebResult | null> {
    // The guard: whatever picked `agentId`, a frame never goes to a machine other than the requester's.
    if (!mayRunLocalWeb(agentId, requesterAgentId)) return Promise.resolve(null);
    if (pending.size >= MAX_PENDING) return Promise.resolve(null);
    const frame = createLocalWebFrame({ request, agentId, coordinatorId: this.d.coordinatorId(), requestedBy: accountId, privateKeyPem: this.d.privateKeyPem(), nowMs: this.now() });
    return new Promise((resolve) => {
      const id = frame.command.id;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve(null);
      }, waitMs);
      timer.unref?.();
      pending.set(id, { agentId, accountId, timer, settle: resolve });
      if (!this.d.send(agentId, JSON.stringify(frame))) {
        clearTimeout(timer);
        pending.delete(id);
        resolve(null);
      }
    });
  }

  /** Results from the requesting device's own SearXNG, or null (none, down, late, or nothing found). */
  async search(accountId: string, query: string, count: number, requesterAgentId: string | undefined): Promise<SearchResult[] | null> {
    const agentId = await this.target(accountId, "search", requesterAgentId);
    if (!agentId || !requesterAgentId) return null;
    const r = await this.ask(agentId, requesterAgentId, accountId, { action: "search", args: { query: query.slice(0, 400), count } }, LOCAL_SEARCH_WAIT_MS);
    if (!r || r.status !== "done") return null;
    const results = cleanLocalResults(r.results, count);
    return results.length ? results : null;
  }

  /** A page read by the requesting device itself, or null. */
  async read(accountId: string, url: string, requesterAgentId: string | undefined): Promise<FetchedPage | null> {
    const agentId = await this.target(accountId, "read", requesterAgentId);
    if (!agentId || !requesterAgentId) return null;
    const r = await this.ask(agentId, requesterAgentId, accountId, { action: "read", args: { url } }, LOCAL_READ_WAIT_MS);
    if (!r || r.status !== "done") return null;
    return cleanLocalPage(r.page);
  }
}

/** The agent's signed answer (its request proved it is `agentId`). */
export function acceptLocalWebResult(agentId: string, result: LocalWebResult): { ok: boolean; error?: string } {
  const p = pending.get(result.commandId);
  // Only a command this coordinator sent to this very agent, and only once.
  if (!p || p.agentId !== agentId) return { ok: false, error: "unknown_command" };
  pending.delete(result.commandId);
  clearTimeout(p.timer);
  p.settle(result);
  return { ok: true };
}

/** The coordinator's relay (ownership rows, the mesh socket, its identity key). */
export function defaultLocalWebDeps(input: Pick<LocalWebDeps, "accountsFor" | "coordinatorId" | "privateKeyPem">): LocalWebDeps {
  return { ...input, connected: agentControlConnected, send: sendAgentControlFrame };
}

/** Test hook. */
export function resetLocalWebForTests(): void {
  for (const p of pending.values()) clearTimeout(p.timer);
  pending.clear();
  reports.clear();
}
