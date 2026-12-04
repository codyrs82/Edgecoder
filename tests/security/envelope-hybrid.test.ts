import { describe, expect, it } from "vitest";
import {
  createTaskEnvelope, decryptResult, decryptTaskEnvelope, encryptResult, ENVELOPE_ALG_X25519_AES256GCM, ENVELOPE_ALG_X25519_MLKEM768_AES256GCM,
  envelopeRootSecretFromPem, generateMlKem768KeyPair, generateX25519KeyPair, mlkemAvailable, rederiveEnvelopeSharedKey, SUPPORTED_ENVELOPE_ALGS,
  type TaskEnvelope,
} from "../../src/security/envelope.js";
import { envelopeResultKeyCandidates, openEnvelopeResult } from "../../src/swarm/envelope-result-keys.js";
import { generateKeyPairSync } from "node:crypto";

// Hybrid post-quantum task envelopes (docs/security/post-quantum.md, Phase 2): X25519 + ML-KEM-768
// through HKDF, on runtimes with node:crypto ML-KEM (Node 24.7+; agents move to Node 26). Skipped on
// Node 22, which has no ML-KEM; there the agent registers no ML-KEM key and gets X25519 envelopes.

const task = { input: "print('hi')", snapshotRef: "snap-1", kind: "python" };
const result = { ok: true, output: "hi\n", durationMs: 12 };
const rootSecret = envelopeRootSecretFromPem(generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString());

describe("on a runtime without ML-KEM (Node 22)", () => {
  it.skipIf(mlkemAvailable())("advertises the X25519 envelope only, registers no ML-KEM key, and seals X25519 even when asked", () => {
    expect(SUPPORTED_ENVELOPE_ALGS).toEqual([ENVELOPE_ALG_X25519_AES256GCM]);
    expect(generateMlKem768KeyPair()).toBeNull();
    const agent = generateX25519KeyPair();
    const { envelope } = createTaskEnvelope(task, agent.publicKey, "sub-n22", {}, { agentMlKemPublicKey: Buffer.alloc(1184, 1) });
    expect(envelope.alg).toBe(ENVELOPE_ALG_X25519_AES256GCM);
    expect(envelope.kemCiphertext).toBeUndefined();
  });
});

