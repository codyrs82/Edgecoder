// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/*
 * The short code both screens show when the user allows a nearby device for Bluetooth offline help
 * (ble-offline-consent.ts), so they can check it's the right device, like Bluetooth pairing.
 *
 * Derived from both devices' seal keys (ble-seal.ts), so each side computes the same code:
 *   k1, k2 = the two 32-byte X25519 public keys, sorted bytewise (order-independent)
 *   h      = SHA-256("edgecoder-ble-pair-v1" || k1 || k2)
 *   code   = (h[0..4] as a big-endian uint32) mod 1_000_000, 6 digits zero-padded, shown "123 456"
 *
 * The iOS app has the same function (BLEPairCode in OfflineLedger.swift); both are checked against
 * tests/security/fixtures/ble-pair-code-vectors.json.
 */

import { createHash } from "node:crypto";
import { parseSealKey } from "./ble-seal.js";

export const BLE_PAIR_CODE_DOMAIN = "edgecoder-ble-pair-v1";

/** The pairing code for two raw 32-byte seal keys ("123 456"). */
export function blePairCodeRaw(a: Buffer, b: Buffer): string {
  const [k1, k2] = Buffer.compare(a, b) <= 0 ? [a, b] : [b, a];
  const h = createHash("sha256").update(BLE_PAIR_CODE_DOMAIN, "utf8").update(k1).update(k2).digest();
  const digits = String(h.readUInt32BE(0) % 1_000_000).padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

/** The pairing code for two base64 seal keys, or null when either isn't one. */
export function blePairCode(ownSealKey: unknown, peerSealKey: unknown): string | null {
  const a = parseSealKey(ownSealKey);
  const b = parseSealKey(peerSealKey);
  return a && b ? blePairCodeRaw(a, b) : null;
}
