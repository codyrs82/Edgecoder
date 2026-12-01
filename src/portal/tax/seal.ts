// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Host tax details (names, address, TINs) sealed at rest with their own key, TAX_INFO_KEY
 * (32 bytes: 64 hex characters or base64), AES-256-GCM with a fresh 12-byte IV per value. The
 * profile id and user id are bound as additional data, so a sealed blob copied onto another row
 * won't open. The key must differ from every other portal key (PORTAL_BOT_SECRETS_KEY,
 * PORTAL_CHAT_KEY, PORTAL_2FA_KEY): a tax key that equals one of them is refused, so a leak of
 * one feature's key never opens tax records.
 *
 * Opened only for the admin 1099 export (src/portal/tax/routes.ts) and the payee's own statement
 * (name and address, never the TIN). Plaintext never leaves this process otherwise.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { parseBotSecretsKey } from "../cloud-bots/secrets.js";
import type { SealedTaxDetails } from "./validation.js";

const VERSION = "tax1";

export type TaxKeyProblem = "unset" | "malformed" | "shared_with_other_key";

/** The key from TAX_INFO_KEY, or why there is none. */
export function parseTaxInfoKey(env: Record<string, string | undefined>): { key: Buffer } | { problem: TaxKeyProblem } {
  const raw = (env.TAX_INFO_KEY ?? "").trim();
  if (!raw) return { problem: "unset" };
  const key = parseBotSecretsKey(raw);
  if (!key) return { problem: "malformed" };
  for (const other of [env.PORTAL_BOT_SECRETS_KEY, env.PORTAL_CHAT_KEY, env.PORTAL_2FA_KEY]) {
    const o = parseBotSecretsKey(other);
    if (o && o.equals(key)) return { problem: "shared_with_other_key" };
  }
  return { key };
}

export class TaxSealer {
  private readonly key: Buffer | null;
  private readonly hmacKey: Buffer | null;

  constructor(key: Buffer | null) {
    this.key = key && key.length === 32 ? Buffer.from(key) : null;
    // A separate subkey for hashing signer IPs, so the hash is not a plain (guessable) IP digest.
    this.hmacKey = this.key ? createHmac("sha256", this.key).update("edgecoder-tax:ip-hash").digest() : null;
  }

  static fromEnv(env: Record<string, string | undefined> = process.env): { sealer: TaxSealer; problem: TaxKeyProblem | null } {
    const r = parseTaxInfoKey(env);
    return "key" in r ? { sealer: new TaxSealer(r.key), problem: null } : { sealer: new TaxSealer(null), problem: r.problem };
  }

  get enabled(): boolean {
    return this.key !== null;
  }

  seal(details: SealedTaxDetails, binding: { profileId: string; userId: string }): string {
    if (!this.key) throw new Error("tax_info_key_missing");
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    c.setAAD(Buffer.from(`edgecoder-tax:${binding.profileId}:${binding.userId}`));
    const ct = Buffer.concat([c.update(JSON.stringify(details), "utf8"), c.final()]);
    return [VERSION, iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
  }

  /** The details, or null when the key is unset, the blob was tampered with or belongs to another row. */
  open(sealed: string, binding: { profileId: string; userId: string }): SealedTaxDetails | null {
    if (!this.key) return null;
    const parts = sealed.split(".");
    if (parts.length !== 4 || parts[0] !== VERSION) return null;
    try {
      const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(parts[1]!, "base64url"));
      d.setAAD(Buffer.from(`edgecoder-tax:${binding.profileId}:${binding.userId}`));
      d.setAuthTag(Buffer.from(parts[2]!, "base64url"));
      return JSON.parse(Buffer.concat([d.update(Buffer.from(parts[3]!, "base64url")), d.final()]).toString("utf8")) as SealedTaxDetails;
    } catch {
      return null;
    }
  }

  /** Keyed hash of the signer's IP address (kept as evidence of the signature, not the address). */
  ipHash(ip: string): string {
    if (!this.hmacKey) throw new Error("tax_info_key_missing");
    return createHmac("sha256", this.hmacKey).update(ip.trim().toLowerCase()).digest("hex");
  }

  toJSON(): string {
    return "[TaxSealer]";
  }
}
