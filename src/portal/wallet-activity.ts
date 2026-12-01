// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The portal's part of the Wallet's Activity (docs/wallet-activity.md). The coordinator sends the
 * account's items (src/economy/activity-items.ts) with what spent each one as the buyer's side
 * described it; the portal, which holds the user's own chats and cloud workspaces, fills in what it
 * knows better:
 *
 * - a chat named only by id (web chats send no title) gets the chat's title; an end-to-end
 *   encrypted chat (docs/chat-e2e.md) is "Encrypted chat" whatever was stored, so its title never
 *   shows from the ledger side;
 * - cloud workspace time names its Code session (and minutes from the charge at the configured rate).
 *
 * Only the signed-in user's own chats and workspaces are looked up (by user id), so nothing of
 * another account's can be attached.
 */

import { cleanSpendOrigin, type SpendOrigin } from "../common/spend-origin.js";
import { CHAT_E2E_TITLE } from "./chat-e2e.js";
import type { Pool } from "pg";
import { PgWorkspaceStore } from "./cloud-workspaces/store.js";
import { WORKSPACE_GUEST, workspaceConfigFromEnv } from "./cloud-workspaces/logic.js";

/** A web or iOS chat's spends: named by the conversation; the portal fills in the title when the list is read. */
export function portalChatOrigin(conversationId: string): SpendOrigin | undefined {
  return cleanSpendOrigin({ kind: "chat", id: conversationId });
}

type Json = Record<string, unknown>;

export interface ActivityLookups {
  /** The user's chats (id → title; E2E chats have the placeholder title). */
  conversations?: (userId: string) => Promise<Array<{ conversationId: string; title: string }>>;
  /** A cloud workspace, when it is this user's. */
  workspace?: (id: string) => Promise<{ userId: string; sessionKey: string; repo: string } | null>;
  /** cSats per vCPU-minute and vCPUs per workspace, to turn a charge into minutes. */
  workspaceRate?: { cSatsPerVcpuMinute: number; vcpus: number };
}

/** The coordinator's items with the portal's titles (pure apart from the lookups; never throws). */
export async function enrichActivityItems(items: unknown[], userId: string, look: ActivityLookups): Promise<Json[]> {
  const list = items.filter((i): i is Json => !!i && typeof i === "object");
  const needChats = list.some((i) => {
    const o = i.origin as Json | undefined;
    return o && typeof o.id === "string" && (o.kind === "chat" || o.kind === "code" || o.kind === "cloud-code" || o.kind === "helper");
  }) || list.some((i) => i.kind === "cloud_workspace");
  const titles = new Map<string, string>();
  if (needChats && look.conversations) {
    for (const c of await look.conversations(userId).catch(() => [])) titles.set(c.conversationId, c.title);
  }
  const wsCache = new Map<string, { sessionKey: string; repo: string } | null>();
  const out: Json[] = [];
  for (const item of list) {
    const next: Json = { ...item };
    const o = cleanSpendOrigin(item.origin);
    if (o) {
      next.origin = withTitle(o, titles);
    } else if ("origin" in next) {
      delete next.origin;
    }
    if (item.kind === "cloud_workspace" && typeof item.taskId === "string") {
      if (!wsCache.has(item.taskId)) {
        const ws = look.workspace ? await look.workspace(item.taskId).catch(() => null) : null;
        wsCache.set(item.taskId, ws && ws.userId === userId ? { sessionKey: ws.sessionKey, repo: ws.repo } : null);
      }
      const ws = wsCache.get(item.taskId);
      if (ws) {
        // The session's title from the user's chats, else the repository it works on.
        const named = withTitle(cleanSpendOrigin({ kind: "cloud-code", id: ws.sessionKey })!, titles);
        next.origin = named.title || named.encrypted ? named : cleanSpendOrigin({ ...named, title: ws.repo });
      }
      const rate = look.workspaceRate;
      const cSats = Number(item.cSats);
      if (rate && rate.cSatsPerVcpuMinute > 0 && rate.vcpus > 0 && Number.isFinite(cSats)) next.minutes = Math.round((cSats / (rate.cSatsPerVcpuMinute * rate.vcpus)) * 10) / 10;
    }
    out.push(next);
  }
  return out;
}

/** The chat's title from the portal when it has one; an E2E chat loses any title it carried. */
function withTitle(o: SpendOrigin, titles: Map<string, string>): SpendOrigin {
  const ids = [o.id, o.kind === "helper" ? o.parentId : undefined].filter((x): x is string => !!x);
  for (const id of ids) {
    const t = titles.get(id);
    if (t === undefined) continue;
    const isParent = id !== o.id;
    if (t === CHAT_E2E_TITLE) {
      // A helper's own name is its task, written from the chat: dropped with the chat's title.
      const { title: _t, parentTitle: _p, ...rest } = o;
      return { ...rest, encrypted: true };
    }
    if (isParent) o = { ...o, parentTitle: o.parentTitle ?? t };
    else o = { ...o, title: o.title ?? t };
  }
  return cleanSpendOrigin(o) ?? o;
}

/** The cloud workspace lookups from the portal database and the configured rate (server.ts). */
export function workspaceActivityLookups(pool: Pick<Pool, "query">, env: Record<string, string | undefined> = process.env): ActivityLookups {
  const ws = new PgWorkspaceStore(pool);
  return {
    workspace: async (id) => {
      const w = await ws.get(id);
      return w ? { userId: w.userId, sessionKey: w.sessionKey, repo: w.repo } : null;
    },
    workspaceRate: { cSatsPerVcpuMinute: workspaceConfigFromEnv(env).cSatsPerVcpuMinute, vcpus: WORKSPACE_GUEST.cpus },
  };
}
