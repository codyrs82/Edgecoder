// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import * as nodeCrypto from "node:crypto";
import {
  generateKeyPairSync,
  createCipheriv,
  createHash,
  createDecipheriv,
  createPublicKey,
  createPrivateKey,
  diffieHellman,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";

export interface X25519KeyPair {
  publicKey: Buffer;
  privateKey: Buffer;
}

export interface EnvelopeMetadata {
  /** The subtask's parent task (the requester polls results by task id). */
  taskId?: string;
  /** Subtask kind ("micro_loop", "single_step", "inference"). */
  kind?: string;
  /** Model the requester asked for (inference runs exactly this model). */
  requestedModel?: string;
  resourceClass?: string;
  priority?: number;
  language?: string;
  timeoutMs?: number;
  /** The owner's own call ("My machines"): runs only on an agent of this account. Older agents ignore it. */
  onlyAccountId?: string;
}

/**
 * Crypto agility (docs/security/post-quantum.md): which construction sealed an envelope or result.
 * An absent `alg` means the original, so envelopes from older coordinators and results from older
 * agents still open, and an identifier this build doesn't know is refused instead of being opened
 * with the wrong algorithm.
 *   - x25519-hkdf-sha256-aes-256-gcm: X25519 ECDH -> HKDF-SHA256 -> AES-256-GCM.
 *   - x25519mlkem768-hkdf-sha256-aes-256-gcm (Phase 2, hybrid post-quantum): X25519 ECDH and an
 *     ML-KEM-768 encapsulation to the agent's ML-KEM key; both shared secrets go into HKDF-SHA256,
 *     with a hash of every public value (ephemeral key, agent keys, KEM ciphertext, subtask id) as
 *     the salt. Secure while either X25519 or ML-KEM holds. Needs node:crypto ML-KEM (Node 24.7+;
 *     agents move to Node 26), so a runtime without it neither advertises nor accepts it.
 */
export const ENVELOPE_ALG_X25519_AES256GCM = "x25519-hkdf-sha256-aes-256-gcm" as const;
export const ENVELOPE_ALG_X25519_MLKEM768_AES256GCM = "x25519mlkem768-hkdf-sha256-aes-256-gcm" as const;
export type EnvelopeAlg = typeof ENVELOPE_ALG_X25519_AES256GCM | typeof ENVELOPE_ALG_X25519_MLKEM768_AES256GCM;

type MlKemCrypto = {
  encapsulate(key: KeyObject): { sharedKey: Buffer; ciphertext: Buffer };
  decapsulate(key: KeyObject, ciphertext: Buffer): Buffer;
};
const kem = nodeCrypto as unknown as Partial<MlKemCrypto>;

let mlkemChecked: boolean | undefined;
/** Whether this runtime has node:crypto ML-KEM-768 (Node 24.7+; not Node 22). */
export function mlkemAvailable(): boolean {
  if (mlkemChecked === undefined) {
    try {
      mlkemChecked = typeof kem.encapsulate === "function" && typeof kem.decapsulate === "function" && !!generateKeyPairSync("ml-kem-768" as never);
    } catch {
      mlkemChecked = false;
    }
  }
  return mlkemChecked;
}

/** The algorithms this runtime can open (and so advertise): the hybrid one only with ML-KEM. */
export const SUPPORTED_ENVELOPE_ALGS: readonly string[] = mlkemAvailable()
  ? [ENVELOPE_ALG_X25519_AES256GCM, ENVELOPE_ALG_X25519_MLKEM768_AES256GCM]
  : [ENVELOPE_ALG_X25519_AES256GCM];

/** Throws envelope_alg_unsupported for an identifier this build can't open; absent = the original. */
export function assertEnvelopeAlg(alg: unknown): void {
  if (alg === undefined || alg === null) return;
  if (typeof alg !== "string" || !SUPPORTED_ENVELOPE_ALGS.includes(alg)) {
    throw new Error(`envelope_alg_unsupported:${String(alg).slice(0, 64)}`);
  }
}

/** An agent's ML-KEM-768 key pair (process lifetime, like its X25519 envelope key). */
export interface MlKem768KeyPair {
  /** Raw encapsulation key, 1184 bytes: registered as `mlkem768PublicKey` (base64). */
  publicKey: Buffer;
  privateKey: KeyObject;
}

export const MLKEM768_PUBLIC_KEY_BYTES = 1184;
export const MLKEM768_CIPHERTEXT_BYTES = 1088;

/** A new ML-KEM-768 key pair, or null on a runtime without ML-KEM (the agent then registers none). */
export function generateMlKem768KeyPair(): MlKem768KeyPair | null {
  if (!mlkemAvailable()) return null;
  const { publicKey, privateKey } = generateKeyPairSync("ml-kem-768" as never) as unknown as { publicKey: KeyObject; privateKey: KeyObject };
  return { publicKey: publicKey.export({ format: "raw-public" } as never) as unknown as Buffer, privateKey };
}

function mlkemPublicKey(raw: Buffer): KeyObject {
  if (raw.length !== MLKEM768_PUBLIC_KEY_BYTES) throw new Error("mlkem768_public_key_invalid_length");
  return createPublicKey({ key: raw, format: "raw-public", asymmetricKeyType: "ml-kem-768" } as never);
}

export interface TaskEnvelope {
  /** The sealing construction (absent on envelopes from coordinators before crypto agility). */
  alg?: EnvelopeAlg;
  subtaskId: string;
  ephemeralPublicKey: string;        // base64
  /** Hybrid only: the ML-KEM-768 ciphertext to the agent's ML-KEM key (base64, 1088 bytes). */
  kemCiphertext?: string;
  /**
   * Hybrid only: the envelope's symmetric key sealed for the coordinator itself (AES-256-GCM under a
   * key from its envelope root). ML-KEM encapsulation is randomized, so unlike the X25519 half the
   * key can't be re-derived after a restart; the agent echoes this back with its result instead.
   */
  kemSeal?: string;
  encryptedPayload: string;          // base64
  nonce: string;                     // hex
  tag: string;                       // hex
  metadata: EnvelopeMetadata;
}

export interface EncryptedResult {
  /** The sealing construction (absent on results from agents before crypto agility). */
  alg?: EnvelopeAlg;
  subtaskId: string;
  /** Hybrid only: the envelope's kemSeal, echoed (opaque to the agent). */
  kemSeal?: string;
  encryptedPayload: string;          // base64
  nonce: string;                     // hex
  tag: string;                       // hex
}

// DER prefixes for wrapping raw 32-byte X25519 keys
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

export function generateX25519KeyPair(): X25519KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).subarray(-32),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32),
  };
}

