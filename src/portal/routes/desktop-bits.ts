// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyInstance } from "fastify";
import { ChatCipher } from "../chat-crypto.js";
import { DesktopBits, desktopBitsReportSchema, type DesktopBitsRows } from "../desktop-bits.js";

/** The desktop app's report of its bits (desktop-bits.ts): ~4 KiB per bit at most, 50 bits. */
const BODY_LIMIT_BYTES = 256 * 1024;

/** The account's desktop-bits store, when the portal has a database with keyed rows (else null). */
export function desktopBitsFor(store: unknown, cipher?: ChatCipher, now?: () => number): DesktopBits | null {
  const rows = store as Partial<DesktopBitsRows> | null | undefined;
  if (!rows || typeof rows.getKeyedRow !== "function" || typeof rows.compareAndSetKeyedRow !== "function") return null;
  return new DesktopBits(rows as DesktopBitsRows, cipher ?? ChatCipher.fromEnv(), now ?? Date.now);
}

/**
 *   PUT    /portal/api/bots/desktop             { deviceId, machineName, agentId?, bits }   this desktop app's bits (replaces its last report)
 *   DELETE /portal/api/bots/desktop/:deviceId   this desktop app signed out: its bits go
 *
 * Signed in with the app's session (Bearer). GET /portal/api/bots (routes/bots.ts) lists them as `desktopBits`.
 */
export function registerDesktopBitsRoutes(
  app: FastifyInstance,
  deps: { getCurrentUser: (req: { headers: Record<string, unknown> }) => Promise<{ userId: string } | null | undefined>; desktopBits: () => DesktopBits | null },
): void {
  app.put("/portal/api/bots/desktop", { bodyLimit: BODY_LIMIT_BYTES, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const store = deps.desktopBits();
    if (!store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await deps.getCurrentUser(req as never);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const parsed = desktopBitsReportSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_report" });
    if (!(await store.report(user.userId, parsed.data))) return reply.code(503).send({ error: "busy" });
    return reply.send({ ok: true });
  });

  app.delete("/portal/api/bots/desktop/:deviceId", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const store = deps.desktopBits();
    if (!store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await deps.getCurrentUser(req as never);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const deviceId = desktopBitsReportSchema.shape.deviceId.safeParse((req.params as { deviceId?: unknown }).deviceId);
    if (!deviceId.success) return reply.code(400).send({ error: "invalid_device" });
    if (!(await store.forget(user.userId, deviceId.data))) return reply.code(503).send({ error: "busy" });
    return reply.send({ ok: true });
  });
}
