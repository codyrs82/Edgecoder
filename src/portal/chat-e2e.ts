// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

// End-to-end encryption for synced chats (docs/chat-e2e.md). The portal's part is storage only: the
// account setting, each device's public key, and the account chat key wrapped per device and for
// the recovery code and for recovery passkeys (iOS 18+, WebAuthn PRF). Nothing here can unwrap or decrypt anything: there is no key on this side.
// Post-quantum (docs/security/post-quantum.md, Phase 2): a device that can do ML-KEM-768 (iPhone on
// iOS 26+) also publishes an ML-KEM-768 public key, certified by a key holder, and its wraps are `v: 2`
// (P-256 ECDH + ML-KEM-768 combined with HKDF). Both versions are stored the same way.
// The shapes are checked (sizes, base64url, versions) so a bad client can't store junk.

import type { Pool, PoolClient } from "pg";
import { z } from "zod";

/** A title the portal shows for a chat whose real title is end-to-end encrypted. */
export const CHAT_E2E_TITLE = "Encrypted chat";
/** What the web app shows for a message it can't read (end-to-end encrypted). */
export const CHAT_E2E_PLACEHOLDER = "[End-to-end encrypted: open this chat in the EdgeCoder app on one of your devices]";
/** Devices an account may register (revoked ones included). */
export const CHAT_E2E_MAX_DEVICES = 50;
/** Chat keys an account may have (one per rotation). */
export const CHAT_E2E_MAX_KEYS = 100;
/** A message's envelope ciphertext, base64url characters (content and tool events together). */
export const CHAT_E2E_MESSAGE_MAX_CHARS = 2_000_000;
/** A title or meta envelope ciphertext, base64url characters. */
export const CHAT_E2E_FIELD_MAX_CHARS = 16_000;

// ── shapes (what the desktop's chat-e2e-crypto.ts makes) ──

const B64U = /^[A-Za-z0-9_-]+$/;
const b64u = (min: number, max: number) => z.string().min(min).max(max).regex(B64U);
export const E2E_ID = /^[A-Za-z0-9_-]{8,64}$/;
const id = z.string().regex(E2E_ID);
/** 32-byte HKDF or HMAC output. */
const mac32 = z.string().length(43).regex(B64U);
/** P-256 uncompressed point (65 bytes). */
const p256 = z.string().length(87).regex(B64U);
/** 12-byte nonce. */
const nonce = z.string().length(16).regex(B64U);

/** A 32-byte key under AES-GCM: 48 bytes = 64 characters. */
const keyCiphertext = z.string().length(64).regex(B64U);
/**
 * `w` (cloud turns, docs/chat-e2e.md "Cloud turns"): the message is sealed under a one-time turn key
 * (`kid` t_…), and `w` is that key wrapped under the chat key by the device that sent the turn.
 */
const turnKeyWrap = z.object({ v: z.literal(1), kid: id, n: nonce, c: keyCiphertext }).strict();
/**
 * `pw` (web turns, docs/chat-e2e.md "Web turns"): the message is sealed under a one-time key the web
 * app made (`kid` w_…), and `pw` is that key wrapped by the portal to each active device's P-256 key.
 */
const webTurnWraps = z
  .record(z.string().regex(E2E_ID), z.object({ epk: p256, n: nonce, c: keyCiphertext }).strict())
  .refine((r) => Object.keys(r).length >= 1 && Object.keys(r).length <= 20);
/** Every message envelope, the portal's own web-turn ones (`pw`, kid w_…) included. */
export const anyMessageEnvelope = z.object({ v: z.literal(1), kid: id, t: z.number().int().nonnegative(), n: nonce, c: b64u(22, CHAT_E2E_MESSAGE_MAX_CHARS), w: turnKeyWrap.optional(), pw: webTurnWraps.optional() }).strict();
/**
 * A message envelope as a client may send it (conversation sync, Code commands): never a web turn's.
 * Anyone who knows a device's public key could make a `pw` wrap, so only the portal writes those
 * (code-failover.ts e2eWebTurn), and devices open them only in Code sessions.
 */
