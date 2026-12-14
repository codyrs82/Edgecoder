// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { ControlPlaneAdminResult } from "./control-plane-admin.js";

export interface WalletSnapshot {
  credits: unknown;
  quote?: unknown;
  creditHistory: unknown[];
  wallets: unknown[];
  paymentIntents: unknown[];
}

/**
 * The account's cSats balance, history, wallets and quote for GET /dashboard/summary, read from the
 * control plane (`get`: CONTROL_PLANE_URL, else the seeds' CONTROL_PLANE_ADMIN_URLS). A read that
 * fails leaves its part empty; the others still show.
 */
export async function loadWalletSnapshot(
  userId: string,
  cp: { configured: boolean; get: (path: string) => Promise<ControlPlaneAdminResult> }
): Promise<WalletSnapshot> {
  if (!cp.configured) return { credits: null, creditHistory: [], wallets: [], paymentIntents: [] };
  const accountId = `acct-${userId}`;
  const ok = (r: PromiseSettledResult<ControlPlaneAdminResult>): unknown =>
    r.status === "fulfilled" && !r.value.reason ? r.value.body : null;
  try {
    const [credit, history, wallet, quote] = await Promise.allSettled([
      cp.get(`/credits/${accountId}/balance`),
      cp.get(`/credits/${accountId}/history`),
      cp.get(`/wallets/${accountId}`),
      cp.get(`/economy/credits/${accountId}/quote`)
    ]);
    const historyPayload = (ok(history) ?? {}) as { history?: unknown[] };
    const walletPayload = (ok(wallet) ?? {}) as { wallets?: unknown[]; paymentIntents?: unknown[] };
    return {
      credits: ok(credit),
      quote: ok(quote),
      creditHistory: historyPayload.history ?? [],
      wallets: walletPayload.wallets ?? [],
      paymentIntents: walletPayload.paymentIntents ?? []
    };
  } catch {
    return { credits: null, quote: null, creditHistory: [], wallets: [], paymentIntents: [] };
  }
}