/** The public half of a raw X25519 private key. */
function x25519PublicFromPrivate(privateRaw: Buffer): Buffer {
  const priv = createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, privateRaw]), format: "der", type: "pkcs8" });
  return createPublicKey(priv).export({ type: "spki", format: "der" }).subarray(-32);
}

/**
 * Coordinator-side root for envelope keys, from a key the coordinator keeps across restarts
 * (COORDINATOR_PRIVATE_KEY_PEM). HKDF with its own label, so nothing derived here can be used as,
 * or reveals, the signing key.
 */
export function envelopeRootSecretFromPem(privateKeyPem: string): Buffer {
  const der = createPrivateKey(privateKeyPem).export({ type: "pkcs8", format: "der" });
  return Buffer.from(hkdfSync("sha256", der, "edgecoder-envelope-root", "edgecoder-envelope-root/v1", 32));
}

/**
 * The coordinator's ephemeral key pair for one subtask, derived from the root secret and the
 * subtask id. A restarted coordinator derives the same pair, so it can still open a result for a
 * subtask claimed before the restart. The agent's side is unchanged (its envelope format is the same).
 */
export function deriveEnvelopeEphemeralKeyPair(rootSecret: Buffer, subtaskId: string): X25519KeyPair {
  const privateKey = Buffer.from(hkdfSync("sha256", rootSecret, subtaskId, "edgecoder-envelope-ephemeral/v1", 32));
  return { privateKey, publicKey: x25519PublicFromPrivate(privateKey) };
}

