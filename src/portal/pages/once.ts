// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * A page whose HTML is the same on every request (no request, account, clock or runtime-catalog
 * input): rendered on the first request, then served from memory. The CSP nonce marker is
 * replaced per response by the server, so a cached page still gets a fresh nonce.
 */
export function once<T>(render: () => T): () => T {
  let done = false;
  let value: T;
  return () => {
    if (!done) {
      value = render();
      done = true;
    }
    return value;
  };
}
