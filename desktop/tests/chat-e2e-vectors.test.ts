// Shared test vectors for end-to-end encrypted chats (docs/chat-e2e.md): made here from the desktop's
// chat-e2e-crypto.ts and checked by the iPhone app's CryptoKit port too
// (ios/EdgeCoderIOS/EdgeCoderIOSTests/ChatE2EVectorsTests.swift). This test checks that the checked-in
// fixture still opens with the TypeScript code, so a change to the wire format fails on both sides.
// Regenerate (only when the format changes on purpose, with E2E_VERSION bumped):
//   WRITE_CHAT_E2E_VECTORS=1 npx vitest run desktop/tests/chat-e2e-vectors.test.ts
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  b64u, certifyDevice, chatKeyFromRaw, decryptField, decryptMessage, encryptField, encryptMessage, endorseKey, fromB64u,
  offProof, randomBytes, safetyCode, unwrapForDevice, unwrapWithPasskey, unwrapWithRecovery, verifyDeviceCert, verifyEndorsement,
  verifyOffProof, wrapForDevice, wrapForPasskey, wrapForRecovery, type DeviceKeyPair, type DeviceWrap, type Envelope, type PasskeyWrap,
} from "../src/lib/chat-e2e-crypto";

const FIXTURE = new URL("../../tests/security/fixtures/chat-e2e-vectors.json", import.meta.url);
/** What the iPhone seals for upload (made by ChatE2EUploadVectorsTests.swift from ChatE2ECrypto.swift). */
const IOS_FIXTURE = new URL("../../tests/security/fixtures/chat-e2e-ios-vectors.json", import.meta.url);

interface IosVectors {
  messages: Array<{ messageId: string; role: string; updatedAtMs: number; content: string; notice?: string; envelope: Envelope }>;
  title: { value: string; envelope: Envelope };
  meta: { value: Record<string, unknown>; envelope: Envelope };
  recovery: { code: string; wraps: Envelope[] };
  rotation: { kid: string; raw: string; commit: string; endorsement: string; deviceWrap: DeviceWrap; deviceCert: string };
  offProof: string;
}

interface Vectors {
  note: string;
  userId: string;
  conversationId: string;
  key: { kid: string; raw: string; commit: string };
  nextKey: { kid: string; raw: string; commit: string; endorsement: string };
  offProof: string;
  message: { messageId: string; role: string; updatedAtMs: number; content: string; extra: Record<string, unknown>; envelope: Envelope };
  title: { value: string; envelope: Envelope };
  meta: { value: Record<string, unknown>; envelope: Envelope };
  device: { deviceId: string; privateKey: string; publicKey: string; wrap: DeviceWrap; cert: string; safetyCode: string };
  recovery: { code: string; wrap: Envelope };
  passkey: { credentialId: string; prf: string; salt: string; wrap: PasskeyWrap; otherPrf: string };
}

async function deviceFromFixture(d: Vectors["device"]): Promise<DeviceKeyPair> {
  const pub = fromB64u(d.publicKey);
  const jwk = { kty: "EC", crv: "P-256", d: d.privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) };
  const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  return { privateKey, publicKey: d.publicKey };
}

async function generate(): Promise<Vectors> {
  const userId = "u_vectors_0001";
  const conversationId = "0b6f6c2e-6a1e-4d55-9b1e-1f7f0f9c0a11";
  const key = await chatKeyFromRaw("k_vectorkey0001", randomBytes(32));
  const next = await chatKeyFromRaw("k_vectorkey0002", randomBytes(32));
  const message = {
    messageId: "m-00000001", role: "assistant", updatedAtMs: 1_700_000_000_123,
    content: "The build passes now. ✓ ünïcödé", extra: { toolEvents: [{ type: "tool_call", tool: "run_shell", command: "npm test" }], usage: { cSats: 3 } },
  };
  const ecdh = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", ecdh.privateKey);
  const publicKey = b64u(new Uint8Array(await crypto.subtle.exportKey("raw", ecdh.publicKey)));
  const deviceId = "d_vectordevice01";
  const code = "0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ";
  const credentialId = b64u(randomBytes(20));
  const prf = randomBytes(32);
  const salt = randomBytes(32);
  const title = "Fix the flaky test";
  const meta = { projectRoot: "/Users/me/project", permissionMode: "ask" };
  return {
    note: "Made by desktop/tests/chat-e2e-vectors.test.ts from desktop/src/lib/chat-e2e-crypto.ts; checked by ChatE2EVectorsTests.swift. Test keys only.",
    userId, conversationId,
    key: { kid: key.kid, raw: b64u(key.raw), commit: key.commit },
    nextKey: { kid: next.kid, raw: b64u(next.raw), commit: next.commit, endorsement: await endorseKey(key, next) },
    offProof: await offProof(key),
    message: { ...message, envelope: await encryptMessage(key, conversationId, message) },
    title: { value: title, envelope: await encryptField(key, conversationId, "title", title) },
    meta: { value: meta, envelope: await encryptField(key, conversationId, "meta", meta) },
    device: {
      deviceId, privateKey: jwk.d!, publicKey,
      wrap: await wrapForDevice(key, deviceId, publicKey),
      cert: await certifyDevice(key, deviceId, publicKey),
      safetyCode: await safetyCode(publicKey, key.kid, key.commit),
    },
    recovery: { code, wrap: await wrapForRecovery(key, code, userId) },
    passkey: { credentialId, prf: b64u(prf), salt: b64u(salt), wrap: await wrapForPasskey(key, prf, salt, credentialId, userId), otherPrf: b64u(randomBytes(32)) },
  };
}

