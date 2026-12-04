// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { approveBody, E2E_ID, PASSKEY_CREDENTIAL_ID, putKemBody, putKeyBody, putPasskeyBody, registerDeviceBody, type ChatE2EStore } from "../chat-e2e.js";

/**
 * End-to-end encryption for synced chats (docs/chat-e2e.md): the account setting, devices and
 * wrapped keys. Signed-in only, the caller's own account only. The portal stores what it is sent
 * and can't open any of it.
 *   GET    /me/chat-e2e?deviceId=…          -> status (keys, devices, this device's wraps)
 *   PUT    /me/chat-e2e { chatE2E, offProof? } -> turn the setting on (needs a key) or off
 *   POST   /me/chat-e2e/devices              -> register this device (pending)
 *   POST   /me/chat-e2e/keys                 -> a new current key (first, or a rotation)
 *   POST   /me/chat-e2e/devices/:id/approve  -> wraps and certificate for a device
 *   PUT    /me/chat-e2e/devices/:id/kem      -> a device's ML-KEM-768 key and its certificate (post-quantum wraps)
 *   DELETE /me/chat-e2e/devices/:id          -> revoke a device
 *   GET    /me/chat-e2e/recovery             -> the recovery-code wraps
 *   GET    /me/chat-e2e/passkeys             -> recovery passkeys (credential id, PRF salt, wraps)
 *   GET    /me/chat-e2e/account-passkeys     -> the account's sign-in passkey credential ids (the
 *                                               iPhone offers only these when setting up recovery)
 *   PUT    /me/chat-e2e/passkeys/:credentialId -> set up or update one passkey's wraps (iOS 18+);
 *                                               only for one of the account's own passkeys
 *   DELETE /me/chat-e2e/passkeys/:credentialId -> remove passkey recovery for that passkey
 */
