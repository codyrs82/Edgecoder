// Shared test vectors for web turns (docs/chat-e2e.md "Web turns"): the portal (Node, e2e-turn.ts)
// wraps a web turn's key to a device's P-256 key and seals the turn under it; the desktop
// (chat-e2e-crypto.ts unwrapWebTurnKey, keysFor) and the iPhone (ChatE2ECrypto.unwrapWebTurnKey,
// checked by ChatE2EWebTurnVectorsTests.swift with the same JSON) open it. This test checks that the
// checked-in fixture still opens with the TypeScript code, so a change to the format fails everywhere.
// Regenerate (only when the format changes on purpose):
//   WRITE_WEB_TURN_VECTORS=1 npx vitest run tests/security/chat-e2e-web-turn-vectors.test.ts
import { createECDH } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sealTurnMessage, webTurnKeyFrom, webTurnWrapInfo, type WebTurnDeviceWrap } from "../../src/portal/cloud-workspaces/e2e-turn.js";
import { decryptMessage, keysFor, unwrapWebTurnKey, type DeviceKeyPair, type Envelope } from "../../desktop/src/lib/chat-e2e-crypto.js";

const FIXTURE = new URL("./fixtures/chat-e2e-web-turn-vectors.json", import.meta.url);

interface Vectors {
  note: string;
  conversationId: string;
  device: { deviceId: string; privateKey: string; publicKey: string };
  turnKid: string;
  turnRaw: string;
  wrap: WebTurnDeviceWrap;
  message: { messageId: string; role: string; updatedAtMs: number; content: string; envelope: Envelope };
}

function make(): Vectors {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.alloc(32, 0x2a));
  const publicKey = ecdh.getPublicKey().toString("base64url");
  const deviceId = "d_vectordevice01";
  const conversationId = "3f2a1c9e-1111-4222-8333-444455556666";
  const turnKid = "w_AAECAwQFBgcICQoL";
  const turnRaw = Buffer.alloc(32, 0x11).toString("base64url");
  const key = webTurnKeyFrom(turnKid, turnRaw, conversationId, [{ deviceId, publicKey }])!;
  const message = { messageId: "web-6b0c1d2e-0000-4000-8000-000000000001", role: "user", updatedAtMs: 1765200000123, content: "Add a README ✓" };
  const envelope = sealTurnMessage(key, conversationId, { ...message, extra: { via: "web" } }) as unknown as Envelope;
  return {
    note: "Web turn vectors (docs/chat-e2e.md \"Web turns\"); made by tests/security/chat-e2e-web-turn-vectors.test.ts, checked by ChatE2EWebTurnVectorsTests.swift.",
    conversationId,
    device: { deviceId, privateKey: Buffer.alloc(32, 0x2a).toString("base64url"), publicKey },
    turnKid,
    turnRaw,
    wrap: key.deviceWraps![deviceId],
    message: { ...message, envelope },
  };
}

/** The fixture's device key as WebCrypto holds it (non-extractable, as on the desktop). */
async function deviceFrom(v: Vectors): Promise<DeviceKeyPair> {
  const pub = Buffer.from(v.device.publicKey, "base64url");
  const jwk = { kty: "EC", crv: "P-256", d: v.device.privateKey, x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33).toString("base64url") };
  const privateKey = await globalThis.crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  return { privateKey, publicKey: v.device.publicKey };
}

describe("web turn vectors (docs/chat-e2e.md \"Web turns\")", () => {
  if (process.env.WRITE_WEB_TURN_VECTORS === "1") writeFileSync(FIXTURE, `${JSON.stringify(make(), null, 2)}\n`);
  const v = JSON.parse(readFileSync(FIXTURE, "utf8")) as Vectors;

  it("the portal's wrap opens on the desktop to the web's key, and the turn opens with it", async () => {
    const device = await deviceFrom(v);
    const turn = await unwrapWebTurnKey(v.conversationId, v.turnKid, v.wrap, v.device.deviceId, device);
    expect(Buffer.from(turn.raw).toString("base64url")).toBe(v.turnRaw);
    const env = v.message.envelope;
    const keys = await keysFor(() => undefined, v.conversationId, env, undefined, "user", { deviceId: v.device.deviceId, device });
    const opened = await decryptMessage(keys, v.conversationId, v.message, env);
    expect(opened).toMatchObject({ content: v.message.content, extra: { via: "web" }, updatedAtMs: v.message.updatedAtMs });
  });

  it("bound to its conversation, device and turn key id; no device key, no key", async () => {
    const device = await deviceFrom(v);
    await expect(unwrapWebTurnKey("another-conversation", v.turnKid, v.wrap, v.device.deviceId, device)).rejects.toThrow();
    await expect(unwrapWebTurnKey(v.conversationId, v.turnKid, v.wrap, "d_anotherdevice1", device)).rejects.toThrow();
    await expect(unwrapWebTurnKey(v.conversationId, "w_AAECAwQFBgcICQoM", v.wrap, v.device.deviceId, device)).rejects.toThrow();
    await expect(keysFor(() => undefined, v.conversationId, v.message.envelope, undefined, "user")).rejects.toThrow();
    expect(webTurnWrapInfo(v.conversationId, v.device.deviceId, v.turnKid)).toBe(`edgecoder-chat-e2e/v1:web-turn-wrap:${v.conversationId}:${v.device.deviceId}:${v.turnKid}`);
  });

  it("the portal never wraps to a malformed device key and refuses a turn no device could open", () => {
    expect(webTurnKeyFrom(v.turnKid, v.turnRaw, v.conversationId, [{ deviceId: "d_vectordevice01", publicKey: "A".repeat(87) }])).toBeNull();
    expect(webTurnKeyFrom(v.turnKid, v.turnRaw, v.conversationId, [])).toBeNull();
    expect(webTurnKeyFrom("t_AAECAwQFBgcICQoL", v.turnRaw, v.conversationId, [v.device])).toBeNull();
    expect(webTurnKeyFrom(v.turnKid, "short", v.conversationId, [v.device])).toBeNull();
  });
});
