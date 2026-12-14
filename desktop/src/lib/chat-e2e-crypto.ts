// End-to-end encryption for synced chats (docs/chat-e2e.md), the primitives. Everything here is
// WebCrypto (crypto.subtle) composed in standard ways; no new crypto dependency and nothing
// home-made:
//   - AES-256-GCM, a fresh random 96-bit nonce per encryption, with additional data (AAD) that
//     binds each ciphertext to where it belongs (conversation, message, time, role, key id).
//   - HKDF-SHA256 to derive separate subkeys from the account's 32-byte chat key (one per purpose).
//   - ECDH P-256 + HKDF-SHA256 + AES-256-GCM to wrap the chat key for one device (ECIES, the shape
//     HPKE standardises; CryptoKit on iOS has the same three pieces).
//   - HMAC-SHA256 for endorsements and device certificates, SHA-256 for the safety code.
// The doc explains why each choice; the AAD strings and HKDF labels below are the wire format and
// must not change without bumping E2E_VERSION.

export const E2E_VERSION = 1;
const LABEL = "edgecoder-chat-e2e/v1";

type Bytes = Uint8Array<ArrayBuffer>;

/** An encrypted value as the portal stores it (opaque to the portal). */
export interface Envelope {
  v: 1;
  /** The chat key's id. */
  kid: string;
  /** For messages: the updatedAtMs bound into the AAD (the portal may clamp its own copy). */
  t?: number;
  /** base64url 12-byte nonce. */
  n: string;
  /** base64url ciphertext with the 16-byte GCM tag at the end. */
  c: string;
  /** Cloud turns: sealed under a one-time turn key (`kid` t_…), which `w` holds wrapped under a chat key. */
  w?: TurnKeyWrap;
  /** Web turns: sealed under a key the web app made (`kid` w_…), wrapped by the portal for each device (by device id). */
  pw?: Record<string, WebTurnDeviceWrap>;
}

/** A web turn's key wrapped for one device (docs/chat-e2e.md "Web turns"): ECIES to the device's P-256 key. */
export interface WebTurnDeviceWrap {
  epk: string;
  n: string;
  c: string;
}

/** A turn key wrapped under a chat key (docs/chat-e2e.md "Cloud turns"): 32 bytes under AES-GCM. */
export interface TurnKeyWrap {
  v: 1;
  kid: string;
  n: string;
  c: string;
}

/**
 * A post-quantum wrap (`v: 2`, docs/chat-e2e.md "Post-quantum device wraps"): P-256 ECDH plus
 * ML-KEM-768, both shared secrets through HKDF. Made and opened on devices with ML-KEM (iPhone on
 * iOS 26+). This app has no ML-KEM (WKWebView has no WebCrypto ML-KEM, and no new dependency is
 * allowed), so it never makes one and never gets one: it publishes no ML-KEM key.
 */
export interface DeviceWrapV2 {
  v: 2;
  kid: string;
  epk: string;
  /** base64url ML-KEM-768 ciphertext (1088 bytes). */
  kct: string;
  n: string;
  c: string;
}

/** The chat key wrapped for one device (ECIES). */
export interface DeviceWrap {
  v: 1;
  kid: string;
  /** base64url ephemeral P-256 public key (65-byte uncompressed point). */
  epk: string;
  n: string;
  c: string;
}

/** An account chat key, unlocked in memory. `raw` never leaves memory except wrapped. */
export interface ChatKey {
  kid: string;
  /** base64url HKDF output that names this exact key (checked against what was pinned). */
  commit: string;
  enc: CryptoKey;
  raw: Bytes;
}

export class E2EError extends Error {
  constructor(readonly reason: "decrypt_failed" | "bad_envelope" | "unknown_key" | "commit_mismatch" | "bad_recovery_code" | "bad_passkey" | "bad_signature") {
    super(`chat_e2e:${reason}`);
  }
}

const subtle = () => globalThis.crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();

// ── encoding ──

