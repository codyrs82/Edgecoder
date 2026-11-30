// End-to-end encryption primitives (docs/chat-e2e.md): round trips, tamper detection through the
// AAD, wrong keys, device wraps, recovery codes, endorsements and safety codes. WebCrypto as in the app.
import { describe, expect, it } from "vitest";
import {
  certifyDevice, chatKeyFromRaw, decryptField, decryptMessage, E2EError, encryptField, encryptMessage, endorseKey, fromB64u,
  generateChatKey, generateDeviceKeyPair, generateRecoveryCode, offProof, safetyCode, unwrapForDevice, unwrapWithRecovery,
  verifyDeviceCert, verifyEndorsement, verifyOffProof, wrapForDevice, wrapForRecovery, type ChatKey, type Envelope,
  randomBytes, unwrapWithPasskey, wrapForPasskey, b64u,
} from "../src/lib/chat-e2e-crypto";

describe("passkey wraps (PRF output → HKDF → AES-GCM)", () => {
  const user = "u_passkey_01";
  const cid = b64u(new Uint8Array(20).fill(7));

  it("round trip: the same PRF output opens it, and the wrap names the passkey and salt", async () => {
    const k = await generateChatKey();
    const prf = randomBytes(32);
    const salt = randomBytes(32);
    const w = await wrapForPasskey(k, prf, salt, cid, user);
    expect(w).toMatchObject({ v: 1, kid: k.kid, cid, s: b64u(salt) });
    expect(fromB64u(w.c)).toHaveLength(48);
    const out = await unwrapWithPasskey(w, prf, user);
    expect(out.commit).toBe(k.commit);
    expect(out.raw).toEqual(k.raw);
  });

  it("another passkey's output, another account, or a wrap moved to another passkey or key id doesn't open", async () => {
    const k = await generateChatKey();
    const prf = randomBytes(32);
    const w = await wrapForPasskey(k, prf, randomBytes(32), cid, user);
    await expect(unwrapWithPasskey(w, randomBytes(32), user)).rejects.toThrow("bad_passkey");
    await expect(unwrapWithPasskey(w, prf, "u_someone_else")).rejects.toThrow("bad_passkey");
    await expect(unwrapWithPasskey({ ...w, cid: b64u(new Uint8Array(20).fill(8)) }, prf, user)).rejects.toThrow("bad_passkey");
    await expect(unwrapWithPasskey({ ...w, kid: "k_anotherkey01" }, prf, user)).rejects.toThrow("bad_passkey");
  });

  it("refuses a PRF output or salt that isn't 32 bytes, and a credential id that isn't base64url", async () => {
    const k = await generateChatKey();
    await expect(wrapForPasskey(k, randomBytes(16), randomBytes(32), cid, user)).rejects.toThrow("bad_envelope");
    await expect(wrapForPasskey(k, randomBytes(32), randomBytes(31), cid, user)).rejects.toThrow("bad_envelope");
    await expect(wrapForPasskey(k, randomBytes(32), randomBytes(32), "not base64url!", user)).rejects.toThrow("bad_envelope");
  });
});

const CONV = "0b6f6c2e-6a1e-4d55-9b1e-1f7f0f9c0a11";
const MSG = { messageId: "m-00000001", role: "assistant", updatedAtMs: 1_700_000_000_123, content: "The build passes now.", extra: { toolEvents: [{ type: "tool_call", tool: "run_command", command: "npm test" }] } };
const ring = (...keys: ChatKey[]) => (kid: string) => keys.find((k) => k.kid === kid);
const reason = async (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof E2EError ? e.reason : String(e)));