export const messageEnvelope = anyMessageEnvelope.refine((e) => e.pw === undefined && !e.kid.startsWith("w_"), { message: "web_turn_envelope" });
export const fieldEnvelope = z.object({ v: z.literal(1), kid: id, n: nonce, c: b64u(22, CHAT_E2E_FIELD_MAX_CHARS) }).strict();
/** v1: ECDH P-256 + HKDF + AES-256-GCM. */
export const deviceWrapV1 = z.object({ v: z.literal(1), kid: id, epk: p256, n: nonce, c: keyCiphertext }).strict();
/** ML-KEM-768 public key (1184 bytes). */
export const MLKEM768_PUBLIC_KEY_CHARS = 1579;
const mlkem768Public = z.string().length(MLKEM768_PUBLIC_KEY_CHARS).regex(B64U);
/** ML-KEM-768 ciphertext (1088 bytes). */
const mlkem768Ciphertext = z.string().length(1451).regex(B64U);
/** v2 (hybrid post-quantum): P-256 ECDH and ML-KEM-768, both secrets through HKDF, AES-256-GCM. */
export const deviceWrapV2 = z.object({ v: z.literal(2), kid: id, epk: p256, kct: mlkem768Ciphertext, n: nonce, c: keyCiphertext }).strict();
export const deviceWrap = z.discriminatedUnion("v", [deviceWrapV1, deviceWrapV2]);
export const recoveryWrap = z.object({ v: z.literal(1), kid: id, n: nonce, c: keyCiphertext }).strict();
/** A WebAuthn credential id, base64url (Apple's are 20 bytes; the spec allows up to 1023). */
export const PASSKEY_CREDENTIAL_ID = /^[A-Za-z0-9_-]{16,342}$/;
const credentialId = z.string().regex(PASSKEY_CREDENTIAL_ID);
/** The chat key wrapped under a passkey's PRF output (iOS 18+): which passkey, which salt, the wrap. */
export const passkeyWrap = z.object({ v: z.literal(1), kid: id, cid: credentialId, s: mac32, n: nonce, c: keyCiphertext }).strict();
/** Recovery passkeys an account may have. */
export const CHAT_E2E_MAX_PASSKEYS = 10;

export const registerDeviceBody = z.object({ deviceId: id, publicKey: p256, label: z.string().min(1).max(80) }).strict();
/**
 * PUT /me/chat-e2e/devices/:id/kem: a device's ML-KEM-768 public key, with a key holder's
 * certificate over it (HMAC under the chat key, `kem:<deviceId>:<publicKey>:<kemPublicKey>`). The
 * portal can't check the certificate; devices wrap v2 only to a key whose certificate verifies.
 */
export const putKemBody = z.object({ kemPublicKey: mlkem768Public, kemCert: mac32, kemCertKeyId: id }).strict();
export const putKeyBody = z.object({
  keyId: id,
  commit: mac32,
  endorsedBy: id.optional(),
  endorsement: mac32.optional(),
  wraps: z.array(z.object({ deviceId: id, wrapped: deviceWrap }).strict()).min(1).max(CHAT_E2E_MAX_DEVICES),
  certs: z.array(z.object({ deviceId: id, cert: mac32 }).strict()).max(CHAT_E2E_MAX_DEVICES),
  recovery: z.array(z.object({ keyId: id, wrapped: recoveryWrap }).strict()).min(1).max(CHAT_E2E_MAX_KEYS),
}).strict();
export const approveBody = z.object({
  wraps: z.array(z.object({ keyId: id, wrapped: deviceWrap }).strict()).min(1).max(CHAT_E2E_MAX_KEYS),
  cert: mac32,
  certKeyId: id,
}).strict();

/** PUT /me/chat-e2e/passkeys/:credentialId: every wrap for that passkey (they replace the old ones), one salt. */
export const putPasskeyBody = z.object({
  wraps: z.array(z.object({ keyId: id, wrapped: passkeyWrap }).strict()).min(1).max(CHAT_E2E_MAX_KEYS),
}).strict();

export type RegisterDeviceInput = z.infer<typeof registerDeviceBody>;
export type PutKemInput = z.infer<typeof putKemBody>;
export type PutPasskeyInput = z.infer<typeof putPasskeyBody>;
export type PutKeyInput = z.infer<typeof putKeyBody>;
export type ApproveInput = z.infer<typeof approveBody>;

