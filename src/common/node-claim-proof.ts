// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Proof that a request to move a machine's hosting agent (portal POST /nodes/claim) comes from that
 * machine: an Ed25519 signature, with the machine's own key (~/.edgecoder/machine-key.json, made and
 * used only by the desktop's local IDE server), over a portal-issued nonce bound to the node, the
 * account it moves to, and an expiry. The portal pins the public key on the enrollment.
 *
 * Not the registration token: every coordinator the agent registers with receives that token, so it
 * cannot prove the machine to the portal (security audit B1, 2026-12-03).
 */
import { createPublicKey, sign, verify } from "node:crypto";

export const NODE_CLAIM_AUDIENCE = "edgecoder-portal:nodes/claim";

export interface NodeClaimChallenge {
  nodeId: string;
  /** The portal user id the machine moves to (or stays with). */
  accountId: string;
  nonce: string;
  expiresAtMs: number;
}

/** The exact bytes signed: audience, node, account, nonce, expiry, one per line. */
export function nodeClaimMessage(c: NodeClaimChallenge): string {
  return `${NODE_CLAIM_AUDIENCE}\n${c.nodeId}\n${c.accountId}\n${c.nonce}\n${c.expiresAtMs}`;
}

export function signNodeClaim(c: NodeClaimChallenge, privateKeyPem: string): string {
  return sign(null, Buffer.from(nodeClaimMessage(c), "utf8"), privateKeyPem).toString("base64");
}

/** The key as canonical SPKI PEM when it is an Ed25519 public key, else null. */
export function normalizeMachinePublicKey(pem: string): string | null {
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== "ed25519") return null;
    return key.export({ type: "spki", format: "pem" }).toString();
  } catch {
    return null;
  }
}

export function verifyNodeClaim(c: NodeClaimChallenge, signatureB64: string, publicKeyPem: string): boolean {
  const key = normalizeMachinePublicKey(publicKeyPem);
  if (!key || typeof signatureB64 !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(signatureB64)) return false;
  try {
    return verify(null, Buffer.from(nodeClaimMessage(c), "utf8"), key, Buffer.from(signatureB64, "base64"));
  } catch {
    return false;
  }
}
