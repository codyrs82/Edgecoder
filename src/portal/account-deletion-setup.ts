// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyInstance } from "fastify";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { postControlPlaneAdmin } from "./control-plane-admin.js";
import { AccountDeletion, createDeletionExecutor } from "./account-deletion.js";
import type { AccountBalances } from "./account-admin.js";
import type { PortalStore } from "./store.js";
import { registerAccountDeletionRoutes, type AccountDeletionRouteDeps } from "./routes/account-deletion.js";
import { removeNodeEnrollment } from "./routes/account.js";

/** Wires self-serve account deletion (account-deletion.ts) to the portal's services, registers its routes and starts the tick. */
export function setupAccountDeletion(
  app: FastifyInstance,
  d: {
    store: PortalStore | null | undefined;
    getCurrentUser: AccountDeletionRouteDeps["getCurrentUser"];
    isAdmin: (user: { userId: string; email: string; role?: "user" | "admin"; emailVerified?: boolean }) => Promise<boolean>;
    verifyPassword: AccountDeletionRouteDeps["verifyPassword"];
    passkey: AccountDeletionRouteDeps["passkey"];
    balances: (userId: string) => Promise<AccountBalances>;
    destroyWorkspaces: ((userId: string) => Promise<number>) | null;
    deleteDnsRecord: (nodeId: string) => Promise<unknown>;
    /** CONTROL_PLANE_URL, else the seeds' CONTROL_PLANE_ADMIN_URLS (control-plane-admin.ts). */
    controlPlane: { urls: string[]; adminToken: string; timeoutMs: number };
    mail: {
      configured: boolean;
      sendCode: AccountDeletionRouteDeps["sendCode"];
      sendScheduled: AccountDeletionRouteDeps["sendScheduled"];
      sendDeleted: (input: { email: string }) => Promise<unknown>;
    };
  }
): AccountDeletion | null {
  const store = d.store;
  const execute = createDeletionExecutor({
    payouts: async (userId) => {
      const b = await d.balances(userId);
      return { complete: b.complete, pendingPayouts: b.pendingPayouts, pendingMsat: b.pendingMsat, cSats: b.cSats };
    },
    account: async (userId) => {
      const u = store ? await store.getUserById(userId) : null;
      if (!u) return null;
      return { email: u.email, accountKind: u.email.endsWith("@agents.invalid") ? "agent" : "person", isAdmin: await d.isAdmin(u) };
    },
    destroyWorkspaces: async (userId) => (d.destroyWorkspaces ? d.destroyWorkspaces(userId) : 0),
    unenrollMachines: async (userId) => {
      if (!store) return 0;
      const nodes = await store.listNodesByOwner(userId);
      for (const n of nodes) await removeNodeEnrollment({ store, deleteDnsRecord: d.deleteDnsRecord }, n);
      return nodes.length;
    },
    // The credit account keeps its ledger (accounting); only the name it was given at sign-up (the email) goes.
    detachLedger: async (userId) => {
      if (!d.controlPlane.urls.length || !d.controlPlane.adminToken) return;
      // CONTROL_PLANE_URL, else the seeds' CONTROL_PLANE_ADMIN_URLS; an upsert, so trying the next seed is safe.
      const res = await postControlPlaneAdmin({
        urls: d.controlPlane.urls,
        token: d.controlPlane.adminToken,
        path: "/credits/accounts",
        body: { accountId: `acct-${userId}`, displayName: "Deleted account", ownerUserId: userId },
        timeoutMs: d.controlPlane.timeoutMs
      });
      if (res.reason === "network_error") throw new Error("detach_ledger_unreachable");
      if (res.status === 503) return; // no Postgres on the control plane: it keeps no account names
      if (res.reason) throw new Error(`detach_ledger_${res.status}`);
    },
    deleteRows: async ({ userId, email, accountKind, job, balances }) => {
      if (!store) return { deleted: false, error: "no_database" };
      const r = await store.deleteUserAccount({
        userId,
        email,
        accountKind,
        actorUserId: "self",
        actorEmail: "self",
        reason: "self-serve",
        force: true,
        balances: { ...balances, coordinators: 0 },
        self: { requestedVia: job.via, requestedAtMs: job.requestedAtMs }
      });
      return r.deleted ? { deleted: true } : { deleted: false, error: r.error };
    },
    notifyDeleted: (email) => (email.endsWith("@agents.invalid") ? Promise.resolve() : d.mail.sendDeleted({ email }))
  });
  const deletion = store ? new AccountDeletion({ rows: store, execute, instanceId: `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}` }) : null;

  registerAccountDeletionRoutes(app, {
    deletion,
    getCurrentUser: d.getCurrentUser,
    isAdmin: d.isAdmin,
    verifyPassword: d.verifyPassword,
    countPasskeys: async (userId) => (store ? (await store.listPasskeysByUserId(userId)).length : 0),
    passkey: d.passkey,
    cutAccess: async (userId, keep) => {
      if (!store) return;
      await store.deleteSessionsForUserExcept(userId, keep);
      await store.revokeAllApiKeys(userId);
    },
    emailConfigured: d.mail.configured,
    sendCode: d.mail.sendCode,
    sendScheduled: d.mail.sendScheduled
  });
  deletion?.start();
  return deletion;
}