describe("messages", () => {
  it("round trip: content and extra come back; nothing readable in the envelope", async () => {
    const k = await generateChatKey();
    const env = await encryptMessage(k, CONV, MSG);
    expect(env).toMatchObject({ v: 1, kid: k.kid, t: MSG.updatedAtMs });
    expect(JSON.stringify(env)).not.toContain("build");
    expect(JSON.stringify(env)).not.toContain("npm");
    const out = await decryptMessage(ring(k), CONV, MSG, env);
    expect(out).toEqual({ content: MSG.content, extra: MSG.extra, updatedAtMs: MSG.updatedAtMs });
  });

  it("a fresh nonce every time: the same message encrypts differently", async () => {
    const k = await generateChatKey();
    const a = await encryptMessage(k, CONV, MSG);
    const b = await encryptMessage(k, CONV, MSG);
    expect(a.n).not.toBe(b.n);
    expect(a.c).not.toBe(b.c);
    expect(fromB64u(a.n)).toHaveLength(12);
  });

  it("tamper detection: moved to another message, chat, time or role, or bits flipped, it doesn't open", async () => {
    const k = await generateChatKey();
    const env = await encryptMessage(k, CONV, MSG);
    expect(await reason(decryptMessage(ring(k), CONV, { ...MSG, messageId: "m-00000002" }, env))).toBe("decrypt_failed");
    expect(await reason(decryptMessage(ring(k), "another-conversation", MSG, env))).toBe("decrypt_failed");
    expect(await reason(decryptMessage(ring(k), CONV, { ...MSG, role: "user" }, env))).toBe("decrypt_failed");
    // The portal relabels the time (e.g. to replay an old version as new): the AAD no longer matches.
    expect(await reason(decryptMessage(ring(k), CONV, MSG, { ...env, t: env.t! + 1 }))).toBe("decrypt_failed");
    const bytes = fromB64u(env.c);
    bytes[3] ^= 1;
    const flipped: Envelope = { ...env, c: Buffer.from(bytes).toString("base64url") };
    expect(await reason(decryptMessage(ring(k), CONV, MSG, flipped))).toBe("decrypt_failed");
  });

  it("wrong key fails; an unknown key id is told apart", async () => {
    const k = await generateChatKey();
    const other = await generateChatKey();
    const env = await encryptMessage(k, CONV, MSG);
    expect(await reason(decryptMessage(ring(other), CONV, MSG, env))).toBe("unknown_key");
    // Same id, different bytes (a substituted key): authentication fails.
    const imposter = await chatKeyFromRaw(k.kid, new Uint8Array(32).fill(7));
    expect(await reason(decryptMessage(ring(imposter), CONV, MSG, env))).toBe("decrypt_failed");
  });

  it("titles and meta are bound to their chat and field", async () => {
    const k = await generateChatKey();
    const t = await encryptField(k, CONV, "title", "Fix the build");
    expect(await decryptField(ring(k), CONV, "title", t)).toBe("Fix the build");
    expect(await reason(decryptField(ring(k), CONV, "meta", t))).toBe("decrypt_failed");
    expect(await reason(decryptField(ring(k), "other-chat", "title", t))).toBe("decrypt_failed");
  });

  it("refuses malformed envelopes", async () => {
    const k = await generateChatKey();
    expect(await reason(decryptMessage(ring(k), CONV, MSG, { v: 2 } as never))).toBe("bad_envelope");
    expect(await reason(decryptMessage(ring(k), CONV, MSG, { v: 1, kid: k.kid, n: "short", c: "AAAA", t: 1 }))).toBe("bad_envelope");
  });
});

describe("the chat key", () => {
  it("the same bytes and id give the same commitment; different bytes or id don't", async () => {
    const raw = new Uint8Array(32).fill(1);
    const a = await chatKeyFromRaw("k_aaaaaaaaaaaa", raw);
    expect((await chatKeyFromRaw("k_aaaaaaaaaaaa", raw)).commit).toBe(a.commit);
    expect((await chatKeyFromRaw("k_bbbbbbbbbbbb", raw)).commit).not.toBe(a.commit);
    expect((await chatKeyFromRaw("k_aaaaaaaaaaaa", new Uint8Array(32).fill(2))).commit).not.toBe(a.commit);
  });
});

