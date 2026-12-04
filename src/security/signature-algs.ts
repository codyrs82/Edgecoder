// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/*
 * Crypto agility for our signatures (docs/security/post-quantum.md).
 *
 * Every signature we make is crypto.sign(null, data, key): the algorithm comes from the key itself
 * (its SPKI / PKCS#8 OID), not from the message, so an attacker can't pick it. What each verifier
 * still decides is WHICH key types it trusts. They all ask here, so adding ML-DSA-65 (or a hybrid
 * Ed25519 + ML-DSA-65 pair, Phase 3) is one change to this list plus the keys, with no flag day.
 */
import type { KeyObject } from "node:crypto";

/** Key types accepted for long-lived EdgeCoder signing keys today. */
export const SIGNATURE_KEY_TYPES: readonly string[] = ["ed25519"];

/** Post-quantum key types to add once every verifier runs on Node 24.6+ (Phase 3; not accepted yet). */
export const PLANNED_PQ_SIGNATURE_KEY_TYPES: readonly string[] = ["ml-dsa-65"];

/** True when `key` is of a type our verifiers accept (`allowed` defaults to SIGNATURE_KEY_TYPES). */
export function isSupportedSignatureKey(key: Pick<KeyObject, "asymmetricKeyType">, allowed: readonly string[] = SIGNATURE_KEY_TYPES): boolean {
  return typeof key.asymmetricKeyType === "string" && allowed.includes(key.asymmetricKeyType);
}