export function b64u(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64u(s: string): Bytes {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) throw new E2EError("bad_envelope");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export function randomBytes(n: number): Bytes {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/** Crockford base32 (no I, L, O, U): what people type and read aloud. */
const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function base32(bytes: Uint8Array): string {
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function fromBase32(s: string): Bytes | null {
  const clean = s.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const v = B32.indexOf(ch);
    if (v < 0) return null;
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}
const group = (s: string) => s.match(/.{1,4}/g)!.join("-");

// ── AAD and HKDF labels (the wire format) ──

/** AAD for a message: conversation id + message id + updatedAtMs, plus role and key id. Ids never contain ':'. */
export function messageAad(conversationId: string, messageId: string, updatedAtMs: number, role: string, kid: string): string {
  return `${LABEL}:message:${conversationId}:${messageId}:${updatedAtMs}:${role}:${kid}`;
}
export function fieldAad(conversationId: string, field: "title" | "meta", kid: string): string {
  return `${LABEL}:${field}:${conversationId}:${kid}`;
}
/** AAD for a turn key wrapped under chat key `kid`: bound to its conversation and its own id. */
export function turnKeyAad(conversationId: string, turnKid: string, kid: string): string {
  return `${LABEL}:turnkey:${conversationId}:${turnKid}:${kid}`;
}

// ── HKDF ──

async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: string, bytes = 32): Promise<Bytes> {
  const base = await subtle().importKey("raw", concat(ikm), "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await subtle().deriveBits({ name: "HKDF", hash: "SHA-256", salt: concat(salt), info: enc.encode(info) }, base, bytes * 8));
}
const NO_SALT = new Uint8Array(32);

async function aesKey(raw: Uint8Array): Promise<CryptoKey> {
  return subtle().importKey("raw", concat(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
async function hmacKey(raw: Uint8Array): Promise<CryptoKey> {
  return subtle().importKey("raw", concat(raw), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function seal(key: CryptoKey, plaintext: Uint8Array, aad: string): Promise<{ n: string; c: string }> {
  const iv = randomBytes(12);
  const ct = await subtle().encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad), tagLength: 128 }, key, concat(plaintext));
  return { n: b64u(iv), c: b64u(new Uint8Array(ct)) };
}
async function open(key: CryptoKey, n: string, c: string, aad: string): Promise<Bytes> {
  const iv = fromB64u(n);
  if (iv.length !== 12) throw new E2EError("bad_envelope");
  try {
    return new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad), tagLength: 128 }, key, fromB64u(c)));
  } catch {
    throw new E2EError("decrypt_failed");
  }
}

// ── the account chat key ──

/** Load a 32-byte chat key: its message key and commitment are derived with HKDF (separate labels). */
export async function chatKeyFromRaw(kid: string, raw: Uint8Array): Promise<ChatKey> {
  if (raw.length !== 32) throw new E2EError("bad_envelope");
  const r = concat(raw);
  const encRaw = await hkdf(r, NO_SALT, `${LABEL}:message-key:${kid}`);
  const commit = b64u(await hkdf(r, NO_SALT, `${LABEL}:key-commit:${kid}`));
  return { kid, commit, enc: await aesKey(encRaw), raw: r };
}

/** A new random chat key (32 bytes from the OS CSPRNG) with a random id. */
export async function generateChatKey(): Promise<ChatKey> {
  return chatKeyFromRaw(`k_${b64u(randomBytes(12))}`, randomBytes(32));
}

// ── messages and fields ──

export interface PlainMessage {
  messageId: string;
  role: string;
  updatedAtMs: number;
  content: string;
  extra?: Record<string, unknown> | null;
}

/** Encrypt a message's content and extra together (one envelope; sizes of each aren't told apart). */
export async function encryptMessage(key: ChatKey, conversationId: string, m: PlainMessage): Promise<Envelope> {
  const body = enc.encode(JSON.stringify({ content: m.content, extra: m.extra ?? null }));
  const { n, c } = await seal(key.enc, body, messageAad(conversationId, m.messageId, m.updatedAtMs, m.role, key.kid));
  return { v: 1, kid: key.kid, t: m.updatedAtMs, n, c };
}

/** Decrypt a message; any change to the ids, time, role, key id or ciphertext fails. */
export async function decryptMessage(
  keys: (kid: string) => ChatKey | undefined,
  conversationId: string,
  m: { messageId: string; role: string },
  env: Envelope,
): Promise<{ content: string; extra: Record<string, unknown> | null; updatedAtMs: number }> {
  checkEnvelope(env);
  if (typeof env.t !== "number") throw new E2EError("bad_envelope");
  const key = keys(env.kid);
  if (!key) throw new E2EError("unknown_key");
  const plain = await open(key.enc, env.n, env.c, messageAad(conversationId, m.messageId, env.t, m.role, env.kid));
  let v: unknown;
  try { v = JSON.parse(dec.decode(plain)); } catch { throw new E2EError("bad_envelope"); }
  const o = v as { content?: unknown; extra?: unknown };
  if (!o || typeof o.content !== "string") throw new E2EError("bad_envelope");
  const extra = o.extra && typeof o.extra === "object" && !Array.isArray(o.extra) ? (o.extra as Record<string, unknown>) : null;
  return { content: o.content, extra, updatedAtMs: env.t };
}

export async function encryptField(key: ChatKey, conversationId: string, field: "title" | "meta", value: unknown): Promise<Envelope> {
  const { n, c } = await seal(key.enc, enc.encode(JSON.stringify(value)), fieldAad(conversationId, field, key.kid));
  return { v: 1, kid: key.kid, n, c };
}

export async function decryptField(keys: (kid: string) => ChatKey | undefined, conversationId: string, field: "title" | "meta", env: Envelope): Promise<unknown> {
  checkEnvelope(env);
  const key = keys(env.kid);
  if (!key) throw new E2EError("unknown_key");
  const plain = await open(key.enc, env.n, env.c, fieldAad(conversationId, field, env.kid));
  try { return JSON.parse(dec.decode(plain)); } catch { throw new E2EError("bad_envelope"); }
}

// ── cloud turns (docs/chat-e2e.md "Cloud turns") ──

/** A turn key's id: never a chat key's (those start `k_`). */
export const TURN_KID = /^t_[A-Za-z0-9_-]{16}$/;

/**
 * A one-time key for one cloud turn of an end-to-end encrypted session: its raw bytes go to the
 * portal for that turn only (it seals the turn's replies with it, then drops it); `wrap` is kept
 * with every reply so any device with the chat key can open them.
 */
export async function newTurnKey(chat: ChatKey, conversationId: string): Promise<{ turnKid: string; turnKey: string; wrap: TurnKeyWrap }> {
  const raw = randomBytes(32);
  const turnKid = `t_${b64u(randomBytes(12))}`;
  const { n, c } = await seal(chat.enc, raw, turnKeyAad(conversationId, turnKid, chat.kid));
  return { turnKid, turnKey: b64u(raw), wrap: { v: 1, kid: chat.kid, n, c } };
}

/** The turn key a cloud reply was sealed with, opened with the chat key that wrapped it. */
export async function unwrapTurnKey(keys: (kid: string) => ChatKey | undefined, conversationId: string, turnKid: string, w: TurnKeyWrap): Promise<ChatKey> {
  if (!TURN_KID.test(turnKid) || !w || w.v !== 1 || typeof w.kid !== "string" || w.kid.startsWith("t_") || typeof w.n !== "string" || typeof w.c !== "string") throw new E2EError("bad_envelope");
  const chat = keys(w.kid);
  if (!chat) throw new E2EError("unknown_key");
  return chatKeyFromRaw(turnKid, await open(chat.enc, w.n, w.c, turnKeyAad(conversationId, turnKid, w.kid)));
}

// ── web turns (docs/chat-e2e.md "Web turns") ──

/** A web turn's key id: `w_` and 16 base64url characters (never a chat key's or a device turn's). */
export const WEB_TURN_KID = /^w_[A-Za-z0-9_-]{16}$/;

/** HKDF info and AAD of a web turn key wrapped for one device (the portal's e2e-turn.ts webTurnWrapInfo). */
export const webTurnWrapInfo = (conversationId: string, deviceId: string, turnKid: string) => `${LABEL}:web-turn-wrap:${conversationId}:${deviceId}:${turnKid}`;

/**
 * A web turn's key, opened with this device's key from the wrap the portal made for it. Anyone who
 * knows the device's public key can make such a wrap (the portal does), so what it opens is only as
 * trusted as the portal: it was sent from the web, which the portal serves.
 */
export async function unwrapWebTurnKey(conversationId: string, turnKid: string, w: WebTurnDeviceWrap, deviceId: string, device: DeviceKeyPair): Promise<ChatKey> {
  if (!WEB_TURN_KID.test(turnKid) || !w || typeof w.epk !== "string" || typeof w.n !== "string" || typeof w.c !== "string") throw new E2EError("bad_envelope");
  const epk = await importDevicePublic(w.epk);
  const shared = new Uint8Array(await subtle().deriveBits({ name: "ECDH", public: epk }, device.privateKey, 256));
  const info = webTurnWrapInfo(conversationId, deviceId, turnKid);
  const k = await aesKey(await hkdf(shared, concat(fromB64u(w.epk), fromB64u(device.publicKey)), info));
  const raw = await open(k, w.n, w.c, info);
  if (raw.length !== 32) throw new E2EError("bad_envelope");
  return chatKeyFromRaw(turnKid, raw);
}

/** This device, for opening web turns (their keys are wrapped to device keys, not under a chat key). */
export interface ThisDevice {
  deviceId: string;
  device: DeviceKeyPair;
}

/**
 * Keys for opening messages: chat keys, plus a cloud reply's turn key when its envelope carries the
 * wrap (opened once per turn key, under the chat key that wrapped it), or a web turn's key from this
 * device's wrap in `pw`.
 */
export async function keysFor(keys: (kid: string) => ChatKey | undefined, conversationId: string, env: Envelope, cache?: Map<string, ChatKey>, role?: string, self?: ThisDevice | null): Promise<(kid: string) => ChatKey | undefined> {
  if (env.kid.startsWith("w_")) {
    // A web turn: its user message and the cloud's replies, under the key the web made. Opened only
    // where the caller passes this device (a Code session's account copy), never in other chats.
    const w = self ? env.pw?.[self.deviceId] : undefined;
    if (!self || !w) throw new E2EError("unknown_key");
    const id = `${conversationId}:${env.kid}`;
    const turn = cache?.get(id) ?? (await unwrapWebTurnKey(conversationId, env.kid, w, self.deviceId, self.device));
    if (cache) {
      cache.set(id, turn);
      if (cache.size > 500) cache.delete(cache.keys().next().value!);
    }
    return (kid) => (kid === env.kid ? turn : keys(kid));
  }
  if (!env.kid.startsWith("t_")) return keys;
  // Only the cloud's replies and notices are sealed under a turn key: a "user" one would be the portal's own.
  if (role === "user") throw new E2EError("bad_envelope");
  if (!env.w) throw new E2EError("unknown_key");
  const id = `${conversationId}:${env.kid}`;
  const turn = cache?.get(id) ?? (await unwrapTurnKey(keys, conversationId, env.kid, env.w));
  if (cache) {
    cache.set(id, turn);
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
  }
  return (kid) => (kid === env.kid ? turn : keys(kid));
}

export function checkEnvelope(env: unknown): asserts env is Envelope {
  const e = env as Envelope | null;
  if (!e || e.v !== 1 || typeof e.kid !== "string" || typeof e.n !== "string" || typeof e.c !== "string") throw new E2EError("bad_envelope");
}

// ── devices ──

export interface DeviceKeyPair {
  /** ECDH P-256 private key, created non-extractable: script can use it but never read it. */
  privateKey: CryptoKey;
  /** base64url uncompressed point (65 bytes): what the portal lists. */
  publicKey: string;
}

const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;

export async function generateDeviceKeyPair(): Promise<DeviceKeyPair> {
  const kp = (await subtle().generateKey(ECDH, false, ["deriveBits"])) as CryptoKeyPair;
  return { privateKey: kp.privateKey, publicKey: b64u(new Uint8Array(await subtle().exportKey("raw", kp.publicKey))) };
}

async function importDevicePublic(publicKey: string): Promise<CryptoKey> {
  const raw = fromB64u(publicKey);
  if (raw.length !== 65 || raw[0] !== 4) throw new E2EError("bad_envelope");
  return subtle().importKey("raw", raw, ECDH, false, []);
}

const wrapInfo = (deviceId: string, kid: string) => `${LABEL}:device-wrap:${deviceId}:${kid}`;

/** Wrap a chat key for one device: ephemeral ECDH with its public key, HKDF, AES-256-GCM. */
export async function wrapForDevice(key: ChatKey, deviceId: string, devicePublicKey: string): Promise<DeviceWrap> {
  const recipient = await importDevicePublic(devicePublicKey);
  const eph = (await subtle().generateKey(ECDH, true, ["deriveBits"])) as CryptoKeyPair;
  const epk = new Uint8Array(await subtle().exportKey("raw", eph.publicKey));
  const shared = new Uint8Array(await subtle().deriveBits({ name: "ECDH", public: recipient }, eph.privateKey, 256));
  const info = wrapInfo(deviceId, key.kid);
  const k = await aesKey(await hkdf(shared, concat(epk, fromB64u(devicePublicKey)), info));
  const { n, c } = await seal(k, key.raw, info);
  return { v: 1, kid: key.kid, epk: b64u(epk), n, c };
}

/** Unwrap with this device's private key. The caller checks the commitment (a wrap proves nothing about who made it). */
export async function unwrapForDevice(w: DeviceWrap, deviceId: string, device: DeviceKeyPair): Promise<ChatKey> {
  if (!w || w.v !== 1 || typeof w.epk !== "string") throw new E2EError("bad_envelope");
  const epk = await importDevicePublic(w.epk);
  const shared = new Uint8Array(await subtle().deriveBits({ name: "ECDH", public: epk }, device.privateKey, 256));
  const info = wrapInfo(deviceId, w.kid);
  const k = await aesKey(await hkdf(shared, concat(fromB64u(w.epk), fromB64u(device.publicKey)), info));
  return chatKeyFromRaw(w.kid, await open(k, w.n, w.c, info));
}

// ── recovery code ──

/** A printed recovery code: 160 random bits, Crockford base32 in groups of four. */
export function generateRecoveryCode(): string {
  return group(base32(randomBytes(20)));
}

async function recoveryKey(code: string, userId: string, kid: string): Promise<CryptoKey> {
  const bytes = fromBase32(code);
  if (!bytes || bytes.length !== 20) throw new E2EError("bad_recovery_code");
  // The code is 160 random bits, not a password, so HKDF (no stretching) is enough.
  return aesKey(await hkdf(bytes, enc.encode(`${LABEL}:recovery-salt:${userId}`), `${LABEL}:recovery-wrap:${kid}`));
}

export async function wrapForRecovery(key: ChatKey, code: string, userId: string): Promise<Envelope> {
  const { n, c } = await seal(await recoveryKey(code, userId, key.kid), key.raw, `${LABEL}:recovery-wrap:${userId}:${key.kid}`);
  return { v: 1, kid: key.kid, n, c };
}

export async function unwrapWithRecovery(env: Envelope, code: string, userId: string): Promise<ChatKey> {
  checkEnvelope(env);
  try {
    return await chatKeyFromRaw(env.kid, await open(await recoveryKey(code, userId, env.kid), env.n, env.c, `${LABEL}:recovery-wrap:${userId}:${env.kid}`));
  } catch (err) {
    if (err instanceof E2EError && err.reason === "decrypt_failed") throw new E2EError("bad_recovery_code");
    throw err;
  }
}

// ── passkey (WebAuthn PRF) recovery ──
//
// A passkey's PRF output (the WebAuthn `prf` extension, CTAP hmac-secret: 32 bytes that only that
// passkey can produce for a given salt) is a key-encryption key for the chat key. Made and used on
// iOS 18+ only (docs/chat-e2e.md, "Recovery"); the desktop and the web never ask a passkey for it.
// This is the wire format and the source of the shared test vectors
// (tests/security/fixtures/chat-e2e-vectors.json, checked by the iOS tests too):
//   KEK = HKDF-SHA256(ikm = PRF output, salt = "<LABEL>:passkey-salt:<userId>", info = "<LABEL>:passkey-wrap:<kid>")
//   AAD = "<LABEL>:passkey-wrap:<userId>:<credentialId>:<kid>"
// AES-256-GCM like the recovery wrap: it authenticates, so the portal can't forge a key that opens.

/** The chat key wrapped under one passkey's PRF output. `cid` and `s` say which passkey and salt to ask. */
export interface PasskeyWrap {
  v: 1;
  kid: string;
  /** base64url WebAuthn credential id. */
  cid: string;
  /** base64url 32-byte PRF salt (the `first` input given to the passkey). */
  s: string;
  n: string;
  c: string;
}

/** Bytes of a PRF salt and of a PRF output. */
export const PASSKEY_PRF_BYTES = 32;

export const passkeyWrapAad = (userId: string, credentialId: string, kid: string) => `${LABEL}:passkey-wrap:${userId}:${credentialId}:${kid}`;

async function passkeyKek(prf: Uint8Array, userId: string, kid: string): Promise<CryptoKey> {
  if (prf.length !== PASSKEY_PRF_BYTES) throw new E2EError("bad_envelope");
  return aesKey(await hkdf(prf, enc.encode(`${LABEL}:passkey-salt:${userId}`), `${LABEL}:passkey-wrap:${kid}`));
}

/** Wrap a chat key under the PRF output that the passkey `credentialId` gave for `salt`. */
export async function wrapForPasskey(key: ChatKey, prf: Uint8Array, salt: Uint8Array, credentialId: string, userId: string): Promise<PasskeyWrap> {
  if (salt.length !== PASSKEY_PRF_BYTES || !/^[A-Za-z0-9_-]+$/.test(credentialId)) throw new E2EError("bad_envelope");
  const { n, c } = await seal(await passkeyKek(prf, userId, key.kid), key.raw, passkeyWrapAad(userId, credentialId, key.kid));
  return { v: 1, kid: key.kid, cid: credentialId, s: b64u(salt), n, c };
}

/** Open a passkey wrap with the PRF output the passkey gave for `w.s`. Another passkey or salt: bad_passkey. */
export async function unwrapWithPasskey(w: PasskeyWrap, prf: Uint8Array, userId: string): Promise<ChatKey> {
  checkEnvelope(w);
  if (typeof w.cid !== "string" || typeof w.s !== "string") throw new E2EError("bad_envelope");
  try {
    return await chatKeyFromRaw(w.kid, await open(await passkeyKek(prf, userId, w.kid), w.n, w.c, passkeyWrapAad(userId, w.cid, w.kid)));
  } catch (err) {
    if (err instanceof E2EError && err.reason === "decrypt_failed") throw new E2EError("bad_passkey");
    throw err;
  }
}

// ── trust: endorsements, device certificates, safety codes ──

async function macKey(key: ChatKey, purpose: "endorse" | "device-cert" | "setting"): Promise<CryptoKey> {
  return hmacKey(await hkdf(key.raw, NO_SALT, `${LABEL}:${purpose}:${key.kid}`));
}

/** A newer key, vouched for by an older one (a rotation): HMAC over the new key's id and commitment. */
export async function endorseKey(by: ChatKey, next: { kid: string; commit: string }): Promise<string> {
  return b64u(new Uint8Array(await subtle().sign("HMAC", await macKey(by, "endorse"), enc.encode(`${next.kid}:${next.commit}`))));
}
export async function verifyEndorsement(by: ChatKey, next: { kid: string; commit: string }, mac: string): Promise<boolean> {
  try {
    return await subtle().verify("HMAC", await macKey(by, "endorse"), fromB64u(mac), enc.encode(`${next.kid}:${next.commit}`));
  } catch {
    return false;
  }
}

/**
 * "Turn E2E off", said by a holder of the current key. The portal can flip the setting by itself;
 * devices go back to plaintext only with this proof (a downgrade the portal alone can't cause).
 */
export async function offProof(key: ChatKey): Promise<string> {
  return b64u(new Uint8Array(await subtle().sign("HMAC", await macKey(key, "setting"), enc.encode(`off:${key.kid}`))));
}
export async function verifyOffProof(key: ChatKey, mac: string): Promise<boolean> {
  try {
    return await subtle().verify("HMAC", await macKey(key, "setting"), fromB64u(mac), enc.encode(`off:${key.kid}`));
  } catch {
    return false;
  }
}

/** A device approved by a holder of `key` (so a rotation wraps only to devices someone approved). */
export async function certifyDevice(key: ChatKey, deviceId: string, publicKey: string): Promise<string> {
  return b64u(new Uint8Array(await subtle().sign("HMAC", await macKey(key, "device-cert"), enc.encode(`${deviceId}:${publicKey}`))));
}
export async function verifyDeviceCert(key: ChatKey, deviceId: string, publicKey: string, cert: string): Promise<boolean> {
  try {
    return await subtle().verify("HMAC", await macKey(key, "device-cert"), fromB64u(cert), enc.encode(`${deviceId}:${publicKey}`));
  } catch {
    return false;
  }
}

/**
 * A device's ML-KEM-768 public key, vouched for by a holder of `key` (the device itself, once it
 * holds a key). Devices wrap v2 only to a KEM key whose certificate verifies, so the portal can't
 * swap in its own KEM key. Same HMAC subkey as the device certificate, a distinct message.
 */
const kemCertMessage = (deviceId: string, publicKey: string, kemPublicKey: string) => `kem:${deviceId}:${publicKey}:${kemPublicKey}`;
export async function certifyDeviceKem(key: ChatKey, deviceId: string, publicKey: string, kemPublicKey: string): Promise<string> {
  return b64u(new Uint8Array(await subtle().sign("HMAC", await macKey(key, "device-cert"), enc.encode(kemCertMessage(deviceId, publicKey, kemPublicKey)))));
}
export async function verifyDeviceKemCert(key: ChatKey, deviceId: string, publicKey: string, kemPublicKey: string, cert: string): Promise<boolean> {
  try {
    return await subtle().verify("HMAC", await macKey(key, "device-cert"), fromB64u(cert), enc.encode(kemCertMessage(deviceId, publicKey, kemPublicKey)));
  } catch {
    return false;
  }
}

/**
 * The code both devices show while one approves the other: a hash of the new device's public key
 * and the chat key's id and commitment, 80 bits as 16 base32 characters. Matching codes mean the
 * portal didn't swap the new device's key (old device's view) or the chat key (new device's view).
 */
export async function safetyCode(devicePublicKey: string, kid: string, commit: string): Promise<string> {
  const h = new Uint8Array(await subtle().digest("SHA-256", enc.encode(`${LABEL}:safety:${devicePublicKey}:${kid}:${commit}`)));
  return group(base32(h.subarray(0, 10)));
}
