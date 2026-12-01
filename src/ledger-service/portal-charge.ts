// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1
//
// A charge the portal makes on an account's wallet for something it runs itself (docs/API.md,
// "Ledger"; docs/cloud-workspaces.md, "Costs"): today only cloud workspace time. The seeds hold the
// ledger, so the portal asks one of them, with its own signed request (src/portal/coordinator-request.ts),
// naming the account in x-edgecoder-account; the legacy service token is not enough.
//
//   POST /ledger/v1/portal-charge {accountId, amountCSats, reason, ref, idempotencyKey}
//
// - Idempotent on (accountId, idempotencyKey): a retry, a restart or a second portal machine sending
//   the same key never charges twice; the repeat answers "duplicate" with what the first one took.
// - A short balance is charged down to 0 ("partial"; "empty" when there was nothing): the time was
//   already used, the way a job's overflow is taken up to what the buyer holds. The portal then
//   suspends the workspace and the session says the balance is spent.
// - The row is an ordinary spend in credit_transactions, reason = `reason` (cloud_workspace) and
//   related_task_id = `ref` (the workspace id), so it shows in the account's activity.
//
// Pure: shared by the coordinator's route and the portal's client.

import { z } from "zod";

export const PORTAL_CHARGE_PATH = "/ledger/v1/portal-charge";

/** What the portal may charge for. */
export const PORTAL_CHARGE_REASONS = ["cloud_workspace"] as const;
export type PortalChargeReason = (typeof PORTAL_CHARGE_REASONS)[number];

/**
 * Largest single charge. A workspace's batches are a few cSats (0.8 a running minute at the default
 * rate) and its time is capped at 100 cSats a session and 500 an account a day, so anything above
 * this is a bug, refused rather than taken.
 */
export const PORTAL_CHARGE_MAX_CSATS = 1_000;

const token = /^[A-Za-z0-9_.:-]+$/;

export const portalChargeSchema = z.object({
  accountId: z.string().min(1).max(200),
  amountCSats: z.number().finite().positive(),
  reason: z.enum(PORTAL_CHARGE_REASONS),
  ref: z.string().min(1).max(200).regex(token),
  idempotencyKey: z.string().min(8).max(200).regex(token),
});
export type PortalChargeRequest = z.infer<typeof portalChargeSchema>;

export type PortalChargeStatus = "charged" | "partial" | "empty" | "duplicate";

/** 200 answer. `chargedCSats` ≤ the amount asked; `shortCSats` is what the wallet couldn't cover. */
export interface PortalChargeReply {
  status: PortalChargeStatus;
  chargedCSats: number;
  requestedCSats: number;
  shortCSats: number;
  balanceCSats: number;
  txId: string;
}

/** The portal's view of an answer: charged (fully or partly), nothing, or try the same key again later. */
export function portalChargeOutcome(status: number, json: unknown): { kind: "done"; chargedCSats: number; walletSpent: boolean } | { kind: "refused"; error: string } | { kind: "retry"; error: string } {
  const j = (json ?? {}) as Partial<PortalChargeReply> & { error?: string };
  if (status === 200 && (j.status === "charged" || j.status === "partial" || j.status === "empty" || j.status === "duplicate")) {
    const charged = Math.max(0, Number(j.chargedCSats ?? 0)) || 0;
    // A duplicate of a partial or empty charge still left the wallet short; its balance tells.
    const walletSpent = j.status === "partial" || j.status === "empty" || (j.status === "duplicate" && Number(j.balanceCSats ?? 1) <= 0);
    return { kind: "done", chargedCSats: charged, walletSpent };
  }
  // The account has no wallet, or the request is malformed: sending it again won't help. (Any other
  // 404 is a seed without this route yet: send it again once that is deployed.)
  if ((status === 404 && j.error === "unknown_account") || status === 400 || status === 403) return { kind: "refused", error: String(j.error ?? `http_${status}`) };
  return { kind: "retry", error: String(j.error ?? `http_${status}`) };
}
