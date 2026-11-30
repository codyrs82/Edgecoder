// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The account's GitHub connection (Sign in with GitHub, `repo` scope) sealed at rest
 * (docs/cloud-workspaces.md, Phase 2): `portal_github_tokens.access_token` holds
 * "v1.<iv>.<tag>.<ciphertext>" under PORTAL_BOT_SECRETS_KEY (cloud-bots/secrets.ts), bound to the
 * user id so a value copied onto another account's row won't open.
 *
 * - Writes seal when the key is set; without the key they stay plaintext (as before).
 * - Reads open a sealed value, and return a plaintext one as it is (rows from before the migration,
 *   or written while the key was unset). A sealed value that doesn't open (key changed or missing)
 *   reads as "not connected": the owner signs in with GitHub again.
 * - The migration seals every plaintext row; it is idempotent (sealed rows are skipped) and safe to
 *   run on every start.
 *
 * GitHub tokens never start with "v1." (they are gho_/ghu_/ghp_… or 40 hex characters), so the
 * prefix tells the two apart.
 */

import type { Pool } from "pg";
import type { BotSecrets } from "./cloud-bots/secrets.js";

const SEALED = /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

export const githubTokenBinding = (userId: string) => `github-token:${userId}`;

export function isSealedGithubToken(value: string): boolean {
  return SEALED.test(value);
}

/** What to store: sealed when the key is set, else the token as it is. */
export function sealGithubToken(secrets: BotSecrets, userId: string, token: string): string {
  return secrets.enabled ? secrets.encrypt(token, githubTokenBinding(userId)) : token;
}

/** The token from a stored value: opened when sealed (null if it won't open), plaintext as it is. */
export function openGithubToken(secrets: BotSecrets, userId: string, stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (!isSealedGithubToken(stored)) return stored;
  return secrets.decrypt(stored, githubTokenBinding(userId));
}

/**
 * Seal every plaintext token (owner-approved data migration). Each row is updated only if it still
 * holds the plaintext read (a sign-in meanwhile wins). Returns how many rows were sealed.
 */
export async function sealGithubTokensAtRest(pool: Pick<Pool, "query">, secrets: BotSecrets, batch = 500): Promise<number> {
  if (!secrets.enabled) return 0;
  let sealed = 0;
  for (let round = 0; round < 1_000; round++) {
    const r = await pool.query(
      `SELECT user_id, access_token FROM portal_github_tokens WHERE access_token NOT LIKE 'v1.%' ORDER BY user_id LIMIT $1`,
      [batch],
    );
    const rows = r.rows as Array<{ user_id: string; access_token: string }>;
    if (!rows.length) break;
    let changed = 0;
    for (const row of rows) {
      if (isSealedGithubToken(row.access_token)) continue;
      const u = await pool.query(
        `UPDATE portal_github_tokens SET access_token = $1 WHERE user_id = $2 AND access_token = $3`,
        [secrets.encrypt(row.access_token, githubTokenBinding(row.user_id)), row.user_id, row.access_token],
      );
      const n = Number((u as { rowCount?: number | null }).rowCount ?? 0);
      sealed += n;
      changed += n;
    }
    if (rows.length < batch || changed === 0) break;
  }
  return sealed;
}