describe("shared chat E2E vectors (desktop ↔ iOS)", () => {
  it("the checked-in fixture opens with the TypeScript implementation", async () => {
    if (process.env.WRITE_CHAT_E2E_VECTORS === "1") writeFileSync(FIXTURE, JSON.stringify(await generate(), null, 2) + "\n");
    const v = JSON.parse(readFileSync(FIXTURE, "utf8")) as Vectors;
    const key = await chatKeyFromRaw(v.key.kid, fromB64u(v.key.raw));
    expect(key.commit).toBe(v.key.commit);
    const next = await chatKeyFromRaw(v.nextKey.kid, fromB64u(v.nextKey.raw));
    expect(next.commit).toBe(v.nextKey.commit);
    expect(await endorseKey(key, next)).toBe(v.nextKey.endorsement);
    expect(await offProof(key)).toBe(v.offProof);
    const ring = (kid: string) => (kid === key.kid ? key : undefined);

    const m = await decryptMessage(ring, v.conversationId, v.message, v.message.envelope);
    expect(m).toEqual({ content: v.message.content, extra: v.message.extra, updatedAtMs: v.message.updatedAtMs });
    expect(await decryptField(ring, v.conversationId, "title", v.title.envelope)).toBe(v.title.value);
    expect(await decryptField(ring, v.conversationId, "meta", v.meta.envelope)).toEqual(v.meta.value);

    const device = await deviceFromFixture(v.device);
    expect((await unwrapForDevice(v.device.wrap, v.device.deviceId, device)).commit).toBe(v.key.commit);
    expect(await certifyDevice(key, v.device.deviceId, v.device.publicKey)).toBe(v.device.cert);
    expect(await safetyCode(v.device.publicKey, v.key.kid, v.key.commit)).toBe(v.device.safetyCode);

    expect((await unwrapWithRecovery(v.recovery.wrap, v.recovery.code, v.userId)).commit).toBe(v.key.commit);

    expect(v.passkey.wrap).toMatchObject({ v: 1, kid: v.key.kid, cid: v.passkey.credentialId, s: v.passkey.salt });
    expect((await unwrapWithPasskey(v.passkey.wrap, fromB64u(v.passkey.prf), v.userId)).commit).toBe(v.key.commit);
    await expect(unwrapWithPasskey(v.passkey.wrap, fromB64u(v.passkey.otherPrf), v.userId)).rejects.toThrow("bad_passkey");
  });

  it("what the iPhone seals for upload opens with the TypeScript implementation", async () => {
    const v = JSON.parse(readFileSync(FIXTURE, "utf8")) as Vectors;
    const ios = JSON.parse(readFileSync(IOS_FIXTURE, "utf8")) as IosVectors;
    const key = await chatKeyFromRaw(v.key.kid, fromB64u(v.key.raw));
    const ring = (kid: string) => (kid === key.kid ? key : undefined);

    expect(ios.messages.length).toBeGreaterThanOrEqual(2);
    for (const m of ios.messages) {
      expect(m.envelope).toMatchObject({ v: 1, kid: key.kid, t: m.updatedAtMs });
      const opened = await decryptMessage(ring, v.conversationId, m, m.envelope);
      expect(opened).toEqual({ content: m.content, extra: m.notice ? { notice: m.notice } : null, updatedAtMs: m.updatedAtMs });
      // Bound to its place like the desktop's own: another role or message doesn't open.
      await expect(decryptMessage(ring, v.conversationId, { ...m, role: m.role === "user" ? "assistant" : "user" }, m.envelope)).rejects.toThrow("decrypt_failed");
    }
    expect(ios.title.envelope).not.toHaveProperty("t");
    expect(await decryptField(ring, v.conversationId, "title", ios.title.envelope)).toBe(ios.title.value);
    expect(await decryptField(ring, v.conversationId, "meta", ios.meta.envelope)).toEqual(ios.meta.value);

    // A rotation made on the iPhone: the desktop trusts it through the endorsement and the wrap opens.
    const next = await chatKeyFromRaw(ios.rotation.kid, fromB64u(ios.rotation.raw));
    expect(next.commit).toBe(ios.rotation.commit);
    expect(await verifyEndorsement(key, { kid: next.kid, commit: next.commit }, ios.rotation.endorsement)).toBe(true);
    const device = await deviceFromFixture(v.device);
    expect((await unwrapForDevice(ios.rotation.deviceWrap, v.device.deviceId, device)).commit).toBe(next.commit);
    expect(await verifyDeviceCert(next, v.device.deviceId, v.device.publicKey, ios.rotation.deviceCert)).toBe(true);
    expect(await verifyOffProof(next, ios.offProof)).toBe(true);

    // The iPhone's recovery code (its own generator) opens every key it covers.
    expect(ios.recovery.code).toMatch(/^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/);
    expect((await unwrapWithRecovery(ios.recovery.wraps[0], ios.recovery.code, v.userId)).commit).toBe(key.commit);
    expect((await unwrapWithRecovery(ios.recovery.wraps[1], ios.recovery.code, v.userId)).commit).toBe(next.commit);
  });
});
