// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/*
 * Pairing codes (edgecoder-ble-pair v2): when the user allows a nearby device for Bluetooth offline
 * help (ble-offline-consent.ts), both screens show the same 6-digit code so they can check it's the
 * right device, as in Bluetooth numeric comparison. A code from the two public keys alone could be
 * ground offline (try keys until one gives the same code), so each pairing mixes in fresh nonces
 * behind a commitment: an impostor gets one 1-in-a-million guess per attempt.
 *
 * A (requester, the device where Allow was tapped) and B (responder) exchange two sealed requests
 * (ble-seal.ts), so each step is bound to the claimed keys: only B can open them and only B can write
 * a reply that opens, and the static-static term proves A's key to B.
 *   1. A -> B  {edgecoderPair:2, step:"commit", pairId, name?}   B picks fresh 16-byte Nb, replies
 *              {cb}  with cb = SHA-256("edgecoder-ble-pair-commit-v1" || pkB || pkA || Nb)
 *   2. A -> B  {edgecoderPair:2, step:"reveal", pairId, na}      (A's fresh 16-byte Na)
 *              B replies {nb}; A checks cb, a mismatch aborts.
 *   code = uint32_be(SHA-256("edgecoder-ble-pair-v2" || k1 || k2 || Na || Nb)[0..4]) mod 1_000_000,
 *          k1 <= k2 the two 32-byte seal keys sorted bytewise, shown "123 456".
 * B's screen then shows "Allow <A>? Code 123 456"; each user confirms on their own device, and each
 * confirmed side pins the other's key. A session lasts 60 s; nonces and pair ids are never reused;
 * B takes at most 3 pairings a minute per device and 4 open at once.
 *
 * The iOS app implements the same (BLEPair in OfflineLedger.swift); both check
 * tests/security/fixtures/ble-pair-code-vectors.json. A device advertises `pair: 2` in its identity
 * when it speaks this; one that doesn't can still be allowed, without a code.
 */

import { createHash, randomBytes } from "node:crypto";
import type { BLETaskRequest, BLETaskResponse } from "../../common/types.js";
import { openBleResult, parseSealKey, sealBleTask, type SealKeyPair } from "./ble-seal.js";

export const BLE_PAIR_VERSION = 2;
export const BLE_PAIR_COMMIT_DOMAIN = "edgecoder-ble-pair-commit-v1";
export const BLE_PAIR_CODE_DOMAIN = "edgecoder-ble-pair-v2";
export const BLE_PAIR_TTL_MS = 60_000;
const NONCE_BYTES = 16;
const PAIR_ID_RE = /^[0-9a-f]{32}$/;

/** B's commitment to its nonce: SHA-256(domain || pkB || pkA || Nb). */
export function blePairCommit(responderKey: Buffer, requesterKey: Buffer, nb: Buffer): Buffer {
  return createHash("sha256").update(BLE_PAIR_COMMIT_DOMAIN, "utf8").update(responderKey).update(requesterKey).update(nb).digest();
}

/** The code both screens show ("123 456"), from both keys (either order) and both nonces. */
export function blePairCode(keyA: Buffer, keyB: Buffer, na: Buffer, nb: Buffer): string {
  const [k1, k2] = Buffer.compare(keyA, keyB) <= 0 ? [keyA, keyB] : [keyB, keyA];
  const h = createHash("sha256").update(BLE_PAIR_CODE_DOMAIN, "utf8").update(k1).update(k2).update(na).update(nb).digest();
  const digits = String(h.readUInt32BE(0) % 1_000_000).padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

export type BlePairStep = { step: "commit"; pairId: string; name?: string } | { step: "reveal"; pairId: string; na: Buffer };

/** A pairing step carried as a sealed request's task, or null when the task is anything else. */
export function parseBlePairTask(task: string): BlePairStep | null {
  if (!task.startsWith("{") || !task.includes("edgecoderPair")) return null;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(task) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (o?.edgecoderPair !== BLE_PAIR_VERSION || typeof o.pairId !== "string" || !PAIR_ID_RE.test(o.pairId)) return null;
  if (o.step === "commit") {
    // eslint-disable-next-line no-control-regex
    const name = typeof o.name === "string" ? o.name.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) : "";
    return { step: "commit", pairId: o.pairId, ...(name ? { name } : {}) };
  }
  if (o.step === "reveal" && typeof o.na === "string") {
    const na = Buffer.from(o.na, "base64");
    return na.length === NONCE_BYTES && na.toString("base64") === o.na ? { step: "reveal", pairId: o.pairId, na } : null;
  }
  return null;
}

export interface BlePairSession {
  pairId: string;
  /** outgoing: Allow tapped here; incoming: the other device asked. */
  role: "outgoing" | "incoming";
  /** The other device's agent id and seal key (the key each step was sealed to or proved). */
  agentId: string;
  sealKey: string;
  /** The name it sent (incoming only). */
  name?: string;
  code: string;
  expiresAtMs: number;
}

export type BlePairStartResult =
  | { ok: true; session: BlePairSession }
  | { ok: false; error: "unsupported" | "not_nearby" | "mismatch" | "rate_limited" | "failed"; detail?: string };

export interface BlePairingDeps {
  agentId: string;
  ownKey: SealKeyPair;
  /** This device's name as sent with a pairing ("Cody's Mac"); optional. */
  name?: () => string | undefined;
  transport?: {
    discoveredPeers(): Array<{ agentId: string; sealKey?: string; pair?: number }>;
    sendTaskRequest(peerId: string, request: BLETaskRequest): Promise<BLETaskResponse>;
  };
  now?: () => number;
  random?: (n: number) => Buffer;
  log?: (line: string) => void;
}

interface Incoming {
  pairId: string;
  agentId: string;
  key: Buffer;
  name?: string;
  nb: Buffer;
  code?: string;
  expiresAtMs: number;
}

export class BlePairing {
  private readonly now: () => number;
  private readonly random: (n: number) => Buffer;
  private readonly incoming = new Map<string, Incoming>();
  private readonly outgoing = new Map<string, BlePairSession>();
  /** Pair ids seen (either role), kept 10 minutes so none is used twice. */
  private readonly seenIds = new Map<string, number>();
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly deps: BlePairingDeps) {
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? randomBytes;
  }

  private sweep(t: number): void {
    for (const [id, s] of this.incoming) if (s.expiresAtMs <= t) this.incoming.delete(id);
    for (const [id, s] of this.outgoing) if (s.expiresAtMs <= t) this.outgoing.delete(id);
    for (const [id, until] of this.seenIds) if (until <= t) this.seenIds.delete(id);
  }

  private limited(key: string, t: number, max: number): boolean {
    const recent = (this.hits.get(key) ?? []).filter((x) => x > t - 60_000);
    if (recent.length >= max) {
      this.hits.set(key, recent);
      return true;
    }
    recent.push(t);
    this.hits.set(key, recent);
    if (this.hits.size > 1000) for (const [k, v] of this.hits) if (!v.some((x) => x > t - 60_000)) this.hits.delete(k);
    return false;
  }

  /**
   * Responder: answer a pairing step from a sealed request already opened with this device's key
   * (`senderKey` proven by the seal). The reply body goes back sealed.
   */
  handle(opened: { requesterId: string; senderKey: Buffer }, step: BlePairStep): { status: "completed" | "failed"; output: string } {
    const t = this.now();
    this.sweep(t);
    const fail = (output: string) => ({ status: "failed" as const, output });
    if (step.step === "commit") {
      if (this.seenIds.has(step.pairId)) return fail("pair_replayed");
      if (this.limited(`in|${opened.requesterId}`, t, 3)) return fail("rate_limited");
      if (this.incoming.size >= 4) return fail("pair_busy");
      this.seenIds.set(step.pairId, t + 10 * 60_000);
      const nb = this.random(NONCE_BYTES);
      this.incoming.set(step.pairId, { pairId: step.pairId, agentId: opened.requesterId, key: Buffer.from(opened.senderKey), ...(step.name ? { name: step.name } : {}), nb, expiresAtMs: t + BLE_PAIR_TTL_MS });
      return { status: "completed", output: JSON.stringify({ cb: blePairCommit(this.deps.ownKey.publicKey, opened.senderKey, nb).toString("base64") }) };
    }
    const s = this.incoming.get(step.pairId);
    if (!s) return fail("pair_unknown");
    if (s.agentId !== opened.requesterId || !s.key.equals(opened.senderKey) || s.code) {
      // Another device, another key, or a second reveal: abort this pairing.
      this.incoming.delete(step.pairId);
      return fail("pair_aborted");
    }
    s.code = blePairCode(this.deps.ownKey.publicKey, s.key, step.na, s.nb);
    return { status: "completed", output: JSON.stringify({ nb: s.nb.toString("base64") }) };
  }

  /** Requester: run the exchange with a nearby device. The code shows only when its commitment checks out. */
  async start(agentId: string): Promise<BlePairStartResult> {
    const transport = this.deps.transport;
    if (!transport) return { ok: false, error: "failed", detail: "bluetooth unavailable" };
    const peer = transport.discoveredPeers().find((p) => p.agentId === agentId);
    if (!peer) return { ok: false, error: "not_nearby" };
    const peerKey = parseSealKey(peer.sealKey);
    if (!peerKey || peer.pair !== BLE_PAIR_VERSION) return { ok: false, error: "unsupported" };
    const t0 = this.now();
    this.sweep(t0);
    if (this.limited(`out|${agentId}`, t0, 3)) return { ok: false, error: "rate_limited" };
    let pairId = this.random(16).toString("hex");
    while (this.seenIds.has(pairId)) pairId = this.random(16).toString("hex");
    this.seenIds.set(pairId, t0 + 10 * 60_000);
    const name = this.deps.name?.()?.trim();
    const step = async (body: Record<string, unknown>, n: number): Promise<Record<string, unknown> | string> => {
      const requestId = `ble-pair-${pairId}-${n}`;
      const task = JSON.stringify({ edgecoderPair: BLE_PAIR_VERSION, pairId, ...body });
      const { message, replyKey } = sealBleTask({ responderKey: peerKey, sender: this.deps.ownKey, requestId, requesterId: this.deps.agentId, task, issuedAtMs: this.now() });
      let resp: BLETaskResponse;
      try {
        resp = await transport.sendTaskRequest(agentId, message as unknown as BLETaskRequest);
      } catch (err) {
        return String((err as Error)?.message ?? err).slice(0, 120);
      }
      const r = openBleResult(resp, replyKey, requestId);
      if (!r) return "no sealed reply";
      if (r.status !== "completed") return r.output.slice(0, 120);
      try {
        const o = JSON.parse(r.output) as unknown;
        return o && typeof o === "object" ? (o as Record<string, unknown>) : "bad reply";
      } catch {
        return "bad reply";
      }
    };
    const c = await step({ step: "commit", ...(name ? { name: name.slice(0, 60) } : {}) }, 1);
    if (typeof c === "string") return { ok: false, error: "failed", detail: c };
    const cb = typeof c.cb === "string" ? Buffer.from(c.cb, "base64") : Buffer.alloc(0);
    if (cb.length !== 32) return { ok: false, error: "failed", detail: "bad commitment" };
    const na = this.random(NONCE_BYTES);
    const r = await step({ step: "reveal", na: na.toString("base64") }, 2);
    if (typeof r === "string") return { ok: false, error: "failed", detail: r };
    const nb = typeof r.nb === "string" ? Buffer.from(r.nb, "base64") : Buffer.alloc(0);
    if (nb.length !== NONCE_BYTES || !blePairCommit(peerKey, this.deps.ownKey.publicKey, nb).equals(cb)) {
      this.deps.log?.(`[BLE] pairing with ${agentId} aborted: its nonce doesn't match its commitment`);
      return { ok: false, error: "mismatch" };
    }
    if (this.now() - t0 > BLE_PAIR_TTL_MS) return { ok: false, error: "failed", detail: "timed out" };
    const session: BlePairSession = { pairId, role: "outgoing", agentId, sealKey: peerKey.toString("base64"), code: blePairCode(this.deps.ownKey.publicKey, peerKey, na, nb), expiresAtMs: t0 + BLE_PAIR_TTL_MS };
    this.outgoing.set(pairId, session);
    return { ok: true, session };
  }

  /** Open pairings with a code: started here, or asked by another device and revealed. */
  sessions(): BlePairSession[] {
    const t = this.now();
    this.sweep(t);
    const inc: BlePairSession[] = [...this.incoming.values()]
      .filter((s) => s.code)
      .map((s) => ({ pairId: s.pairId, role: "incoming", agentId: s.agentId, sealKey: s.key.toString("base64"), ...(s.name ? { name: s.name } : {}), code: s.code!, expiresAtMs: s.expiresAtMs }));
    return [...this.outgoing.values(), ...inc];
  }

  /** Done with a pairing (allowed or cancelled): it can't be confirmed again. */
  close(pairId: string): void {
    this.incoming.delete(pairId);
    this.outgoing.delete(pairId);
  }
}
