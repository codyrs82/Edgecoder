import * as nodeCrypto from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Post-quantum device wraps for end-to-end encrypted chats (docs/chat-e2e.md, "Post-quantum device
// wraps"; docs/security/post-quantum.md Phase 2): `v: 2` = P-256 ECDH + ML-KEM-768, both shared
// secrets through HKDF-SHA256 with a transcript of every public value as the salt, AES-256-GCM.
//
// The iPhone (CryptoKit, iOS 26+) is the client that makes and opens them
// (ios/.../Chat/ChatE2ECrypto.swift). This file is the independent reference: node:crypto on Node
// 24.7+ (ML-KEM), so it skips on Node 22. It checks the shared vectors
// (tests/security/fixtures/chat-e2e-v2-vectors.json): a wrap made here, which ChatE2EV2WrapTests.swift
// opens, and a wrap the iPhone made (`ios`), which this test opens. WRITE_CHAT_E2E_V2_VECTORS=1
// writes a new `node` vector (keeps `ios`).

const HAS_MLKEM = typeof (nodeCrypto as { encapsulate?: unknown }).encapsulate === "function";
const FIXTURE = new URL("./fixtures/chat-e2e-v2-vectors.json", import.meta.url);
const LABEL1 = "edgecoder-chat-e2e/v1";
const LABEL2 = "edgecoder-chat-e2e/v2";

const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const fromB64u = (s: string) => Buffer.from(s, "base64url");

interface WrapV2 { v: 2; kid: string; epk: string; kct: string; n: string; c: string }
interface Device { deviceId: string; p256Private: string; publicKey: string; kemSeed: string; kemPublicKey: string }

const info = (deviceId: string, kid: string) => `${LABEL2}:device-wrap:${deviceId}:${kid}`;

/** The combiner: HKDF-SHA256(ss_kem ‖ ss_ecdh, salt = SHA-256(label ‖ epk ‖ device P-256 ‖ kct ‖ device ML-KEM), info). */
function kek(ssKem: Buffer, ssEcdh: Buffer, epk: Buffer, devicePub: Buffer, kct: Buffer, kemPub: Buffer, deviceId: string, kid: string): Buffer {
  const transcript = nodeCrypto.createHash("sha256").update(`${LABEL2}:device-wrap-transcript`).update(epk).update(devicePub).update(kct).update(kemPub).digest();
  return Buffer.from(nodeCrypto.hkdfSync("sha256", Buffer.concat([ssKem, ssEcdh]), transcript, info(deviceId, kid), 32));
}

function kemPublic(b64: string): nodeCrypto.KeyObject {
  return nodeCrypto.createPublicKey({ key: fromB64u(b64), format: "raw-public", asymmetricKeyType: "ml-kem-768" } as never);
}
function kemPrivate(seedB64: string): nodeCrypto.KeyObject {
  return nodeCrypto.createPrivateKey({ key: fromB64u(seedB64), format: "raw-seed", asymmetricKeyType: "ml-kem-768" } as never);
}

function wrapV2(raw: Buffer, kid: string, d: { deviceId: string; publicKey: string; kemPublicKey: string }): WrapV2 {
  const eph = nodeCrypto.createECDH("prime256v1");
  const epk = eph.generateKeys();
  const ssEcdh = eph.computeSecret(fromB64u(d.publicKey));
  const { sharedKey, ciphertext } = (nodeCrypto as unknown as { encapsulate(k: nodeCrypto.KeyObject): { sharedKey: Buffer; ciphertext: Buffer } }).encapsulate(kemPublic(d.kemPublicKey));
  const k = kek(sharedKey, ssEcdh, epk, fromB64u(d.publicKey), ciphertext, fromB64u(d.kemPublicKey), d.deviceId, kid);
  const iv = nodeCrypto.randomBytes(12);
  const c = nodeCrypto.createCipheriv("aes-256-gcm", k, iv);
  c.setAAD(Buffer.from(info(d.deviceId, kid)));
  const ct = Buffer.concat([c.update(raw), c.final(), c.getAuthTag()]);
  return { v: 2, kid, epk: b64u(epk), kct: b64u(ciphertext), n: b64u(iv), c: b64u(ct) };
}

function unwrapV2(w: WrapV2, d: Device): Buffer {
  if (w.v !== 2) throw new Error("bad_envelope");
  const ecdh = nodeCrypto.createECDH("prime256v1");
  ecdh.setPrivateKey(fromB64u(d.p256Private));
  const epk = fromB64u(w.epk);
  const kct = fromB64u(w.kct);
  if (epk.length !== 65 || kct.length !== 1088) throw new Error("bad_envelope");
  const ssEcdh = ecdh.computeSecret(epk);
  const ssKem = (nodeCrypto as unknown as { decapsulate(k: nodeCrypto.KeyObject, ct: Buffer): Buffer }).decapsulate(kemPrivate(d.kemSeed), kct);
  const k = kek(ssKem, ssEcdh, epk, fromB64u(d.publicKey), kct, fromB64u(d.kemPublicKey), d.deviceId, w.kid);
  const ct = fromB64u(w.c);
  const dc = nodeCrypto.createDecipheriv("aes-256-gcm", k, fromB64u(w.n));
  dc.setAAD(Buffer.from(info(d.deviceId, w.kid)));
  dc.setAuthTag(ct.subarray(ct.length - 16));
  return Buffer.concat([dc.update(ct.subarray(0, ct.length - 16)), dc.final()]);
}

const commitOf = (raw: Buffer, kid: string) => b64u(Buffer.from(nodeCrypto.hkdfSync("sha256", raw, Buffer.alloc(32), `${LABEL1}:key-commit:${kid}`, 32)));

function newDevice(deviceId: string): Device {
  const ecdh = nodeCrypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const { privateKey, publicKey } = nodeCrypto.generateKeyPairSync("ml-kem-768" as never);
  return {
    deviceId,
    p256Private: b64u(ecdh.getPrivateKey()),
    publicKey: b64u(ecdh.getPublicKey()),
    kemSeed: b64u((privateKey as nodeCrypto.KeyObject).export({ format: "raw-seed" } as never) as Buffer),
    kemPublicKey: b64u((publicKey as nodeCrypto.KeyObject).export({ format: "raw-public" } as never) as Buffer),
  };
}

interface Vectors {
  device: Device;
  key: { kid: string; raw: string; commit: string };
  node: WrapV2;
  /** Made by the iPhone's ChatE2ECrypto.wrapForDeviceV2 (ChatE2EV2WrapTests prints it) for the same device. */
  ios?: WrapV2;
}

describe.skipIf(!HAS_MLKEM)("chat E2E v2 device wraps (P-256 + ML-KEM-768), Node reference", () => {
  if (HAS_MLKEM && process.env.WRITE_CHAT_E2E_V2_VECTORS === "1") {
    const old: Partial<Vectors> = existsSync(FIXTURE) ? JSON.parse(readFileSync(FIXTURE, "utf8")) : {};
    const device = old.device ?? newDevice("d_pqvector0001");
    const raw = old.key ? fromB64u(old.key.raw) : nodeCrypto.randomBytes(32);
    const kid = old.key?.kid ?? "kq_vector0001";
    const v: Vectors = { device, key: { kid, raw: b64u(raw), commit: commitOf(raw, kid) }, node: wrapV2(raw, kid, device), ...(old.ios ? { ios: old.ios } : {}) };
    writeFileSync(FIXTURE, JSON.stringify(v, null, 2) + "\n");
  }
  const vectors: Vectors = JSON.parse(readFileSync(FIXTURE, "utf8"));

  it("the sizes the portal's schema expects (src/portal/chat-e2e.ts)", () => {
    expect(vectors.device.kemPublicKey).toHaveLength(1579);
    expect(vectors.node.kct).toHaveLength(1451);
    expect(vectors.node.epk).toHaveLength(87);
    expect(vectors.node.c).toHaveLength(64);
  });

  it("opens the shared vector and gets the key its commitment names", () => {
    const raw = unwrapV2(vectors.node, vectors.device);
    expect(b64u(raw)).toBe(vectors.key.raw);
    expect(commitOf(raw, vectors.key.kid)).toBe(vectors.key.commit);
  });

  it.skipIf(!vectors.ios)("opens the wrap the iPhone (CryptoKit) made", () => {
    expect(b64u(unwrapV2(vectors.ios!, vectors.device))).toBe(vectors.key.raw);
  });

  it("round trip; any change to either ciphertext, the ephemeral key, the device or the key id fails", () => {
    const d = newDevice("d_pqroundtrip1");
    const raw = nodeCrypto.randomBytes(32);
    const w = wrapV2(raw, "kq_roundtrip01", d);
    expect(unwrapV2(w, d).equals(raw)).toBe(true);
    const flip = (s: string, at = 10) => { const b = fromB64u(s); b[at] ^= 1; return b64u(b); };
    expect(() => unwrapV2({ ...w, kct: flip(w.kct) }, d)).toThrow(); // ML-KEM implicit rejection: another secret
    expect(() => unwrapV2({ ...w, c: flip(w.c) }, d)).toThrow();
    expect(() => unwrapV2({ ...w, epk: newDevice("x").publicKey }, d)).toThrow();
    expect(() => unwrapV2({ ...w, kid: "kq_otherkey001" }, d)).toThrow();
    expect(() => unwrapV2(w, { ...d, deviceId: "d_otherdevice1" })).toThrow();
    // Another device's ML-KEM key with the right P-256 key: fails (both halves are needed).
    const other = newDevice("d_pqroundtrip1");
    expect(() => unwrapV2(w, { ...d, kemSeed: other.kemSeed, kemPublicKey: other.kemPublicKey })).toThrow();
    expect(() => unwrapV2(w, { ...d, p256Private: other.p256Private })).toThrow();
  });
});
