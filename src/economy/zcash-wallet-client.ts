// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The Zcash wallet service's API (src/zcash-wallet/server.ts), as the seeds call it. The service
 * runs next to zebrad on its own Fly app (deploy/fly/fly.zcash.toml), holds only a viewing key, and
 * answers three questions: give me a fresh address for this label, what has this label's address
 * received, and are you synced. It can't spend.
 *
 *   POST /v1/addresses            { label, meta }  -> { label, address, createdAtMs }   (same label: same address)
 *   GET  /v1/addresses/:label                       -> { label, address, meta, createdAtMs, notes: WalletNote[] }
 *   GET  /v1/status                                 -> { network, synced, height }
 *
 * Every call carries `authorization: Bearer <ZCASH_WALLET_TOKEN>`. `ZcashWallet` is the interface
 * the seed uses; `MemoryZcashWallet` stands in for it in tests and development.
 */

import { request } from "undici";
import type { WalletNote } from "./zcash-payments.js";

export interface WalletAddress {
  label: string;
  address: string;
  createdAtMs: number;
}

export interface WalletAddressView extends WalletAddress {
  meta: Record<string, unknown>;
  notes: WalletNote[];
}

export interface WalletStatus {
  network: "main" | "test";
  synced: boolean;
  height: number | null;
}

export interface ZcashWallet {
  newAddress(label: string, meta: Record<string, unknown>): Promise<WalletAddress>;
  /** null: no address with this label. */
  address(label: string): Promise<WalletAddressView | null>;
  status(): Promise<WalletStatus>;
}

const LABEL_RE = /^[A-Za-z0-9._:-]{1,120}$/;
export const validWalletLabel = (label: string): boolean => LABEL_RE.test(label);

export class HttpZcashWallet implements ZcashWallet {
  constructor(private readonly baseUrl: string, private readonly token: string, private readonly timeoutMs = 15_000) {}

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; json: T | null }> {
    const res = await request(this.baseUrl.replace(/\/$/, "") + path, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      headersTimeout: this.timeoutMs,
      bodyTimeout: this.timeoutMs,
    });
    const json = (await res.body.json().catch(() => null)) as T | null;
    return { status: res.statusCode, json };
  }

  async newAddress(label: string, meta: Record<string, unknown>): Promise<WalletAddress> {
    if (!validWalletLabel(label)) throw new Error("zcash_wallet_bad_label");
    const r = await this.call<WalletAddress>("POST", "/v1/addresses", { label, meta });
    if (r.status !== 200 || !r.json?.address) throw new Error(`zcash_wallet_http_${r.status}`);
    return r.json;
  }

  async address(label: string): Promise<WalletAddressView | null> {
    if (!validWalletLabel(label)) return null;
    const r = await this.call<WalletAddressView>("GET", `/v1/addresses/${encodeURIComponent(label)}`);
    if (r.status === 404) return null;
    if (r.status !== 200 || !r.json) throw new Error(`zcash_wallet_http_${r.status}`);
    return { ...r.json, notes: (r.json.notes ?? []).map(cleanNote).filter((n): n is WalletNote => n !== null) };
  }

  async status(): Promise<WalletStatus> {
    const r = await this.call<WalletStatus>("GET", "/v1/status");
    if (r.status !== 200 || !r.json) throw new Error(`zcash_wallet_http_${r.status}`);
    return r.json;
  }
}

/** A note from the wire, or null when it isn't one. */
export function cleanNote(raw: unknown): WalletNote | null {
  const n = raw as Partial<WalletNote> | null;
  if (!n || typeof n.txid !== "string" || !/^[0-9a-f]{64}$/i.test(n.txid)) return null;
  const int = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
  const index = int(n.index);
  const zat = int(n.zat);
  const confirmations = int(n.confirmations);
  const firstSeenMs = int(n.firstSeenMs);
  if (index === null || zat === null || confirmations === null || firstSeenMs === null) return null;
  return { txid: n.txid.toLowerCase(), index, zat, confirmations, firstSeenMs };
}

/** In-memory wallet for tests and development: addresses are fake; `pay` and `confirm` move the chain. */
export class MemoryZcashWallet implements ZcashWallet {
  private readonly rows = new Map<string, WalletAddressView>();
  private n = 0;
  constructor(private readonly now: () => number = Date.now) {}

  async newAddress(label: string, meta: Record<string, unknown>): Promise<WalletAddress> {
    if (!validWalletLabel(label)) throw new Error("zcash_wallet_bad_label");
    const cur = this.rows.get(label);
    if (cur) return { label, address: cur.address, createdAtMs: cur.createdAtMs };
    const address = `u1fake${String(++this.n).padStart(4, "0")}${"q".repeat(60)}`;
    this.rows.set(label, { label, address, createdAtMs: this.now(), meta: JSON.parse(JSON.stringify(meta)), notes: [] });
    return { label, address, createdAtMs: this.now() };
  }

  async address(label: string): Promise<WalletAddressView | null> {
    const r = this.rows.get(label);
    return r ? JSON.parse(JSON.stringify(r)) : null;
  }

  async status(): Promise<WalletStatus> {
    return { network: "test", synced: true, height: 1 };
  }

  /** A payment to the label's address (0 confirmations). */
  pay(label: string, zat: number, opts: { txid?: string; index?: number; atMs?: number } = {}): WalletNote {
    const r = this.rows.get(label);
    if (!r) throw new Error("no_such_label");
    const note: WalletNote = { txid: opts.txid ?? (r.notes.length + 1).toString(16).padStart(64, "a"), index: opts.index ?? 0, zat, confirmations: 0, firstSeenMs: opts.atMs ?? this.now() };
    r.notes.push(note);
    return note;
  }

  /** Every note of the label gets `n` more confirmations. */
  confirm(label: string, n: number): void {
    for (const note of this.rows.get(label)?.notes ?? []) note.confirmations += n;
  }
}