describe.skipIf(!mlkemAvailable())("hybrid X25519 + ML-KEM-768 envelopes (Node 24.7+)", () => {
  const agentKeys = () => {
    const x = generateX25519KeyPair();
    const mlkem = generateMlKem768KeyPair()!;
    return { x, mlkem, keys: { x25519PrivateKey: x.privateKey, mlkem } };
  };

  it("advertises both algorithms", () => {
    expect(SUPPORTED_ENVELOPE_ALGS).toEqual([ENVELOPE_ALG_X25519_AES256GCM, ENVELOPE_ALG_X25519_MLKEM768_AES256GCM]);
  });

  it("the coordinator seals hybrid for an agent that registered an ML-KEM key; the agent opens it and answers", () => {
    const a = agentKeys();
    expect(a.mlkem.publicKey).toHaveLength(1184);
    const { envelope, sharedKey } = createTaskEnvelope(task, a.x.publicKey, "sub-h1", { kind: "single_step" }, { rootSecret, agentMlKemPublicKey: a.mlkem.publicKey });
    expect(envelope.alg).toBe(ENVELOPE_ALG_X25519_MLKEM768_AES256GCM);
    expect(Buffer.from(envelope.kemCiphertext!, "base64")).toHaveLength(1088);
    expect(decryptTaskEnvelope(envelope, a.keys)).toEqual(task);
    const enc = encryptResult(result, envelope, a.keys);
    expect(enc.alg).toBe(ENVELOPE_ALG_X25519_MLKEM768_AES256GCM);
    expect(enc.kemSeal).toBe(envelope.kemSeal);
    expect(decryptResult(enc, sharedKey)).toEqual(result);
  });

  it("an agent without an ML-KEM key (older build, Node 22) gets the X25519 envelope", () => {
    const a = agentKeys();
    const { envelope, sharedKey } = createTaskEnvelope(task, a.x.publicKey, "sub-h2", {}, { rootSecret });
    expect(envelope.alg).toBe(ENVELOPE_ALG_X25519_AES256GCM);
    expect(envelope.kemCiphertext).toBeUndefined();
    expect(decryptTaskEnvelope(envelope, a.x.privateKey)).toEqual(task);
    expect(decryptResult(encryptResult(result, envelope, a.x.privateKey), sharedKey)).toEqual(result);
  });

  it("needs both halves: the X25519 key alone, or another agent's ML-KEM key, can't open it", () => {
    const a = agentKeys();
    const { envelope } = createTaskEnvelope(task, a.x.publicKey, "sub-h3", {}, { rootSecret, agentMlKemPublicKey: a.mlkem.publicKey });
    expect(() => decryptTaskEnvelope(envelope, a.x.privateKey)).toThrow(/envelope_mlkem_key_missing/);
    const other = generateMlKem768KeyPair()!;
    expect(() => decryptTaskEnvelope(envelope, { x25519PrivateKey: a.x.privateKey, mlkem: other })).toThrow();
    expect(() => decryptTaskEnvelope(envelope, { x25519PrivateKey: generateX25519KeyPair().privateKey, mlkem: a.mlkem })).toThrow();
    // Bound to the transcript: a changed KEM ciphertext, ephemeral key or subtask id fails.
    const kct = Buffer.from(envelope.kemCiphertext!, "base64");
    kct[5] ^= 1;
    expect(() => decryptTaskEnvelope({ ...envelope, kemCiphertext: kct.toString("base64") }, a.keys)).toThrow();
    expect(() => decryptTaskEnvelope({ ...envelope, subtaskId: "sub-other" }, a.keys)).toThrow();
    expect(() => decryptTaskEnvelope({ ...envelope, ephemeralPublicKey: generateX25519KeyPair().publicKey.toString("base64") }, a.keys)).toThrow();
    // Downgrade: the same envelope relabelled X25519-only doesn't open (different key derivation).
    expect(() => decryptTaskEnvelope({ ...envelope, alg: ENVELOPE_ALG_X25519_AES256GCM } as TaskEnvelope, a.x.privateKey)).toThrow();
  });

  it("a restarted coordinator opens a hybrid result from its echoed kemSeal; a forged or moved seal doesn't work", () => {
    const a = agentKeys();
    const { envelope, sharedKey } = createTaskEnvelope(task, a.x.publicKey, "sub-h4", {}, { rootSecret, agentMlKemPublicKey: a.mlkem.publicKey });
    const enc = encryptResult(result, envelope, a.keys);
    // No cache (restart): the X25519 half alone gives the wrong key...
    expect(rederiveEnvelopeSharedKey(rootSecret, "sub-h4", a.x.publicKey).equals(sharedKey)).toBe(false);
    // ...the seal gives the right one.
    expect(rederiveEnvelopeSharedKey(rootSecret, "sub-h4", a.x.publicKey, enc.kemSeal).equals(sharedKey)).toBe(true);
    const candidates = envelopeResultKeyCandidates({ cached: undefined, subtaskId: "sub-h4", agentId: "agent-1", agentX25519: a.x.publicKey.toString("base64"), kemSeal: enc.kemSeal, rootSecret });
    const opened = openEnvelopeResult(enc, candidates);
    expect(opened).toMatchObject({ ok: true, result, source: "rederived" });
    // Bound to the subtask and the agent's X25519 key, and to the coordinator's root.
    expect(() => rederiveEnvelopeSharedKey(rootSecret, "sub-other", a.x.publicKey, enc.kemSeal)).toThrow();
    expect(() => rederiveEnvelopeSharedKey(rootSecret, "sub-h4", generateX25519KeyPair().publicKey, enc.kemSeal)).toThrow();
    const otherRoot = envelopeRootSecretFromPem(generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString());
    expect(() => rederiveEnvelopeSharedKey(otherRoot, "sub-h4", a.x.publicKey, enc.kemSeal)).toThrow();
    expect(envelopeResultKeyCandidates({ cached: undefined, subtaskId: "sub-h4", agentId: "agent-1", agentX25519: a.x.publicKey.toString("base64"), kemSeal: "AAAA", rootSecret })).toEqual([]);
  });
});
