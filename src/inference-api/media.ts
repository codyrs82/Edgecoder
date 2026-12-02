// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Images on network calls (docs/cloud-host.md "Images"). Only one kind of network call carries
 * them: a call to a cloud model whose catalog entry has the "vision" capability (catalog.ts), sent
 * by a client that asks for it (network-inference.ts `sendMedia`; today only the image describer,
 * src/apps/ide/describe-images.ts). The coordinator refuses media on any other call (routes/inference.ts),
 * an older coordinator drops the field, and every other backend strips it, so no machine without a
 * vision model ever receives an image.
 *
 * Sizing never counts the base64: an image is MEDIA_TOKEN_ESTIMATE prompt tokens to every estimate
 * (context, reserve, completion check). The provider's own token counts are what is billed.
 */

import type { ChatMessage } from "./types.js";

/** Images one network call may carry. */
export const NETWORK_MEDIA_MAX_IMAGES = 4;
/** Base64 characters of all a call's images together: one 5 MB image (the web's largest) fits; the submit body limit is 8 MB. */
export const NETWORK_MEDIA_MAX_CHARS = 7_000_000;
/** Prompt tokens an image is counted as before the provider says (a large screenshot on a VL model). */
export const MEDIA_TOKEN_ESTIMATE = 2_500;
/** Image types a network call may carry (attachments.ts IMAGE_TYPES). */
export const NETWORK_MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

/** How many media parts the messages carry. */
export function mediaCount(messages: ReadonlyArray<{ media?: readonly unknown[] }>): number {
  return messages.reduce((n, m) => n + (m.media?.length ?? 0), 0);
}

/** The messages without media parts (the same array when none has any). */
export function stripMedia<M extends Pick<ChatMessage, "media">>(messages: M[]): M[] {
  if (!messages.some((m) => m.media?.length || m.media)) return messages;
  return messages.map((m) => {
    if (!("media" in m)) return m;
    const { media: _m, ...rest } = m;
    return rest as M;
  });
}
