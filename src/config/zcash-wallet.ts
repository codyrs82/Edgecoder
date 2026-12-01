// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { z } from "zod";
import { envEnum, envPort } from "../common/config.js";
import { observabilityEnv } from "./shared.js";

/*
 * The Zcash wallet service (src/zcash-wallet/, its own Fly app: deploy/fly/fly.zcash.toml). It talks
 * to a zcashd-compatible wallet RPC (Zallet) that holds only the owner's unified full viewing key;
 * the spending key never comes near it. Reached over Fly's private network by the seeds only.
 */
export const zcashWalletConfigSchema = z.object({
  ...observabilityEnv,
  ZCASH_WALLET_PORT: envPort(4320),
  /** Bearer token the seeds send (the seeds' ZCASH_WALLET_TOKEN). */
  ZCASH_WALLET_TOKEN: z.string({ message: "is required" }).min(32, { message: "must be at least 32 characters" }),
  /** Where the address registry (labels, quotes, first-seen times) is kept: the Fly volume. */
  ZCASH_WALLET_DATA_DIR: z.string().default("/data/wallet"),
  /** The wallet's JSON-RPC (Zallet, zcashd-compatible). */
  ZCASH_WALLET_RPC_URL: z.url({ protocol: /^https?$/, message: "is required and must be an http(s) URL" }),
  ZCASH_WALLET_RPC_USER: z.string().optional(),
  ZCASH_WALLET_RPC_PASSWORD: z.string().optional(),
  /** The viewing-key account in the wallet (a number for zcashd, the account UUID for Zallet). */
  ZCASH_WALLET_ACCOUNT: z.string().default("0"),
  ZCASH_NETWORK: envEnum(["main", "test"]).default("main"),
});

export type ZcashWalletConfig = z.infer<typeof zcashWalletConfigSchema>;