export interface ChatE2EStatus {
  chatE2E: boolean;
  currentKeyId: string | null;
  /** A key holder's HMAC saying "off" for the current key: devices don't go back to plaintext without it. */
  offProof: string | null;
  keys: Array<{ keyId: string; commit: string; endorsedBy: string | null; endorsement: string | null; createdAtMs: number }>;
  devices: Array<{
    deviceId: string; publicKey: string; label: string; status: "pending" | "active" | "revoked"; cert: string | null; certKeyId: string | null; createdAtMs: number;
    /** Post-quantum devices only: ML-KEM-768 public key and a key holder's certificate over it. */
    kemPublicKey: string | null; kemCert: string | null; kemCertKeyId: string | null;
  }>;
  wraps: Array<{ keyId: string; wrapped: unknown }>;
  /** Recovery passkeys (iOS 18+) and the keys each one opens; their wraps come from GET /me/chat-e2e/passkeys. */
  passkeys: Array<{ credentialId: string; keyIds: string[]; createdAtMs: number }>;
}

export interface ChatE2EPasskey {
  credentialId: string;
  /** base64url PRF salt to ask this passkey for (the same in every one of its wraps). */
  salt: string;
  createdAtMs: number;
  wraps: Array<{ keyId: string; wrapped: unknown }>;
}

export const CHAT_E2E_SCHEMA_SQL = `
ALTER TABLE portal_users ADD COLUMN IF NOT EXISTS chat_e2e BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE portal_users ADD COLUMN IF NOT EXISTS chat_e2e_key_id TEXT;
ALTER TABLE portal_users ADD COLUMN IF NOT EXISTS chat_e2e_off_proof TEXT;
ALTER TABLE portal_messages ADD COLUMN IF NOT EXISTS e2e TEXT;
ALTER TABLE portal_conversations ADD COLUMN IF NOT EXISTS e2e_title TEXT;
ALTER TABLE portal_conversations ADD COLUMN IF NOT EXISTS e2e_meta TEXT;
CREATE TABLE IF NOT EXISTS portal_chat_e2e_keys (
  user_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  key_commit TEXT NOT NULL,
  endorser_key_id TEXT,
  endorsement TEXT,
  created_at_ms BIGINT NOT NULL,
  PRIMARY KEY (user_id, key_id)
);
CREATE TABLE IF NOT EXISTS portal_chat_e2e_devices (
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  label TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'revoked')),
  cert TEXT,
  cert_key_id TEXT,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (user_id, device_id)
);
CREATE TABLE IF NOT EXISTS portal_chat_e2e_wraps (
  user_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  wrapped TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  PRIMARY KEY (user_id, key_id, recipient)
);
ALTER TABLE portal_chat_e2e_devices ADD COLUMN IF NOT EXISTS kem_public_key TEXT;
ALTER TABLE portal_chat_e2e_devices ADD COLUMN IF NOT EXISTS kem_cert TEXT;
ALTER TABLE portal_chat_e2e_devices ADD COLUMN IF NOT EXISTS kem_cert_key_id TEXT;
`;

/** New nullable/defaulted columns and three new tables (no rewrite of existing rows). Owner approval needed. */
export async function migrateChatE2E(pool: Pick<Pool, "query">): Promise<void> {
  await pool.query(CHAT_E2E_SCHEMA_SQL);
}

const RECOVERY = "recovery";
const deviceRecipient = (deviceId: string) => `device:${deviceId}`;
/** Passkey wraps share the wraps table (no schema change): recipient `passkey:<credential id>`. */
const PASSKEY_PREFIX = "passkey:";
const passkeyRecipient = (credentialId: string) => `${PASSKEY_PREFIX}${credentialId}`;

interface PasskeyRow { key_id: string; recipient: string; wrapped: string; created_at_ms: string | number }

function groupPasskeys(rows: PasskeyRow[]): ChatE2EPasskey[] {
  const by = new Map<string, ChatE2EPasskey>();
  for (const r of rows) {
    const credentialId = r.recipient.slice(PASSKEY_PREFIX.length);
    const wrapped = JSON.parse(r.wrapped) as { s?: unknown };
    const p = by.get(credentialId) ?? { credentialId, salt: typeof wrapped.s === "string" ? wrapped.s : "", createdAtMs: Number(r.created_at_ms), wraps: [] };
    p.createdAtMs = Math.min(p.createdAtMs, Number(r.created_at_ms));
    p.wraps.push({ keyId: r.key_id, wrapped });
    by.set(credentialId, p);
  }
  return [...by.values()];
}

