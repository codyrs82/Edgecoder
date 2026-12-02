// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * A model call that broke off after some of its reply streamed (a host glitch, capacity-fallback.ts)
 * is tried again; the agent loop then sends `{ type: "retract", chars }`: the last `chars` characters
 * (JavaScript string length) of the reply text streamed so far belong to the broken call and are
 * dropped, so the screen shows only the retry's text. Every place that adds up `text` events applies
 * it: the session's running turn and transcript (sessions.ts, hence the web and iPhone snapshots),
 * bits, helpers, cloud runs, the web chat (a `retract` chunk) and the desktop's event reducer.
 */

/** `text` without its last `chars` characters. */
export function retractText(text: string, chars: number): string {
  const n = Number.isFinite(chars) && chars > 0 ? Math.floor(chars) : 0;
  return n ? text.slice(0, Math.max(0, text.length - n)) : text;
}

/**
 * A turn's stored events with the last `chars` characters of their text taken out (from the newest
 * `text` events back; a text event left empty is removed). Changes `events` in place and returns it.
 */
export function retractEvents<E extends { type: string; content?: unknown }>(events: E[], chars: number): E[] {
  let left = Number.isFinite(chars) && chars > 0 ? Math.floor(chars) : 0;
  for (let i = events.length - 1; i >= 0 && left > 0; i--) {
    const e = events[i];
    if (e.type !== "text" || typeof e.content !== "string") continue;
    const take = Math.min(left, e.content.length);
    left -= take;
    const rest = e.content.slice(0, e.content.length - take);
    if (rest) events[i] = { ...e, content: rest };
    else events.splice(i, 1);
  }
  return events;
}
