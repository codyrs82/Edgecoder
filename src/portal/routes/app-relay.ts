// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyInstance } from "fastify";
import { APP_SYNC_BODY_LIMIT, appDeviceIdSchema, appSyncSchema, type AppRelay } from "../app-relay.js";
import { MAX_SNAPSHOT_BYTES } from "../../common/bot-relay.js";
import { cliBearer, cliLoginFor, type CliLogin } from "../cli-login.js";
import { registerCliLoginRoutes } from "./cli-login.js";

/** How often an app syncs (it may sync sooner right after a change). */
export const APP_POLL_MS = 2_000;

/**
 * The signed-in app's relay (src/portal/app-relay.ts), with the app's own portal session (Bearer):
 *
 *   POST   /portal/api/app/sync                { deviceId, machineName?, agentId?, code?, bots?, results? }
 *          -> { accountId, commands: [{ commandId, kind: "bot"|"code", body, requestedBy }], pollMs }
 *   DELETE /portal/api/app/devices/:deviceId   this app signed out: it leaves the account's lists
 *
 * The account is always the session's (acct-<user>); nothing in the body names one. A terminal signed
 * in with `edgecoder login` uses its scoped CLI token here (routes/cli-login.ts): these two routes
 * (and cli logout) are the only ones that take it.
 */
export function registerAppRelayRoutes(
  app: FastifyInstance,
  deps: {
    getCurrentUser: (req: { headers: Record<string, unknown> }) => Promise<{ userId: string; email?: string } | null | undefined>;
    appRelay: () => AppRelay | null;
    /** The portal store (CLI login); left out in tests that don't need it. */
    store?: unknown;
  },
): void {
  let login: CliLogin | null | undefined;
  const cliLogin = () => (login === undefined ? (login = cliLoginFor(deps.store)) : login);
  const getUserById = async (userId: string) => {
    const s = deps.store as { getUserById?: (id: string) => Promise<{ userId: string; email: string } | null> } | undefined;
    return typeof s?.getUserById === "function" ? s.getUserById(userId) : null;
  };
  registerCliLoginRoutes(app, { getCurrentUser: deps.getCurrentUser, getUserById, cliLogin });
  /** The app's session, or a terminal's CLI token (a user that still exists). */
  async function appUser(req: { headers: Record<string, unknown> }): Promise<{ userId: string } | null> {
    const user = await deps.getCurrentUser(req);
    if (user) return user;
    const token = cliBearer(req.headers);
    const userId = token ? await cliLogin()?.userOf(token) : null;
    return userId && (await getUserById(userId)) ? { userId } : null;
  }
  app.post("/portal/api/app/sync", { bodyLimit: APP_SYNC_BODY_LIMIT, config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const user = await appUser(req as never);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const relay = deps.appRelay();
    if (!relay) return reply.code(503).send({ error: "portal_database_not_configured" });
    const parsed = appSyncSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_sync", detail: parsed.error.issues[0] ? `${parsed.error.issues[0].path.join(".")}: ${parsed.error.issues[0].message}`.slice(0, 200) : undefined });
    for (const part of [parsed.data.code, parsed.data.bots]) {
      if (part && Buffer.byteLength(JSON.stringify(part)) > MAX_SNAPSHOT_BYTES) return reply.code(413).send({ error: "snapshot_too_large" });
    }
    const r = await relay.sync(user.userId, parsed.data);
    if (!r) return reply.code(503).send({ error: "busy" });
    return reply.send({ accountId: `acct-${user.userId}`, commands: r.commands, pollMs: APP_POLL_MS });
  });

  app.delete("/portal/api/app/devices/:deviceId", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const user = await appUser(req as never);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const relay = deps.appRelay();
    if (!relay) return reply.code(503).send({ error: "portal_database_not_configured" });
    const deviceId = appDeviceIdSchema.safeParse((req.params as { deviceId?: unknown }).deviceId);
    if (!deviceId.success) return reply.code(400).send({ error: "invalid_device" });
    if (!(await relay.forget(user.userId, deviceId.data))) return reply.code(503).send({ error: "busy" });
    return reply.send({ ok: true });
  });
}