export type ChatE2EError =
  | "no_key"            // turning on before a key exists
  | "endorsement_required" // a second key must be endorsed by the current one
  | "key_exists"
  | "unknown_device"
  | "unknown_key"
  | "device_conflict"   // the device id is taken by another key, or was revoked
  | "too_many_devices"
  | "too_many_keys"
  | "too_many_passkeys"
  | "bad_passkey_wrap"; // wraps naming another passkey, mixing salts, or repeating a key

export class ChatE2EStore {
  constructor(private readonly pool: Pool) {}

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (err) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  async isEnabled(userId: string): Promise<boolean> {
    const r = await this.pool.query(`SELECT chat_e2e FROM portal_users WHERE user_id = $1`, [userId]);
    return r.rows[0]?.chat_e2e === true;
  }

  async status(userId: string, deviceId?: string): Promise<ChatE2EStatus> {
    const [u, keys, devices, wraps, passkeys] = await Promise.all([
      this.pool.query(`SELECT chat_e2e, chat_e2e_key_id, chat_e2e_off_proof FROM portal_users WHERE user_id = $1`, [userId]),
      this.pool.query(`SELECT key_id, key_commit, endorser_key_id, endorsement, created_at_ms FROM portal_chat_e2e_keys WHERE user_id = $1 ORDER BY created_at_ms, key_id`, [userId]),
      this.pool.query(`SELECT device_id, public_key, label, status, cert, cert_key_id, created_at_ms, kem_public_key, kem_cert, kem_cert_key_id FROM portal_chat_e2e_devices WHERE user_id = $1 ORDER BY created_at_ms, device_id`, [userId]),
      deviceId
        ? this.pool.query(`SELECT key_id, wrapped FROM portal_chat_e2e_wraps WHERE user_id = $1 AND recipient = $2 ORDER BY key_id`, [userId, deviceRecipient(deviceId)])
        : Promise.resolve({ rows: [] as Array<{ key_id: string; wrapped: string }> }),
      this.passkeyRows(userId),
    ]);
    return {
      chatE2E: u.rows[0]?.chat_e2e === true,
      currentKeyId: u.rows[0]?.chat_e2e_key_id ?? null,
      offProof: u.rows[0]?.chat_e2e_key_id ? (u.rows[0]?.chat_e2e_off_proof ?? null) : null,
      keys: keys.rows.map((k) => ({ keyId: k.key_id, commit: k.key_commit, endorsedBy: k.endorser_key_id ?? null, endorsement: k.endorsement ?? null, createdAtMs: Number(k.created_at_ms) })),
      devices: devices.rows.map((d) => ({ deviceId: d.device_id, publicKey: d.public_key, label: d.label, status: d.status, cert: d.cert ?? null, certKeyId: d.cert_key_id ?? null, createdAtMs: Number(d.created_at_ms),
        kemPublicKey: d.kem_public_key ?? null, kemCert: d.kem_cert ?? null, kemCertKeyId: d.kem_cert_key_id ?? null,
      })),
      wraps: wraps.rows.map((w) => ({ keyId: w.key_id, wrapped: JSON.parse(w.wrapped) })),
      passkeys: groupPasskeys(passkeys).map((p) => ({ credentialId: p.credentialId, keyIds: p.wraps.map((w) => w.keyId), createdAtMs: p.createdAtMs })),
    };
  }

  private async passkeyRows(userId: string): Promise<PasskeyRow[]> {
    const r = await this.pool.query(
      `SELECT key_id, recipient, wrapped, created_at_ms FROM portal_chat_e2e_wraps WHERE user_id = $1 AND recipient LIKE 'passkey:%' ORDER BY recipient, key_id`,
      [userId],
    );
    return r.rows as PasskeyRow[];
  }

  /** Recovery passkeys with their wraps (the owner's own account: what "Recover with passkey" opens). */
  async passkeys(userId: string): Promise<ChatE2EPasskey[]> {
    return groupPasskeys(await this.passkeyRows(userId));
  }

