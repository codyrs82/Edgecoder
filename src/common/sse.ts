// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyReply } from "fastify";

/**
 * Start a Server-Sent Events response on the raw socket, keeping the headers already set on the
 * reply (CORS from @fastify/cors in particular). Writing the head by hand without them made the
 * desktop app's webview refuse every stream ("Load failed"), while curl and the dev proxy worked.
 */
export function writeSseHead(reply: FastifyReply): void {
  const kept: Record<string, string | number | string[]> = {};
  for (const [k, v] of Object.entries(reply.getHeaders())) {
    if (v !== undefined && k.toLowerCase() !== "content-length") kept[k] = v as string | number | string[];
  }
  reply.raw.writeHead(200, {
    ...kept,
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
}

const SSE_HEAD = { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" } as const;

interface RawResponse {
  headersSent: boolean;
  writableEnded?: boolean;
  writeHead(status: number, headers: Record<string, string>): unknown;
  write(chunk: string): unknown;
}

/**
 * For a stream whose first event can take a long time (a cold model load): a proxy in front
 * (Cloudflare) ends a request that has sent no bytes for 100 s with a 524. The status code stays
 * open for `afterMs`, so a quick failure can still answer with its own code; after that the 200
 * event-stream head is sent and an SSE comment follows every `everyMs`. Readers skip comments.
 *
 * `ensureHead()` sends the head now if it has not gone out; `stop()` ends the comments (call it
 * before writing events or ending the response).
 */
export function startLateSseKeepalive(raw: RawResponse, opts: { afterMs?: number; everyMs?: number } = {}): { ensureHead(): void; stop(): void } {
  const afterMs = opts.afterMs ?? 20_000;
  const everyMs = opts.everyMs ?? 15_000;
  let interval: ReturnType<typeof setInterval> | undefined;
  const ensureHead = () => {
    if (!raw.headersSent) raw.writeHead(200, { ...SSE_HEAD });
  };
  const beat = () => {
    if (raw.writableEnded) return;
    ensureHead();
    raw.write(": keepalive\n\n");
  };
  const first = setTimeout(() => {
    beat();
    interval = setInterval(beat, everyMs);
    interval.unref?.();
  }, afterMs);
  first.unref?.();
  return {
    ensureHead,
    stop() {
      clearTimeout(first);
      if (interval) clearInterval(interval);
    }
  };
}
