// Cloud turns for end-to-end encrypted Code sessions (docs/chat-e2e.md "Cloud turns").
//
// A device that holds the account's chat key sends, with its sealed message, the session's recent
// history in the clear and a fresh one-time turn key (32 random bytes, id `t_…`) plus that key
// wrapped under the chat key (`w`). This machine keeps all three in memory only, runs the turn, and
// stores what the turn says sealed under the turn key, each envelope carrying `w`, so any device
// with the chat key can open it (desktop chat-e2e-crypto.ts unwrapTurnKey, iOS ChatE2ECrypto).
// The turn key and the history are dropped when the turn ends; nothing of them reaches the database.
//
// The derivations are the desktop's (chat-e2e-crypto.ts chatKeyFromRaw, encryptMessage): the turn
// key is used exactly like a chat key, so its envelopes are ordinary message envelopes.
import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";

const LABEL = "edgecoder-chat-e2e/v1";
const NO_SALT = Buffer.alloc(32);

/** A turn key's id: `t_` and 16 base64url characters (12 random bytes), never ':' (it's in AADs). */
export const TURN_KID = /^t_[A-Za-z0-9_-]{16}$/;

/** The wrapped turn key as the device made it (a field envelope under the chat key). */
export interface TurnKeyWrap {
  v: 1;
  kid: string;
  n: string;
  c: string;
}

/** A turn key ready to seal with (its message key; the raw bytes aren't kept). */
export interface TurnKey {
  kid: string;
  enc: Buffer;
  wrap: TurnKeyWrap;
}

const b64u = (b: Buffer) => b.toString("base64url");

export function messageAad(conversationId: string, messageId: string, updatedAtMs: number, role: string, kid: string): string {
  return `${LABEL}:message:${conversationId}:${messageId}:${updatedAtMs}:${role}:${kid}`;
}

/** The AAD the device's wrap of a turn key is made with (checked on devices, not here: the portal can't open it). */
export function turnKeyAad(conversationId: string, turnKid: string, kid: string): string {
  return `${LABEL}:turnkey:${conversationId}:${turnKid}:${kid}`;
}

/** The turn key from what the device sent, or null if any part is malformed. */
export function turnKeyFrom(kid: unknown, raw: unknown, wrap: unknown): TurnKey | null {
  if (typeof kid !== "string" || !TURN_KID.test(kid) || typeof raw !== "string") return null;
  const bytes = /^[A-Za-z0-9_-]{43}$/.test(raw) ? Buffer.from(raw, "base64url") : null;
  if (!bytes || bytes.length !== 32) return null;
  const w = wrap as Partial<TurnKeyWrap> | null;
  if (!w || typeof w !== "object" || w.v !== 1 || typeof w.kid !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(w.kid) || w.kid.startsWith("t_")) return null;
  if (typeof w.n !== "string" || !/^[A-Za-z0-9_-]{16}$/.test(w.n) || typeof w.c !== "string" || !/^[A-Za-z0-9_-]{64,}$/.test(w.c) || w.c.length > 128) return null;
  if (Object.keys(w).some((k) => !["v", "kid", "n", "c"].includes(k))) return null;
  const enc = Buffer.from(hkdfSync("sha256", bytes, NO_SALT, `${LABEL}:message-key:${kid}`, 32));
  bytes.fill(0);
  return { kid, enc, wrap: { v: 1, kid: w.kid, n: w.n, c: w.c } };
}

/** A message sealed under the turn key: an ordinary message envelope plus the wrapped key (`w`). */
export function sealTurnMessage(
  key: TurnKey,
  conversationId: string,
  m: { messageId: string; role: string; updatedAtMs: number; content: string; extra?: Record<string, unknown> | null },
): { v: 1; kid: string; t: number; n: string; c: string; w: TurnKeyWrap } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key.enc, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(messageAad(conversationId, m.messageId, m.updatedAtMs, m.role, key.kid)));
  const body = Buffer.from(JSON.stringify({ content: m.content, extra: m.extra ?? null }));
  const ct = Buffer.concat([cipher.update(body), cipher.final(), cipher.getAuthTag()]);
  return { v: 1, kid: key.kid, t: m.updatedAtMs, n: b64u(iv), c: b64u(ct), w: key.wrap };
}

/** The history the device sent (oldest first), checked: user and assistant turns only, bounded. */
export function turnHistory(raw: unknown, max: number): Array<{ role: "user" | "assistant"; content: string }> | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > max) return null;
  const out: Array<{ role: "user" | "assistant"; content: string }> = [];
  let total = 0;
  for (const h of raw) {
    const x = h as { role?: unknown; content?: unknown } | null;
    if (!x || (x.role !== "user" && x.role !== "assistant") || typeof x.content !== "string") return null;
    total += x.content.length;
    if (x.content.length > 32_000 || total > 400_000) return null;
    out.push({ role: x.role, content: x.content });
  }
  return out[out.length - 1].role === "user" ? out : null;
}