  /**
   * Set up (or update) passkey recovery: every wrap for this passkey, replacing its old ones. The
   * portal can't check them (they open only with the passkey); it checks they name this passkey,
   * share one salt, and wrap keys the account has. Wraps for passkeys survive key rotations (they
   * open the keys they were made for); a phone that holds the new key adds it with another PUT.
   */
  async putPasskey(userId: string, credentialId: string, p: PutPasskeyInput, nowMs = Date.now()): Promise<{ ok: true } | { ok: false; error: ChatE2EError }> {
    const salts = new Set(p.wraps.map((w) => w.wrapped.s));
    if (salts.size !== 1 || p.wraps.some((w) => w.wrapped.cid !== credentialId || w.wrapped.kid !== w.keyId) || new Set(p.wraps.map((w) => w.keyId)).size !== p.wraps.length) {
      return { ok: false, error: "bad_passkey_wrap" };
    }
    return this.tx(async (c) => {
      await c.query(`SELECT user_id FROM portal_users WHERE user_id = $1 FOR UPDATE`, [userId]);
      const keys = new Set((await c.query(`SELECT key_id FROM portal_chat_e2e_keys WHERE user_id = $1`, [userId])).rows.map((r) => r.key_id as string));
      if (p.wraps.some((w) => !keys.has(w.keyId))) return { ok: false as const, error: "unknown_key" as const };
      const recipient = passkeyRecipient(credentialId);
      const others = await c.query(
        `SELECT COUNT(DISTINCT recipient)::int AS n FROM portal_chat_e2e_wraps WHERE user_id = $1 AND recipient LIKE 'passkey:%' AND recipient <> $2`,
        [userId, recipient],
      );
      if (Number(others.rows[0]?.n ?? 0) >= CHAT_E2E_MAX_PASSKEYS) return { ok: false as const, error: "too_many_passkeys" as const };
      await c.query(`DELETE FROM portal_chat_e2e_wraps WHERE user_id = $1 AND recipient = $2`, [userId, recipient]);
      for (const w of p.wraps) await this.putWrap(c, userId, w.keyId, recipient, w.wrapped, nowMs);
      return { ok: true as const };
    });
  }

  /** Passkey recovery removed for one passkey (its wraps deleted). False when there was none. */
  async removePasskey(userId: string, credentialId: string): Promise<boolean> {
    const r = await this.pool.query(`DELETE FROM portal_chat_e2e_wraps WHERE user_id = $1 AND recipient = $2`, [userId, passkeyRecipient(credentialId)]);
    return (r.rowCount ?? 0) > 0;
  }

  /** On needs a key; off stores the device's proof (the portal can't check it; devices do). */
  async setEnabled(userId: string, on: boolean, offProof?: string): Promise<{ ok: true } | { ok: false; error: ChatE2EError }> {
    if (on) {
      const r = await this.pool.query(`UPDATE portal_users SET chat_e2e = TRUE, chat_e2e_off_proof = NULL WHERE user_id = $1 AND chat_e2e_key_id IS NOT NULL`, [userId]);
      return r.rowCount === 1 ? { ok: true } : { ok: false, error: "no_key" };
    }
    await this.pool.query(`UPDATE portal_users SET chat_e2e = FALSE, chat_e2e_off_proof = $2 WHERE user_id = $1`, [userId, offProof ?? null]);
    return { ok: true };
  }

  /** A new device waits for approval. The same id and key again is a no-op. */
  async registerDevice(userId: string, d: RegisterDeviceInput, nowMs = Date.now()): Promise<{ ok: true } | { ok: false; error: ChatE2EError }> {
    return this.tx(async (c) => {
      await c.query(`SELECT user_id FROM portal_users WHERE user_id = $1 FOR UPDATE`, [userId]);
      const ex = await c.query(`SELECT public_key, status FROM portal_chat_e2e_devices WHERE user_id = $1 AND device_id = $2`, [userId, d.deviceId]);
      if (ex.rows[0]) {
        return ex.rows[0].public_key === d.publicKey && ex.rows[0].status !== "revoked" ? { ok: true as const } : { ok: false as const, error: "device_conflict" as const };
      }
      const n = await c.query(`SELECT COUNT(*)::int AS n FROM portal_chat_e2e_devices WHERE user_id = $1`, [userId]);
      if (Number(n.rows[0]?.n ?? 0) >= CHAT_E2E_MAX_DEVICES) return { ok: false as const, error: "too_many_devices" as const };
      await c.query(
        `INSERT INTO portal_chat_e2e_devices (user_id, device_id, public_key, label, status, created_at_ms, updated_at_ms) VALUES ($1, $2, $3, $4, 'pending', $5, $5)`,
        [userId, d.deviceId, d.publicKey, d.label, nowMs],
      );
      return { ok: true as const };
    });
  }

