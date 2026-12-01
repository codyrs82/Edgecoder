// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Prompt cache affinity keys (docs/prompt-cache-affinity.md).
 *
 * A coding session resends nearly the same prompt prefix on every model call (system prompt,
 * tools, repo context, earlier turns). The host that ran the previous call still holds that
 * prefix's KV cache, so sending the next call there skips most of the prefill. The coordinator
 * can only do that if it can tell that two calls belong to the same conversation: callers send a
 * `cacheKey` with each /inference/submit.
 *
 * The key is an HMAC of the conversation's id under a secret the coordinator never sees
 * (PROMPT_CACHE_KEY_SECRET, else a random one per process), so it is stable for one conversation
 * and says nothing about it: not the session id, not the account, not the content. Keys are
 * scoped ("session", "portal-chat", ...) so ids from different stores never collide.
 */

import { createHmac, randomBytes } from "node:crypto";

/** What the coordinator accepts as a cache key (base64url, 16 to 64 characters). */
export const PROMPT_CACHE_KEY_RE = /^[A-Za-z0-9_-]{16,64}$/;

let processSecret: Buffer | undefined;

/** PROMPT_CACHE_KEY_SECRET, else a random secret for this process (keys then change on restart: only affinity is lost). */
function keySecret(): Buffer | string {
  const configured = process.env.PROMPT_CACHE_KEY_SECRET?.trim();
  if (configured) return configured;
  processSecret ??= randomBytes(32);
  return processSecret;
}

/**
 * The cache key for conversation `id` in `scope`, or undefined without an id. 32 base64url
 * characters (192 bits of an HMAC-SHA256).
 */
export function promptCacheKey(scope: string, id: string | null | undefined, secret: Buffer | string = keySecret()): string | undefined {
  const v = typeof id === "string" ? id.trim() : "";
  if (!v) return undefined;
  return createHmac("sha256", secret).update(`${scope}\u0000${v}`).digest("base64url").slice(0, 32);
}

/** A key as sent by a caller, kept only when it has the expected shape. */
export function cleanCacheKey(v: unknown): string | undefined {
  return typeof v === "string" && PROMPT_CACHE_KEY_RE.test(v) ? v : undefined;
}
