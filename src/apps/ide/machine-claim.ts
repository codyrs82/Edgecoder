// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The desktop's half of POST /nodes/claim (portal routes/node-transfer.ts): prove this computer to
 * the portal so its hosting agent follows the account signed in on it.
 *
 * Runs in the local IDE server, never the webview (security audit B1/B2, 2026-12-03):
 * - the machine key (Ed25519, ~/.edgecoder/machine-key.json, 0600) is made here and never sent;
 *   only signatures over the portal's challenge leave the computer;
 * - the registration token (network.json) goes only to the portal it was issued by, where it is
 *   used solely to pin the machine key under the owner's own session.
 * The webview hands over its session token and gets back the portal's answer (a new registration
 * token after a move, which it saves through the app as on enrollment).
 */
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { normalizeMachinePublicKey, signNodeClaim } from "../../common/node-claim-proof.js";

export interface MachineKey {
  publicKeyPem: string;
  privateKeyPem: string;
}

export function defaultEdgecoderDir(): string {
  return join(homedir(), ".edgecoder");
}

/** This computer's claim key: made once, kept private to the user. */
export function loadOrCreateMachineKey(dir = defaultEdgecoderDir()): MachineKey {
  const file = join(dir, "machine-key.json");
  if (existsSync(file)) {
    try {
      const k = JSON.parse(readFileSync(file, "utf8")) as Partial<MachineKey>;
      if (typeof k.privateKeyPem === "string" && typeof k.publicKeyPem === "string" && normalizeMachinePublicKey(k.publicKeyPem)) {
        return { publicKeyPem: k.publicKeyPem, privateKeyPem: k.privateKeyPem };
      }
    } catch {
      // Unreadable: replaced below (the owner's app re-pins a new key on its next claim).
    }
  }
  const pair = generateKeyPairSync("ed25519");
  const key: MachineKey = {
    publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
  };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(key, null, 2), { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // Windows: the user profile's ACL applies.
  }
  renameSync(tmp, file);
  return key;
}

type Enrollment = { nodeId: string; registrationToken: string; portalUrl: string };

function readEnrollment(dir: string): Enrollment | null {
  try {
    const e = JSON.parse(readFileSync(join(dir, "network.json"), "utf8")) as Partial<Enrollment>;
    if (typeof e.nodeId !== "string" || !/^[A-Za-z0-9_-]{3,64}$/.test(e.nodeId)) return null;
    if (typeof e.registrationToken !== "string" || !/^[A-Za-z0-9]{32,256}$/.test(e.registrationToken)) return null;
    if (typeof e.portalUrl !== "string" || !e.portalUrl.startsWith("https://")) return null;
    return { nodeId: e.nodeId, registrationToken: e.registrationToken, portalUrl: e.portalUrl };
  } catch {
    return null;
  }
}

const origin = (url: string): string | null => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

export interface ClaimInput {
  /** The portal the app is signed in to; must be the one the machine was enrolled with. */
  portal: string;
  sessionToken: string;
  machineName?: string;
  confirmMove?: boolean;
  edgecoderDir?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** The portal's answer: status 0 when nothing was sent or it could not be reached. */
export type ClaimResult = { status: number; body: Record<string, unknown> };

const pick = (b: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const k of ["ok", "state", "nodeId", "registrationToken", "ownershipLinked", "keyPinned", "error", "detail"]) if (k in b) out[k] = b[k];
  return out;
};

export async function claimMachine(input: ClaimInput): Promise<ClaimResult> {
  const dir = input.edgecoderDir ?? defaultEdgecoderDir();
  const enrollment = readEnrollment(dir);
  if (!enrollment || !input.sessionToken) return { status: 0, body: {} };
  const portal = origin(enrollment.portalUrl);
  // Never send the session or the token to any other portal than the one that enrolled this machine.
  if (!portal || origin(input.portal) !== portal) return { status: 0, body: { error: "portal_mismatch" } };
  const doFetch = input.fetch ?? fetch;
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${input.sessionToken}` };
  const timeout = input.timeoutMs ?? 15_000;
  const call = async (path: string, body: unknown): Promise<ClaimResult> => {
    const res = await doFetch(`${portal}${path}`, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout), redirect: "error" });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, body: json && typeof json === "object" ? json : {} };
  };
  try {
    const c = await call("/nodes/claim/challenge", { nodeId: enrollment.nodeId });
    if (c.status !== 200) return { status: c.status, body: pick(c.body) };
    const { nonce, accountId, expiresAtMs, nodeId } = c.body as { nonce?: unknown; accountId?: unknown; expiresAtMs?: unknown; nodeId?: unknown };
    if (nodeId !== enrollment.nodeId || typeof nonce !== "string" || typeof accountId !== "string" || typeof expiresAtMs !== "number") return { status: 0, body: {} };
    const key = loadOrCreateMachineKey(dir);
    const signature = signNodeClaim({ nodeId: enrollment.nodeId, accountId, nonce, expiresAtMs }, key.privateKeyPem);
    const r = await call("/nodes/claim", {
      nodeId: enrollment.nodeId,
      nonce,
      expiresAtMs,
      signature,
      // Used by the portal only when the signed-in account owns this machine: pins the key.
      machinePublicKey: key.publicKeyPem,
      registrationToken: enrollment.registrationToken,
      ...(input.machineName ? { machineName: input.machineName.slice(0, 80) } : {}),
      ...(input.confirmMove ? { confirmMove: true } : {})
    });
    return { status: r.status, body: pick(r.body) };
  } catch {
    return { status: 0, body: {} };
  }
}