/**
 * Coordinator-side: the symmetric key of a subtask's envelope, re-derived (e.g. after a restart).
 * For a hybrid envelope pass the result's echoed `kemSeal`: the X25519 half alone can't give the key.
 */
export function rederiveEnvelopeSharedKey(rootSecret: Buffer, subtaskId: string, agentPublicKey: Buffer, kemSeal?: string): Buffer {
  if (kemSeal !== undefined) return openKemSeal(rootSecret, subtaskId, agentPublicKey, kemSeal);
  return deriveSharedKey(deriveEnvelopeEphemeralKeyPair(rootSecret, subtaskId).privateKey, agentPublicKey, subtaskId);
}

const KEM_SEAL_INFO = "edgecoder-envelope-kem-seal/v2";
const kemSealKey = (rootSecret: Buffer, subtaskId: string) => Buffer.from(hkdfSync("sha256", rootSecret, subtaskId, KEM_SEAL_INFO, 32));
const kemSealAad = (subtaskId: string, agentPublicKey: Buffer) => Buffer.from(`${KEM_SEAL_INFO}:${subtaskId}:${agentPublicKey.toString("base64")}`);

/** The hybrid envelope key, sealed for the coordinator (nonce ‖ ciphertext ‖ tag, base64). */
function sealKemKey(rootSecret: Buffer, subtaskId: string, agentPublicKey: Buffer, key: Buffer): string {
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", kemSealKey(rootSecret, subtaskId), nonce);
  c.setAAD(kemSealAad(subtaskId, agentPublicKey));
  return Buffer.concat([nonce, c.update(key), c.final(), c.getAuthTag()]).toString("base64");
}

/** Opens a kemSeal (bound to the subtask and the agent's X25519 key): throws when it doesn't authenticate. */
function openKemSeal(rootSecret: Buffer, subtaskId: string, agentPublicKey: Buffer, sealed: string): Buffer {
  const b = Buffer.from(sealed, "base64");
  if (b.length !== 12 + 32 + 16) throw new Error("envelope_kem_seal_invalid");
  const d = createDecipheriv("aes-256-gcm", kemSealKey(rootSecret, subtaskId), b.subarray(0, 12));
  d.setAAD(kemSealAad(subtaskId, agentPublicKey));
  d.setAuthTag(b.subarray(44));
  return Buffer.concat([d.update(b.subarray(12, 44)), d.final()]);
}

/**
 * The hybrid combiner: HKDF-SHA256 over the ML-KEM and X25519 shared secrets, salted with a hash
 * of the transcript (subtask id, ephemeral X25519 key, agent X25519 key, KEM ciphertext, agent
 * ML-KEM key), so the key is bound to every public value and to both halves.
 */
function combineHybrid(ssKem: Buffer, ssX25519: Buffer, t: { subtaskId: string; ephemeralPublic: Buffer; agentPublic: Buffer; kemCiphertext: Buffer; agentKemPublic: Buffer }): Buffer {
  const salt = createHash("sha256")
    .update("edgecoder-envelope/v2:transcript\0")
    .update(t.subtaskId).update("\0")
    .update(t.ephemeralPublic).update(t.agentPublic).update(t.kemCiphertext).update(t.agentKemPublic)
    .digest();
  return Buffer.from(hkdfSync("sha256", Buffer.concat([ssKem, ssX25519]), salt, "edgecoder-envelope/v2", 32));
}

function x25519Shared(myPrivateRaw: Buffer, theirPublicRaw: Buffer): Buffer {
  const myPrivate = createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, myPrivateRaw]), format: "der", type: "pkcs8" });
  const theirPublic = createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, theirPublicRaw]), format: "der", type: "spki" });
  return diffieHellman({ publicKey: theirPublic, privateKey: myPrivate });
}

