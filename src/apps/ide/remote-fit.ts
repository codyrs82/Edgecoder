// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { MAX_RESULT_BYTES } from "../../common/bot-relay.js";

/**
 * Keeps a remote read's data (bot-remote.ts, code-remote.ts) within MAX_RESULT_BYTES, dropping the
 * oldest items first. Measures the whole result once, then subtracts each dropped item (its JSON
 * and the comma after it) instead of re-serializing the list per drop. `extra` must not hold an
 * `items` key: the subtraction assumes `items` is the list being trimmed.
 */
export function fitList<T>(items: T[], extra: Record<string, unknown> = {}, maxBytes = MAX_RESULT_BYTES): Record<string, unknown> {
  let bytes = Buffer.byteLength(JSON.stringify({ items, ...extra }));
  let start = 0;
  while (items.length - start > 1 && bytes > maxBytes) {
    // Inside an array, a value JSON can't encode (undefined, a function) is written as null.
    bytes -= Buffer.byteLength(JSON.stringify(items[start]) ?? "null") + 1;
    start++;
  }
  const list = start ? items.slice(start) : items;
  return { items: list, ...extra, ...(start ? { truncated: true } : {}) };
}
