// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Cloud workspaces for the portal server (docs/cloud-workspaces.md, Phase 2): the workspace manager
 * and the Code failover, or null without a database. Nothing is created unless
 * CLOUD_FAILOVER_ENABLED=on, CLOUD_WORKSPACES_ENABLED=on, FLY_WORKSPACES_TOKEN and
 * PORTAL_BOT_SECRETS_KEY are all set.
 */

import type { Pool } from "pg";
import type { CloudInference } from "../cloud-bots/runner.js";
import { BotSecrets } from "../cloud-bots/secrets.js";
import { failoverConfigFromEnv, type KeyedRows } from "../cloud-failover/service.js";
import type { ConversationSyncStore } from "../conversation-sync.js";
import { WorkspaceBilling, type ChargeTransport } from "./billing.js";
import { CodeFailover, type ConversationAccess } from "./code-failover.js";
import { FlyMachines } from "./fly.js";
import { workspaceConfigFromEnv } from "./logic.js";
import { WorkspaceManager } from "./manager.js";
import { PgWorkspaceStore } from "./store.js";

export interface CloudWorkspacesStore {
  pool: Pool;
  conversationSync: Pick<ConversationSyncStore, "pull" | "sync" | "latest" | "head">;
  getConversationOwner(conversationId: string): Promise<string | null>;
  isE2EConversation(conversationId: string): Promise<boolean>;
  chatE2E: { isEnabled(userId: string): Promise<boolean>; status?(userId: string): Promise<{ devices: Array<{ deviceId: string; publicKey: string; status: string }> }> };
  getUserById(userId: string): Promise<{ emailVerified?: boolean } | null>;
}

/** A stored message as the Code failover reads it (an end-to-end encrypted one with its envelope and stored role). */
function accessMessage(m: { messageId: string; role: "user" | "assistant" | "system"; content: string; createdAtMs: number; extra?: Record<string, unknown> | null; e2e?: unknown }) {
  return { messageId: m.messageId, role: m.role, content: m.content, createdAtMs: m.createdAtMs, extra: m.e2e ? null : (m.extra ?? null), ...(m.e2e ? { e2e: m.e2e as Record<string, unknown> } : {}) };
}

/** The synced conversations (conversation-sync.ts) as the Code failover reads and appends them. */
export function conversationAccess(store: Omit<CloudWorkspacesStore, "pool" | "getUserById">): ConversationAccess {
  return {
    owner: (id) => store.getConversationOwner(id),
    accountE2E: (userId) => store.chatE2E.isEnabled(userId),
    create: async (userId, id, title) => {
      const r = await store.conversationSync.sync({ conversationId: id, userId, title: title.slice(0, 200) || "New session", source: "editor", codeSession: true, messages: [] });
      if (!r.ok) throw new Error(`conversation ${r.error}`);
    },
    // End-to-end encrypted chats (the chat, or the account's setting) stay out of the cloud: the portal can't read them and mustn't write plaintext.
    isE2E: async (id) => {
      if (await store.isE2EConversation(id)) return true;
      const owner = await store.getConversationOwner(id);
      return owner ? store.chatE2E.isEnabled(owner) : false;
    },
    // Only the newest rows are read and opened (conversation-sync.ts latest): a long session with big tool events answers as fast as a short one.
    // End-to-end encrypted messages come as their envelopes (content is the placeholder): devices with the key open them.
    latest: async (userId, id, max) => {
      const page = await store.conversationSync.latest(userId, id, Math.max(1, max));
      return (page?.messages ?? []).map(accessMessage);
    },
    page: async (userId, id, max, beforeId) => {
      const page = await store.conversationSync.latest(userId, id, Math.max(1, max), { messageId: beforeId });
      return { messages: (page?.messages ?? []).map(accessMessage), more: !!page?.earlier };
    },
    head: async (userId, id) => {
      const h = await store.conversationSync.head(userId, id);
      return h ? { title: h.title, meta: h.e2e ? null : h.meta, e2eTitle: h.e2eTitle } : null;
    },
    // End-to-end encrypted sessions: only sealed fields and messages, exactly as a device sent them.
    setE2ETitle: async (userId, id, e2eTitle) => {
      const r = await store.conversationSync.sync({ conversationId: id, userId, source: "editor", codeSession: true, e2eTitle, messages: [] });
      if (!r.ok) throw new Error(`conversation ${r.error}`);
    },
    appendE2E: async (userId, id, m) => {
      const r = await store.conversationSync.sync({
        conversationId: id, userId, source: "editor", codeSession: true,
        messages: [{ messageId: m.messageId, role: m.role ?? "user", content: "", createdAtMs: m.createdAtMs, updatedAtMs: Number(m.e2e.t), extra: null, e2e: m.e2e }],
      });
      if (!r.ok) throw new Error(`conversation ${r.error}`);
    },
    envelopes: async (userId, id, ids, fromMs) => {
      const want = new Set(ids);
      const out: Array<{ messageId: string; createdAtMs: number; e2e: Record<string, unknown> }> = [];
      let after: { createdAtMs: number; messageId: string } | undefined = { createdAtMs: Math.max(0, fromMs - 1), messageId: "" };
      // A few pages at most: the waiting messages are the newest the session has.
      for (let i = 0; i < 5 && after && out.length < want.size; i++) {
        const page = await store.conversationSync.pull(userId, id, after);
        if (!page) break;
        for (const m of page.messages) if (want.has(m.messageId) && m.e2e) out.push({ messageId: m.messageId, createdAtMs: m.createdAtMs, e2e: m.e2e as Record<string, unknown> });
        after = page.next ?? undefined;
      }
      return out;
    },
    // Web turns (docs/chat-e2e.md "Web turns"): the account's approved devices, to wrap a web turn's key to.
    e2eDevices: async (userId) => {
      if (!store.chatE2E.status) return [];
      const st = await store.chatE2E.status(userId);
      return st.devices.filter((d) => d.status === "active").map((d) => ({ deviceId: d.deviceId, publicKey: d.publicKey }));
    },
    setHead: async (userId, id, head) => {
      const r = await store.conversationSync.sync({ conversationId: id, userId, source: "editor", codeSession: true, ...(head.title ? { title: head.title.slice(0, 200) } : {}), ...(head.meta ? { meta: head.meta } : {}), messages: [] });
      if (!r.ok) throw new Error(`conversation ${r.error}`);
    },
    append: async (userId, id, messages) => {
      const nowMs = Date.now();
      const r = await store.conversationSync.sync({
        conversationId: id,
        userId,
        source: "editor",
        messages: messages.map((m) => ({ ...m, updatedAtMs: Math.max(nowMs, m.createdAtMs), extra: m.extra ?? null })),
      });
      if (!r.ok) throw new Error(`conversation ${r.error}`);
    },
  };
}

