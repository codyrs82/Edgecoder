// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

// Crypto agility (docs/security/post-quantum.md): envelopes name their construction; verifiers
// accept signing keys from one list.
import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import {
  assertEnvelopeAlg,
  createTaskEnvelope,
  decryptResult,
  decryptTaskEnvelope,
  encryptResult,
  ENVELOPE_ALG_X25519_AES256GCM,
  generateX25519KeyPair,
  type TaskEnvelope
} from "../../src/security/envelope.js";
import { isSupportedSignatureKey, SIGNATURE_KEY_TYPES } from "../../src/security/signature-algs.js";
import { parseVerifyKey } from "../../src/security/portal-action.js";
import { loadRegistrySigningKey } from "../../src/discovery/registry.js";

const task = { input: "print(1)", snapshotRef: "snap", kind: "micro_loop" };
const result = { ok: true, output: "1", durationMs: 5 };

describe("envelope alg", () => {
  it("new envelopes and results carry the construction", () => {
    const agent = generateX25519KeyPair();
    const { envelope, sharedKey } = createTaskEnvelope(task, agent.publicKey, "sub-1");
    expect(envelope.alg).toBe(ENVELOPE_ALG_X25519_AES256GCM);
    expect(decryptTaskEnvelope(envelope, agent.privateKey)).toEqual(task);
    const enc = encryptResult(result, envelope, agent.privateKey);
    expect(enc.alg).toBe(ENVELOPE_ALG_X25519_AES256GCM);
    expect(decryptResult(enc, sharedKey)).toEqual(result);
  });

  it("envelopes and results without alg (older coordinators and agents) still open", () => {
    const agent = generateX25519KeyPair();
    const { envelope, sharedKey } = createTaskEnvelope(task, agent.publicKey, "sub-2");
    const { alg: _a, ...legacy } = envelope;
    expect(decryptTaskEnvelope(legacy as TaskEnvelope, agent.privateKey)).toEqual(task);
    const { alg: _b, ...legacyResult } = encryptResult(result, legacy as TaskEnvelope, agent.privateKey);
    expect(decryptResult(legacyResult, sharedKey)).toEqual(result);
  });

  it("an unknown construction is refused, not opened with the wrong algorithm", () => {
    const agent = generateX25519KeyPair();
    const { envelope, sharedKey } = createTaskEnvelope(task, agent.publicKey, "sub-3");
    const future = { ...envelope, alg: "x25519mlkem768-hkdf-sha256-aes-256-gcm" } as unknown as TaskEnvelope;
    expect(() => decryptTaskEnvelope(future, agent.privateKey)).toThrow(/envelope_alg_unsupported/);
    expect(() => encryptResult(result, future, agent.privateKey)).toThrow(/envelope_alg_unsupported/);
    const enc = encryptResult(result, envelope, agent.privateKey);
    expect(() => decryptResult({ ...enc, alg: "nope" as never }, sharedKey)).toThrow(/envelope_alg_unsupported/);
    expect(() => assertEnvelopeAlg(7)).toThrow(/envelope_alg_unsupported/);
    expect(() => assertEnvelopeAlg(undefined)).not.toThrow();
  });
});

describe("signature key types", () => {
  it("accepts Ed25519 today and nothing else", () => {
    expect(SIGNATURE_KEY_TYPES).toEqual(["ed25519"]);
    expect(isSupportedSignatureKey(generateKeyPairSync("ed25519").publicKey)).toBe(true);
    expect(isSupportedSignatureKey(generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey)).toBe(false);
    expect(isSupportedSignatureKey({ asymmetricKeyType: "ml-dsa-65" }, ["ed25519", "ml-dsa-65"])).toBe(true);
  });

  it("the portal-action and registry verifiers use the shared list", () => {
    const p256 = generateKeyPairSync("ec", { namedCurve: "P-256" });
    expect(() => parseVerifyKey(p256.publicKey.export({ type: "spki", format: "pem" }).toString())).toThrow(/Ed25519/);
    expect(() => loadRegistrySigningKey(p256.privateKey.export({ type: "pkcs8", format: "pem" }).toString())).toThrow(/Ed25519/);
    const ed = generateKeyPairSync("ed25519");
    expect(parseVerifyKey(ed.publicKey.export({ type: "spki", format: "pem" }).toString()).asymmetricKeyType).toBe("ed25519");
  });
});