  /**
   * A new current key: the first one, or a rotation (which must name the current key as endorser;
   * the portal can't check the endorsement itself, devices do). Wraps go to registered devices,
   * which become active. The recovery wraps replace the old ones.
   */
  async putKey(userId: string, k: PutKeyInput, nowMs = Date.now()): Promise<{ ok: true } | { ok: false; error: ChatE2EError }> {
    return this.tx(async (c) => {
      const u = await c.query(`SELECT chat_e2e_key_id FROM portal_users WHERE user_id = $1 FOR UPDATE`, [userId]);
      const current: string | null = u.rows[0]?.chat_e2e_key_id ?? null;
      if (current && (k.endorsedBy !== current || !k.endorsement)) return { ok: false as const, error: "endorsement_required" as const };
      const exists = await c.query(`SELECT 1 FROM portal_chat_e2e_keys WHERE user_id = $1 AND key_id = $2`, [userId, k.keyId]);
      if (exists.rowCount) return { ok: false as const, error: "key_exists" as const };
      const n = await c.query(`SELECT COUNT(*)::int AS n FROM portal_chat_e2e_keys WHERE user_id = $1`, [userId]);
      if (Number(n.rows[0]?.n ?? 0) >= CHAT_E2E_MAX_KEYS) return { ok: false as const, error: "too_many_keys" as const };
      const devs = await c.query(`SELECT device_id FROM portal_chat_e2e_devices WHERE user_id = $1 AND status <> 'revoked'`, [userId]);
      const known = new Set(devs.rows.map((r) => r.device_id as string));
      if (k.wraps.some((w) => !known.has(w.deviceId) || w.wrapped.kid !== k.keyId) || k.certs.some((x) => !known.has(x.deviceId))) {
        return { ok: false as const, error: "unknown_device" as const };
      }
      const keyIds = new Set([k.keyId, ...(await c.query(`SELECT key_id FROM portal_chat_e2e_keys WHERE user_id = $1`, [userId])).rows.map((r) => r.key_id as string)]);
      if (k.recovery.some((r) => !keyIds.has(r.keyId) || r.wrapped.kid !== r.keyId)) return { ok: false as const, error: "unknown_key" as const };
      await c.query(
        `INSERT INTO portal_chat_e2e_keys (user_id, key_id, key_commit, endorser_key_id, endorsement, created_at_ms) VALUES ($1, $2, $3, $4, $5, $6)`,
        [userId, k.keyId, k.commit, k.endorsedBy ?? null, k.endorsement ?? null, nowMs],
      );
      for (const w of k.wraps) await this.putWrap(c, userId, k.keyId, deviceRecipient(w.deviceId), w.wrapped, nowMs);
      for (const x of k.certs) {
        await c.query(
          `UPDATE portal_chat_e2e_devices SET status = 'active', cert = $3, cert_key_id = $4, updated_at_ms = $5 WHERE user_id = $1 AND device_id = $2`,
          [userId, x.deviceId, x.cert, k.keyId, nowMs],
        );
      }
      await c.query(`DELETE FROM portal_chat_e2e_wraps WHERE user_id = $1 AND recipient = $2`, [userId, RECOVERY]);
      for (const r of k.recovery) await this.putWrap(c, userId, r.keyId, RECOVERY, r.wrapped, nowMs);
      // A new key: an "off" proof for the old one no longer applies.
      await c.query(`UPDATE portal_users SET chat_e2e_key_id = $2, chat_e2e_off_proof = NULL WHERE user_id = $1`, [userId, k.keyId]);
      return { ok: true as const };
    });
  }