export function createCloudWorkspaces(deps: {
  store: CloudWorkspacesStore | null;
  rows: KeyedRows | null;
  inference: CloudInference;
  githubToken: (userId: string) => Promise<string | null>;
  /** The account's cSats balance (fetchAccountBalances), null when unknown. */
  balance: (userId: string) => Promise<number | null>;
  /** Charges to the seeds' ledger as the portal (POST /ledger/v1/portal-charge); null: time is metered, not charged. */
  charge?: ChargeTransport | null;
  log: { info: (o: object, msg: string) => void; warn: (o: object, msg: string) => void };
  env?: Record<string, string | undefined>;
  /** Plans (src/portal/plans/): the account's perks (null: plans off, the CLOUD_WORKSPACES_* settings apply). */
  perks?: (userId: string) => Promise<{ cloudSessionsAtOnce: number; dailyCloudCapCSats: number; workspaceMsPerMonth: number } | null>;
}): { manager: WorkspaceManager; codeFailover: CodeFailover } | null {
  if (!deps.store || !deps.rows) return null;
  const env = deps.env ?? process.env;
  const config = workspaceConfigFromEnv(env);
  const secrets = BotSecrets.fromEnv(env);
  const token = env.FLY_WORKSPACES_TOKEN?.trim();
  const fly = config.enabled && token ? new FlyMachines({ app: config.app, token }) : null;
  const log = { info: (o: object, m: string) => deps.log.info(o, m), warn: (o: object, m: string) => deps.log.warn(o, m) };
  const perks = deps.perks;
  const billing = deps.charge
    ? new WorkspaceBilling({ rows: deps.rows, charge: deps.charge, rate: config.cSatsPerVcpuMinute, log, ...(perks ? { includedMsFor: async (userId: string) => (await perks(userId))?.workspaceMsPerMonth ?? 0 } : {}) })
    : null;
  const manager = new WorkspaceManager({
    config, store: new PgWorkspaceStore(deps.store.pool), fly, secrets, billing, log,
    ...(perks ? { maxPerAccountFor: async (userId: string) => (await perks(userId))?.cloudSessionsAtOnce ?? null } : {}),
  });
  // A moving tag means new workspaces run whatever was pushed last (docs/cloud-workspaces.md, "The image").
  if (fly && !config.imagePinned) log.warn({ image: config.image }, "cloud_workspaces_image_unpinned: set CLOUD_WORKSPACES_IMAGE to a digest or git-<sha> tag");
  const store = deps.store;
  const codeFailover = new CodeFailover({
    failover: failoverConfigFromEnv(env),
    workspacesEnabled: config.enabled,
    rows: deps.rows,
    manager,
    conversations: conversationAccess(store),
    githubToken: deps.githubToken,
    secretsEnabled: secrets.enabled,
    account: async (userId) => {
      const [user, balance] = await Promise.all([store.getUserById(userId).catch(() => null), deps.balance(userId).catch(() => null)]);
      return { verified: user?.emailVerified === true, funded: balance !== null && balance >= config.minBalanceCSats };
    },
    inference: deps.inference,
    caps: { sessionCSatsPerDay: config.sessionCSatsPerDay, accountCSatsPerDay: config.accountCSatsPerDay, maxPerAccount: config.maxPerAccount, maxTotal: config.maxTotal },
    ...(perks
      ? { capsFor: async (userId: string) => { const p = await perks(userId); return p ? { accountCSatsPerDay: p.dailyCloudCapCSats, maxPerAccount: p.cloudSessionsAtOnce } : null; } }
      : {}),
    shell: config.shell,
    fixRerun: config.fixRerun,
    // docs/chat-e2e.md "Sessions started in the cloud" and "Web turns": on unless CODE_E2E_ANYWHERE=off
    // (owner, 2026-12-15: an encrypted session runs in the cloud from any device).
    e2eAnywhere: !/^(off|false|0|no)$/i.test(env.CODE_E2E_ANYWHERE?.trim() ?? ""),
    portalUrl: /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/?$/.test(env.PORTAL_PUBLIC_URL?.trim() ?? "") ? env.PORTAL_PUBLIC_URL!.trim() : "https://edgecoder.io",
    log,
  });
  return { manager, codeFailover };
}
