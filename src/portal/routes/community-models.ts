// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyInstance } from "fastify";
import { z } from "zod";

/**
 * Account setting: allow community models (opt-in, default off; site-docs/guide/community-models.md).
 *   GET /me/community-models  -> { allowCommunityModels, updatedAtMs }
 *   PUT /me/community-models  { allowCommunityModels: boolean }
 * One setting on the account, so the web, every desktop and the iPhone agree. The pickers list
 * community models with a "Community" tag and ask before one is used while it is off; the
 * coordinator refuses a community model for an account that has it off
 * (GET /internal/community-models/:accountId, src/swarm/coordinator/community-models.ts).
 */
export type CommunityModelsStore = {
  getCommunityModels(userId: string): Promise<{ allowCommunityModels: boolean; updatedAtMs: number | null }>;
  setCommunityModels(userId: string, allow: boolean, atMs?: number): Promise<void>;
};

export function registerCommunityModelsRoutes(
  app: FastifyInstance,
  { store, getCurrentUser }: { store: CommunityModelsStore | null; getCurrentUser: (req: any) => Promise<{ userId: string } | null> }
): void {
  app.get("/me/community-models", async (req, reply) => {
    if (!store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await getCurrentUser(req);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    return reply.send(await store.getCommunityModels(user.userId));
  });

  app.put("/me/community-models", async (req, reply) => {
    if (!store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await getCurrentUser(req);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const body = z.object({ allowCommunityModels: z.boolean() }).strict().safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_body", detail: "Send { allowCommunityModels: true | false }." });
    const atMs = Date.now();
    await store.setCommunityModels(user.userId, body.data.allowCommunityModels, atMs);
    return reply.send({ allowCommunityModels: body.data.allowCommunityModels, updatedAtMs: atMs });
  });
}

/** A coordinator account id ("acct-<userId>") to the portal user, or null (an agent id, an unowned machine). */
export function userIdForAccount(accountId: string): string | null {
  return accountId.startsWith("acct-") && accountId.length > 5 ? accountId.slice(5) : null;
}

/**
 * GET /internal/community-models/:accountId (inside the portal's token-checked /internal plugin):
 * whether a coordinator account allows community models. Unknown accounts: false.
 */
export function registerCommunityModelsInternalRoute(internal: FastifyInstance, deps: { store: CommunityModelsStore | null | undefined }): void {
  internal.get("/internal/community-models/:accountId", async (req, reply) => {
    if (!deps.store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const accountId = String((req.params as { accountId?: unknown }).accountId ?? "").slice(0, 200);
    const userId = userIdForAccount(accountId);
    if (!userId) return reply.send({ accountId, allowCommunityModels: false });
    const s = await deps.store.getCommunityModels(userId);
    return reply.send({ accountId, allowCommunityModels: s.allowCommunityModels });
  });
}