  private async putWrap(c: PoolClient, userId: string, keyId: string, recipient: string, wrapped: unknown, nowMs: number) {
    await c.query(
      `INSERT INTO portal_chat_e2e_wraps (user_id, key_id, recipient, wrapped, created_at_ms) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, key_id, recipient) DO UPDATE SET wrapped = EXCLUDED.wrapped, created_at_ms = EXCLUDED.created_at_ms`,
      [userId, keyId, recipient, JSON.stringify(wrapped), nowMs],
    );
  }

  /** Another device (or the recovery code on this one) approved a device: its wraps and certificate. */
  async approve(userId: string, deviceId: string, a: ApproveInput, nowMs = Date.now()): Promise<{ ok: true } | { ok: false; error: ChatE2EError }> {
    return this.tx(async (c) => {
      const d = await c.query(`SELECT status FROM portal_chat_e2e_devices WHERE user_id = $1 AND device_id = $2 FOR UPDATE`, [userId, deviceId]);
      if (!d.rows[0] || d.rows[0].status === "revoked") return { ok: false as const, error: "unknown_device" as const };
      const keys = new Set((await c.query(`SELECT key_id FROM portal_chat_e2e_keys WHERE user_id = $1`, [userId])).rows.map((r) => r.key_id as string));
      if (!keys.has(a.certKeyId) || a.wraps.some((w) => !keys.has(w.keyId) || w.wrapped.kid !== w.keyId)) return { ok: false as const, error: "unknown_key" as const };
      for (const w of a.wraps) await this.putWrap(c, userId, w.keyId, deviceRecipient(deviceId), w.wrapped, nowMs);
      await c.query(
        `UPDATE portal_chat_e2e_devices SET status = 'active', cert = $3, cert_key_id = $4, updated_at_ms = $5 WHERE user_id = $1 AND device_id = $2`,
        [userId, deviceId, a.cert, a.certKeyId, nowMs],
      );
      return { ok: true as const };
    });
  }

  async recovery(userId: string): Promise<Array<{ keyId: string; wrapped: unknown }>> {
    const r = await this.pool.query(`SELECT key_id, wrapped FROM portal_chat_e2e_wraps WHERE user_id = $1 AND recipient = $2 ORDER BY key_id`, [userId, RECOVERY]);
    return r.rows.map((w) => ({ keyId: w.key_id, wrapped: JSON.parse(w.wrapped) }));
  }

  /**
   * A device's ML-KEM-768 public key (post-quantum wraps), with a key holder's certificate. Sent by
   * the device itself once it holds a key. Replaces an earlier one (a reinstall of the KEM key).
   */
  async putKem(userId: string, deviceId: string, k: PutKemInput, nowMs = Date.now()): Promise<{ ok: true } | { ok: false; error: ChatE2EError }> {
    return this.tx(async (c) => {
      const d = await c.query(`SELECT status FROM portal_chat_e2e_devices WHERE user_id = $1 AND device_id = $2 FOR UPDATE`, [userId, deviceId]);
      if (!d.rows[0] || d.rows[0].status === "revoked") return { ok: false as const, error: "unknown_device" as const };
      const key = await c.query(`SELECT 1 FROM portal_chat_e2e_keys WHERE user_id = $1 AND key_id = $2`, [userId, k.kemCertKeyId]);
      if (!key.rowCount) return { ok: false as const, error: "unknown_key" as const };
      await c.query(
        `UPDATE portal_chat_e2e_devices SET kem_public_key = $3, kem_cert = $4, kem_cert_key_id = $5, updated_at_ms = $6 WHERE user_id = $1 AND device_id = $2`,
        [userId, deviceId, k.kemPublicKey, k.kemCert, k.kemCertKeyId, nowMs],
      );
      return { ok: true as const };
    });
  }

  /** A lost device: revoked (it can't register again under that id) and its wraps deleted. */
  async revokeDevice(userId: string, deviceId: string, nowMs = Date.now()): Promise<boolean> {
    return this.tx(async (c) => {
      const r = await c.query(`UPDATE portal_chat_e2e_devices SET status = 'revoked', cert = NULL, updated_at_ms = $3 WHERE user_id = $1 AND device_id = $2`, [userId, deviceId, nowMs]);
      await c.query(`DELETE FROM portal_chat_e2e_wraps WHERE user_id = $1 AND recipient = $2`, [userId, deviceRecipient(deviceId)]);
      return r.rowCount === 1;
    });
  }
}