export function registerChatE2ERoutes(
  app: FastifyInstance,
  { store, getCurrentUser }: {
    /** listPasskeysByUserId: the account's sign-in passkeys (PortalStore); absent in tests that don't need it. */
    store: { chatE2E: ChatE2EStore; listPasskeysByUserId?: (userId: string) => Promise<Array<{ credentialId: string }>> } | null;
    getCurrentUser: (req: any) => Promise<{ userId: string } | null>;
  },
): void {
  const auth = async (req: unknown, reply: any): Promise<{ userId: string; s: ChatE2EStore } | null> => {
    if (!store) { reply.code(503).send({ error: "portal_database_not_configured" }); return null; }
    const user = await getCurrentUser(req);
    if (!user) { reply.code(401).send({ error: "not_authenticated" }); return null; }
    return { userId: user.userId, s: store.chatE2E };
  };
  /** The account's own passkey credential ids (base64url, as registered); null when the store can't tell. */
  const accountPasskeys = async (userId: string): Promise<string[] | null> =>
    store?.listPasskeysByUserId ? (await store.listPasskeysByUserId(userId)).map((p) => p.credentialId.replace(/=+$/, "")) : null;
  const fail = (reply: any, error: string) =>
    reply.code(error === "unknown_device" ? 404 : error === "too_many_devices" || error === "too_many_keys" || error === "too_many_passkeys" ? 413 : error === "bad_passkey_wrap" ? 400 : 409).send({ error });

  app.get("/me/chat-e2e", async (req, reply) => {
    const a = await auth(req, reply);
    if (!a) return reply;
    const q = z.object({ deviceId: z.string().regex(E2E_ID).optional() }).safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "invalid_device_id" });
    return reply.send(await a.s.status(a.userId, q.data.deviceId));
  });

  app.put("/me/chat-e2e", async (req, reply) => {
    const a = await auth(req, reply);
    if (!a) return reply;
    const b = z.object({ chatE2E: z.boolean(), offProof: z.string().length(43).regex(/^[A-Za-z0-9_-]+$/).optional() }).strict().safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "invalid_body" });
    const r = await a.s.setEnabled(a.userId, b.data.chatE2E, b.data.offProof);
    if (!r.ok) return fail(reply, r.error);
    return reply.send({ chatE2E: b.data.chatE2E });
  });

  app.post("/me/chat-e2e/devices", async (req, reply) => {
    const a = await auth(req, reply);
    if (!a) return reply;
    const b = registerDeviceBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "invalid_body" });
    const r = await a.s.registerDevice(a.userId, b.data);
    if (!r.ok) return fail(reply, r.error);
    return reply.send({ ok: true });
  });

  app.post("/me/chat-e2e/keys", async (req, reply) => {
    const a = await auth(req, reply);
    if (!a) return reply;
    const b = putKeyBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "invalid_body" });
    const r = await a.s.putKey(a.userId, b.data);
    if (!r.ok) return fail(reply, r.error);
    return reply.send({ ok: true });
  });

  app.post("/me/chat-e2e/devices/:id/approve", async (req, reply) => {
    const a = await auth(req, reply);
    if (!a) return reply;
    const { id } = req.params as { id: string };
    if (!E2E_ID.test(id)) return reply.code(400).send({ error: "invalid_device_id" });
    const b = approveBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "invalid_body" });
    const r = await a.s.approve(a.userId, id, b.data);
    if (!r.ok) return fail(reply, r.error);
    return reply.send({ ok: true });
  });

  app.put("/me/chat-e2e/devices/:id/kem", async (req, reply) => {
    const a = await auth(req, reply);
    if (!a) return reply;
    const { id } = req.params as { id: string };
    if (!E2E_ID.test(id)) return reply.code(400).send({ error: "invalid_device_id" });
    const b = putKemBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "invalid_body" });
    const r = await a.s.putKem(a.userId, id, b.data);
    if (!r.ok) return fail(reply, r.error);
    return reply.send({ ok: true });
  });

  app.delete("/me/chat-e2e/devices/:id", async (req, reply) => {
    const a = await auth(req, reply);
    if (!a) return reply;
    const { id } = req.params as { id: string };
    if (!E2E_ID.test(id)) return reply.code(400).send({ error: "invalid_device_id" });
    if (!(await a.s.revokeDevice(a.userId, id))) return reply.code(404).send({ error: "unknown_device" });
    return reply.send({ ok: true });
  });

  app.get("/me/chat-e2e/recovery", async (req, reply) => {
    const a = await auth(req, reply);
    if (!a) return reply;
    return reply.send({ recovery: await a.s.recovery(a.userId) });
  });

  app.get("/me/chat-e2e/passkeys", async (req, reply) => {
    const a = await auth(req, reply);
    if (!a) return reply;
    return reply.send({ passkeys: await a.s.passkeys(a.userId) });
  });

  // Passkey recovery is set up only with the signed-in account's own passkeys (owner choice): the
  // iPhone passes these as allowCredentials, so another account's passkey on the same phone isn't offered.
  app.get("/me/chat-e2e/account-passkeys", async (req, reply) => {
    const a = await auth(req, reply);
    if (!a) return reply;
    return reply.send({ credentialIds: (await accountPasskeys(a.userId)) ?? [] });
  });

  app.put("/me/chat-e2e/passkeys/:credentialId", async (req, reply) => {
    const a = await auth(req, reply);
    if (!a) return reply;
    const { credentialId } = req.params as { credentialId: string };
    if (!PASSKEY_CREDENTIAL_ID.test(credentialId)) return reply.code(400).send({ error: "invalid_credential_id" });
    const b = putPasskeyBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "invalid_body" });
    const own = await accountPasskeys(a.userId);
    if (own && !own.includes(credentialId)) return reply.code(409).send({ error: "not_account_passkey" });
    const r = await a.s.putPasskey(a.userId, credentialId, b.data);
    if (!r.ok) return fail(reply, r.error);
    return reply.send({ ok: true });
  });

  app.delete("/me/chat-e2e/passkeys/:credentialId", async (req, reply) => {
    const a = await auth(req, reply);
    if (!a) return reply;
    const { credentialId } = req.params as { credentialId: string };
    if (!PASSKEY_CREDENTIAL_ID.test(credentialId)) return reply.code(400).send({ error: "invalid_credential_id" });
    if (!(await a.s.removePasskey(a.userId, credentialId))) return reply.code(404).send({ error: "unknown_passkey" });
    return reply.send({ ok: true });
  });
}