function deriveSharedKey(
  myPrivateRaw: Buffer,
  theirPublicRaw: Buffer,
  salt: string
): Buffer {
  const myPrivate = createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, myPrivateRaw]),
    format: "der",
    type: "pkcs8",
  });
  const theirPublic = createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, theirPublicRaw]),
    format: "der",
    type: "spki",
  });

  const shared = diffieHellman({ publicKey: theirPublic, privateKey: myPrivate });
  return Buffer.from(hkdfSync("sha256", shared, salt, "edgecoder-envelope", 32));
}

function aesGcmEncrypt(
  key: Buffer,
  plaintext: Buffer
): { ciphertext: Buffer; nonce: Buffer; tag: Buffer } {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ciphertext, nonce, tag: cipher.getAuthTag() };
}

function aesGcmDecrypt(
  key: Buffer,
  ciphertext: Buffer,
  nonce: Buffer,
  tag: Buffer
): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Creates an encrypted task envelope. Returns the envelope (to send to agent)
 * and the derived symmetric key (coordinator retains for result decryption).
 *
 * With `agentMlKemPublicKey` (the agent registered one) on a runtime with ML-KEM, the envelope is
 * hybrid post-quantum (ENVELOPE_ALG_X25519_MLKEM768_AES256GCM); otherwise the original X25519 one.
 * The sender picks the hybrid one only for a receiver that advertised support by registering the key.
 */
export function createTaskEnvelope(
  task: { input: string; snapshotRef: string; kind: string },
  agentPublicKey: Buffer,
  subtaskId: string,
  metadata: EnvelopeMetadata = {},
  opts: { rootSecret?: Buffer; agentMlKemPublicKey?: Buffer } = {}
): { envelope: TaskEnvelope; sharedKey: Buffer } {
  // With a root secret the ephemeral key is re-derivable (deriveEnvelopeEphemeralKeyPair); without
  // one it is random and the shared key exists only in the caller's memory.
  const ephemeral = opts.rootSecret ? deriveEnvelopeEphemeralKeyPair(opts.rootSecret, subtaskId) : generateX25519KeyPair();
  if (agentPublicKey.length !== 32) throw new Error("x25519_public_key_invalid_length");
  const hybrid = opts.agentMlKemPublicKey !== undefined && mlkemAvailable();
  let symKey: Buffer;
  let pq: Pick<TaskEnvelope, "kemCiphertext" | "kemSeal"> = {};
  if (hybrid) {
    const { sharedKey: ssKem, ciphertext } = kem.encapsulate!(mlkemPublicKey(opts.agentMlKemPublicKey!));
    symKey = combineHybrid(Buffer.from(ssKem), x25519Shared(ephemeral.privateKey, agentPublicKey), {
      subtaskId, ephemeralPublic: ephemeral.publicKey, agentPublic: agentPublicKey, kemCiphertext: Buffer.from(ciphertext), agentKemPublic: opts.agentMlKemPublicKey!,
    });
    pq = { kemCiphertext: Buffer.from(ciphertext).toString("base64"), ...(opts.rootSecret ? { kemSeal: sealKemKey(opts.rootSecret, subtaskId, agentPublicKey, symKey) } : {}) };
  } else {
    symKey = deriveSharedKey(ephemeral.privateKey, agentPublicKey, subtaskId);
  }
  const plaintext = Buffer.from(JSON.stringify(task), "utf8");
  const { ciphertext, nonce, tag } = aesGcmEncrypt(symKey, plaintext);

  return {
    envelope: {
      alg: hybrid ? ENVELOPE_ALG_X25519_MLKEM768_AES256GCM : ENVELOPE_ALG_X25519_AES256GCM,
      subtaskId,
      ephemeralPublicKey: ephemeral.publicKey.toString("base64"),
      ...pq,
      encryptedPayload: ciphertext.toString("base64"),
      nonce: nonce.toString("hex"),
      tag: tag.toString("hex"),
      metadata,
    },
    sharedKey: symKey,
  };
}

