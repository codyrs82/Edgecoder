// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import {
  generateKeyPairSync,
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  createPrivateKey,
  diffieHellman,
  hkdfSync,
  randomBytes,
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
 * Today there is one, X25519 ECDH -> HKDF-SHA256 -> AES-256-GCM. A hybrid ML-KEM construction is
 * added as a new identifier (Phase 2) without a flag day: an absent `alg` means this one, so
 * envelopes from older coordinators and results from older agents still open, and an identifier this
 * build doesn't know is refused instead of being opened with the wrong algorithm.
 */
export const ENVELOPE_ALG_X25519_AES256GCM = "x25519-hkdf-sha256-aes-256-gcm" as const;
export const SUPPORTED_ENVELOPE_ALGS: readonly string[] = [ENVELOPE_ALG_X25519_AES256GCM];
export type EnvelopeAlg = typeof ENVELOPE_ALG_X25519_AES256GCM;

/** Throws envelope_alg_unsupported for an identifier this build can't open; absent = the original. */
export function assertEnvelopeAlg(alg: unknown): void {
  if (alg === undefined || alg === null) return;
  if (typeof alg !== "string" || !SUPPORTED_ENVELOPE_ALGS.includes(alg)) {
    throw new Error(`envelope_alg_unsupported:${String(alg).slice(0, 64)}`);
  }
}

export interface TaskEnvelope {
  /** The sealing construction (absent on envelopes from coordinators before crypto agility). */
  alg?: EnvelopeAlg;
  subtaskId: string;
  ephemeralPublicKey: string;        // base64
  encryptedPayload: string;          // base64
  nonce: string;                     // hex
  tag: string;                       // hex
  metadata: EnvelopeMetadata;
}

export interface EncryptedResult {
  /** The sealing construction (absent on results from agents before crypto agility). */
  alg?: EnvelopeAlg;
  subtaskId: string;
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

/** Coordinator-side: the symmetric key of a subtask's envelope, re-derived (e.g. after a restart). */
export function rederiveEnvelopeSharedKey(rootSecret: Buffer, subtaskId: string, agentPublicKey: Buffer): Buffer {
  return deriveSharedKey(deriveEnvelopeEphemeralKeyPair(rootSecret, subtaskId).privateKey, agentPublicKey, subtaskId);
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
 */
export function createTaskEnvelope(
  task: { input: string; snapshotRef: string; kind: string },
  agentPublicKey: Buffer,
  subtaskId: string,
  metadata: EnvelopeMetadata = {},
  opts: { rootSecret?: Buffer } = {}
): { envelope: TaskEnvelope; sharedKey: Buffer } {
  // With a root secret the ephemeral key is re-derivable (deriveEnvelopeEphemeralKeyPair); without
  // one it is random and the shared key exists only in the caller's memory.
  const ephemeral = opts.rootSecret ? deriveEnvelopeEphemeralKeyPair(opts.rootSecret, subtaskId) : generateX25519KeyPair();
  if (agentPublicKey.length !== 32) throw new Error("x25519_public_key_invalid_length");
  const symKey = deriveSharedKey(ephemeral.privateKey, agentPublicKey, subtaskId);
  const plaintext = Buffer.from(JSON.stringify(task), "utf8");
  const { ciphertext, nonce, tag } = aesGcmEncrypt(symKey, plaintext);

  return {
    envelope: {
      alg: ENVELOPE_ALG_X25519_AES256GCM,
      subtaskId,
      ephemeralPublicKey: ephemeral.publicKey.toString("base64"),
      encryptedPayload: ciphertext.toString("base64"),
      nonce: nonce.toString("hex"),
      tag: tag.toString("hex"),
      metadata,
    },
    sharedKey: symKey,
  };
}

/**
 * Agent-side: decrypt a task envelope using the agent's X25519 private key.
 */
export function decryptTaskEnvelope(
  envelope: TaskEnvelope,
  agentPrivateKey: Buffer
): { input: string; snapshotRef: string; kind: string } {
  assertEnvelopeAlg(envelope.alg);
  const ephPub = Buffer.from(envelope.ephemeralPublicKey, "base64");
  const symKey = deriveSharedKey(agentPrivateKey, ephPub, envelope.subtaskId);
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
  agentPrivateKey: Buffer
): EncryptedResult {
  assertEnvelopeAlg(envelope.alg);
  const ephPub = Buffer.from(envelope.ephemeralPublicKey, "base64");
  const symKey = deriveSharedKey(agentPrivateKey, ephPub, envelope.subtaskId);
  const plaintext = Buffer.from(JSON.stringify(result), "utf8");
  const { ciphertext, nonce, tag } = aesGcmEncrypt(symKey, plaintext);

  return {
    alg: ENVELOPE_ALG_X25519_AES256GCM,
    subtaskId: envelope.subtaskId,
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
