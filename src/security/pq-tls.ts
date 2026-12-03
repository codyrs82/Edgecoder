// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/*
 * Post-quantum (hybrid) TLS key exchange for every TLS connection this process makes or accepts
 * (docs/security/post-quantum.md, Phase 1).
 *
 * X25519MLKEM768 (draft-ietf-tls-ecdhe-mlkem, codepoint 0x11EC) combines X25519 with ML-KEM-768
 * (FIPS 203): a session recorded today stays secret unless BOTH are broken, so traffic captured now
 * can't be decrypted later by a quantum computer ("harvest now, decrypt later").
 *
 * Node has no per-process "groups" switch other than tls.DEFAULT_ECDH_CURVE, which every
 * tls.connect / tls.createServer uses when the caller passes no `ecdhCurve`: node:https, the
 * built-in fetch, and the undici package (`request`, `Agent`) all go through it. So one call at
 * process start covers agents -> coordinators, portal -> coordinators, coordinator -> peers, LND,
 * the web tool's fetches and any TLS listener.
 *
 * The groups, in order: X25519MLKEM768 then X25519 (both get a key share in the ClientHello, so a
 * server without ML-KEM costs no extra round trip), then P-256 and P-384 for older servers.
 * Runtimes whose OpenSSL can't parse that list (OpenSSL < 3.5, e.g. Node 20 or Node 22 before its
 * OpenSSL 3.5 update) keep Node's default: nothing fails, the connection is simply classical.
 *
 * EDGECODER_TLS_GROUPS overrides the list ("auto" keeps Node's default), for an operator who needs
 * to work around a middlebox that drops large ClientHellos.
 */
import tls from "node:tls";

/** Hybrid ML-KEM first, then classical. `*` = send a key share for this group in the ClientHello. */
export const PQ_TLS_GROUPS = "*X25519MLKEM768:*X25519:P-256:P-384";

/** The group names Node had before this module ran (Node's own default is "auto"). */
const NODE_DEFAULT = tls.DEFAULT_ECDH_CURVE;

export type PqTlsStatus =
  | { applied: true; groups: string; hybrid: boolean; source: "default" | "env" }
  | { applied: false; reason: "unsupported" | "overridden" | "disabled" | "invalid_env"; groups: string };

let status: PqTlsStatus | null = null;

/** True when this runtime's OpenSSL accepts the groups list (a throwaway context, no I/O). */
export function tlsGroupsSupported(groups: string): boolean {
  try {
    tls.createSecureContext({ ecdhCurve: groups });
    return true;
  } catch {
    return false;
  }
}

/** True when this runtime can negotiate X25519MLKEM768 (OpenSSL 3.5 or later). */
export function hybridPqTlsSupported(): boolean {
  return tlsGroupsSupported("X25519MLKEM768");
}

/**
 * Sets tls.DEFAULT_ECDH_CURVE to PQ_TLS_GROUPS when the runtime supports it. Idempotent; never
 * throws. Leaves a value someone else set (not Node's default) alone.
 */
export function applyPqTlsDefaults(env: NodeJS.ProcessEnv = process.env): PqTlsStatus {
  if (status) return status;
  const fromEnv = env.EDGECODER_TLS_GROUPS?.trim();
  if (fromEnv) {
    if (fromEnv.toLowerCase() === "auto") return (status = { applied: false, reason: "disabled", groups: tls.DEFAULT_ECDH_CURVE });
    if (!tlsGroupsSupported(fromEnv)) return (status = { applied: false, reason: "invalid_env", groups: tls.DEFAULT_ECDH_CURVE });
    tls.DEFAULT_ECDH_CURVE = fromEnv;
    return (status = { applied: true, groups: fromEnv, hybrid: /MLKEM/i.test(fromEnv), source: "env" });
  }
  if (tls.DEFAULT_ECDH_CURVE !== NODE_DEFAULT || NODE_DEFAULT !== "auto") {
    return (status = { applied: false, reason: "overridden", groups: tls.DEFAULT_ECDH_CURVE });
  }
  if (!tlsGroupsSupported(PQ_TLS_GROUPS)) return (status = { applied: false, reason: "unsupported", groups: tls.DEFAULT_ECDH_CURVE });
  tls.DEFAULT_ECDH_CURVE = PQ_TLS_GROUPS;
  return (status = { applied: true, groups: PQ_TLS_GROUPS, hybrid: true, source: "default" });
}

/** What applyPqTlsDefaults did in this process (null before it ran), for health and diagnostics. */
export function pqTlsStatus(): PqTlsStatus | null {
  return status;
}

/** Tests only: forget the cached result and restore Node's default. */
export function resetPqTlsForTests(): void {
  status = null;
  tls.DEFAULT_ECDH_CURVE = NODE_DEFAULT;
}