/** Agent-side keys: the X25519 private key, and the ML-KEM-768 key pair when it registered one. */
export type AgentEnvelopeKeys = Buffer | { x25519PrivateKey: Buffer; mlkem?: MlKem768KeyPair | null };

/** Agent-side: the symmetric key of an envelope, for either algorithm. */
function agentEnvelopeKey(envelope: TaskEnvelope, keys: AgentEnvelopeKeys): Buffer {
  assertEnvelopeAlg(envelope.alg);
  const k = Buffer.isBuffer(keys) ? { x25519PrivateKey: keys, mlkem: null } : keys;
  const ephPub = Buffer.from(envelope.ephemeralPublicKey, "base64");
  if (envelope.alg !== ENVELOPE_ALG_X25519_MLKEM768_AES256GCM) return deriveSharedKey(k.x25519PrivateKey, ephPub, envelope.subtaskId);
  if (!k.mlkem) throw new Error("envelope_mlkem_key_missing");
  const kct = Buffer.from(envelope.kemCiphertext ?? "", "base64");
  if (kct.length !== MLKEM768_CIPHERTEXT_BYTES) throw new Error("envelope_kem_ciphertext_invalid");
  const ssKem = Buffer.from(kem.decapsulate!(k.mlkem.privateKey, kct));
  return combineHybrid(ssKem, x25519Shared(k.x25519PrivateKey, ephPub), {
    subtaskId: envelope.subtaskId, ephemeralPublic: ephPub, agentPublic: x25519PublicFromPrivate(k.x25519PrivateKey), kemCiphertext: kct, agentKemPublic: k.mlkem.publicKey,
  });
}

/**
 * Agent-side: decrypt a task envelope using the agent's X25519 private key (and, for a hybrid
 * envelope, its ML-KEM-768 key pair).
 */
export function decryptTaskEnvelope(
  envelope: TaskEnvelope,
  agentKeys: AgentEnvelopeKeys
): { input: string; snapshotRef: string; kind: string } {
  const symKey = agentEnvelopeKey(envelope, agentKeys);
  const plaintext = aesGcmDecrypt(
    symKey,
    Buffer.from(envelope.encryptedPayload, "base64"),
    Buffer.from(envelope.nonce, "hex"),
    Buffer.from(envelope.tag, "hex")
  );
  return JSON.parse(plaintext.toString("utf8"));
}

/**
 * Agent-side: encrypt execution result with the shared key derived from envelope.
 */
export function encryptResult(
  result: { ok: boolean; output: string; error?: string; durationMs: number },
  envelope: TaskEnvelope,
  agentKeys: AgentEnvelopeKeys
): EncryptedResult {
  const symKey = agentEnvelopeKey(envelope, agentKeys);
  const plaintext = Buffer.from(JSON.stringify(result), "utf8");
  const { ciphertext, nonce, tag } = aesGcmEncrypt(symKey, plaintext);
  const hybrid = envelope.alg === ENVELOPE_ALG_X25519_MLKEM768_AES256GCM;

  return {
    alg: hybrid ? ENVELOPE_ALG_X25519_MLKEM768_AES256GCM : ENVELOPE_ALG_X25519_AES256GCM,
    subtaskId: envelope.subtaskId,
    ...(hybrid && typeof envelope.kemSeal === "string" ? { kemSeal: envelope.kemSeal } : {}),
    encryptedPayload: ciphertext.toString("base64"),
    nonce: nonce.toString("hex"),
    tag: tag.toString("hex"),
  };
}

/**
 * Coordinator-side: decrypt result using the cached shared key from envelope creation.
 */
export function decryptResult(
  encResult: EncryptedResult,
  sharedKey: Buffer
): { ok: boolean; output: string; error?: string; durationMs: number } {
  assertEnvelopeAlg(encResult.alg);
  const plaintext = aesGcmDecrypt(
    sharedKey,
    Buffer.from(encResult.encryptedPayload, "base64"),
    Buffer.from(encResult.nonce, "hex"),
    Buffer.from(encResult.tag, "hex")
  );
  return JSON.parse(plaintext.toString("utf8"));
}
