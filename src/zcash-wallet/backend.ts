// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The wallet the service reads: a zcashd-compatible JSON-RPC (Zallet, the zcashd successor, next to
 * zebrad). The wallet holds the owner's unified full viewing key, imported once by hand
 * (docs/zcash-treasury-runbook.md); nothing that can spend. Three calls:
 *
 *   z_getaddressforaccount(account, ["orchard"], index)   a diversified Orchard unified address
 *   z_listreceivedbyaddress(address, 0)                     notes paid to it, with confirmations
 *   getblockchaininfo()                                     height and sync progress
 */

import { ZcashdRpc, type ZcashRpc } from "../economy/direct/zcash.js";

export interface BackendNote {
  txid: string;
  index: number;
  zat: number;
  confirmations: number;
  /** Block time (ms) once mined, else null. */
  blockTimeMs: number | null;
}

export interface ZcashWalletBackend {
  deriveAddress(index: number): Promise<string>;
  received(address: string): Promise<BackendNote[]>;
  status(): Promise<{ synced: boolean; height: number | null }>;
}

interface ListedNote {
  txid?: string;
  amountZat?: number;
  amount?: number;
  outindex?: number;
  actionindex?: number;
  confirmations?: number;
  blocktime?: number;
  change?: boolean;
}

export class RpcZcashWalletBackend implements ZcashWalletBackend {
  private readonly account: number | string;

  constructor(private readonly rpc: ZcashRpc, account: string) {
    this.account = /^\d+$/.test(account) ? Number(account) : account;
  }

  static fromConfig(c: { ZCASH_WALLET_RPC_URL: string; ZCASH_WALLET_RPC_USER?: string; ZCASH_WALLET_RPC_PASSWORD?: string; ZCASH_WALLET_ACCOUNT: string }): RpcZcashWalletBackend {
    const auth = c.ZCASH_WALLET_RPC_USER ? { user: c.ZCASH_WALLET_RPC_USER, password: c.ZCASH_WALLET_RPC_PASSWORD ?? "" } : undefined;
    return new RpcZcashWalletBackend(new ZcashdRpc(c.ZCASH_WALLET_RPC_URL, auth), c.ZCASH_WALLET_ACCOUNT);
  }

  async deriveAddress(index: number): Promise<string> {
    const r = await this.rpc.call<{ address?: string }>("z_getaddressforaccount", [this.account, ["orchard"], index]);
    if (typeof r?.address !== "string") throw new Error("zcash_wallet_no_address");
    return r.address;
  }

  async received(address: string): Promise<BackendNote[]> {
    const rows = await this.rpc.call<ListedNote[]>("z_listreceivedbyaddress", [address, 0]);
    return (Array.isArray(rows) ? rows : [])
      .filter((n) => !n.change && typeof n.txid === "string")
      .map((n) => ({
        txid: String(n.txid).toLowerCase(),
        index: Number(n.actionindex ?? n.outindex ?? 0),
        zat: Number.isInteger(n.amountZat) ? Number(n.amountZat) : Math.round(Number(n.amount ?? 0) * 1e8),
        confirmations: Math.max(0, Number(n.confirmations ?? 0)),
        blockTimeMs: typeof n.blocktime === "number" && n.blocktime > 0 ? n.blocktime * 1000 : null,
      }));
  }

  async status(): Promise<{ synced: boolean; height: number | null }> {
    const r = await this.rpc.call<{ blocks?: number; verificationprogress?: number }>("getblockchaininfo", []);
    return { synced: Number(r?.verificationprogress ?? 0) >= 0.9999, height: typeof r?.blocks === "number" ? r.blocks : null };
  }
}
