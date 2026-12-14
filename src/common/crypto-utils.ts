// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import { createHash, timingSafeEqual } from "node:crypto";

/** Constant-time string comparison. Compares UTF-8 bytes, so a multi-byte input never throws. */
export function safeTokenEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** Hex SHA-256 of a string (UTF-8) or bytes; null/undefined hash as the empty body. */
export function sha256Hex(data: string | Buffer | Uint8Array | null | undefined): string {
  return createHash("sha256").update(data ?? "").digest("hex");
}