describe("device wraps (ECDH P-256 + HKDF + AES-GCM)", () => {
  it("only the addressed device opens it, as that device id", async () => {
    const k = await generateChatKey();
    const dev = await generateDeviceKeyPair();
    const other = await generateDeviceKeyPair();
    const w = await wrapForDevice(k, "d_device0001", dev.publicKey);
    const back = await unwrapForDevice(w, "d_device0001", dev);
    expect(back.commit).toBe(k.commit);
    expect(Buffer.from(back.raw).equals(Buffer.from(k.raw))).toBe(true);
    expect(await reason(unwrapForDevice(w, "d_device0001", other))).toBe("decrypt_failed");
    expect(await reason(unwrapForDevice(w, "d_device0002", dev))).toBe("decrypt_failed");
  });

  it("the device's private key can't be exported", async () => {
    const dev = await generateDeviceKeyPair();
    expect(dev.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("pkcs8", dev.privateKey)).rejects.toThrow();
  });

  it("anyone with the public key can wrap a key: the commitment is what tells a substitute", async () => {
    const real = await generateChatKey();
    const dev = await generateDeviceKeyPair();
    const forged = await chatKeyFromRaw(real.kid, new Uint8Array(32).fill(9));
    const w = await wrapForDevice(forged, "d_device0001", dev.publicKey);
    const opened = await unwrapForDevice(w, "d_device0001", dev);
    expect(opened.commit).not.toBe(real.commit);
  });
});

describe("recovery code", () => {
  it("160 random bits as groups of four; opens the key for that account only", async () => {
    const code = generateRecoveryCode();
    expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
    const k = await generateChatKey();
    const w = await wrapForRecovery(k, code, "user-1");
    expect((await unwrapWithRecovery(w, code.toLowerCase().replace(/-/g, " "), "user-1")).commit).toBe(k.commit);
    expect(await reason(unwrapWithRecovery(w, code, "user-2"))).toBe("bad_recovery_code");
    expect(await reason(unwrapWithRecovery(w, generateRecoveryCode(), "user-1"))).toBe("bad_recovery_code");
    expect(await reason(unwrapWithRecovery(w, "not a code", "user-1"))).toBe("bad_recovery_code");
  });
});

describe("endorsements, certificates, off proofs, safety codes", () => {
  it("a rotation is vouched for by the old key, and nothing else", async () => {
    const k1 = await generateChatKey();
    const k2 = await generateChatKey();
    const mac = await endorseKey(k1, k2);
    expect(await verifyEndorsement(k1, k2, mac)).toBe(true);
    expect(await verifyEndorsement(k1, { kid: k2.kid, commit: k1.commit }, mac)).toBe(false);
    expect(await verifyEndorsement(await generateChatKey(), k2, mac)).toBe(false);
  });

  it("a device certificate covers its id and public key", async () => {
    const k = await generateChatKey();
    const dev = await generateDeviceKeyPair();
    const cert = await certifyDevice(k, "d_device0001", dev.publicKey);
    expect(await verifyDeviceCert(k, "d_device0001", dev.publicKey, cert)).toBe(true);
    expect(await verifyDeviceCert(k, "d_device0001", (await generateDeviceKeyPair()).publicKey, cert)).toBe(false);
  });

  it("an off proof is per key", async () => {
    const k = await generateChatKey();
    const p = await offProof(k);
    expect(await verifyOffProof(k, p)).toBe(true);
    expect(await verifyOffProof(await generateChatKey(), p)).toBe(false);
    expect(await verifyOffProof(k, "x".repeat(43))).toBe(false);
  });

  it("the safety code changes if the portal swaps the device key or the chat key", async () => {
    const k = await generateChatKey();
    const dev = await generateDeviceKeyPair();
    const code = await safetyCode(dev.publicKey, k.kid, k.commit);
    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(await safetyCode(dev.publicKey, k.kid, k.commit)).toBe(code);
    expect(await safetyCode((await generateDeviceKeyPair()).publicKey, k.kid, k.commit)).not.toBe(code);
    expect(await safetyCode(dev.publicKey, k.kid, (await generateChatKey()).commit)).not.toBe(code);
  });
});
