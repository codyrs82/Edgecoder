// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Muse models (Meta's ATEM chat format) answer in several messages per turn, each with a header
 * naming who it is for:
 *
 *     to=self<|message|>reasoning<|eom|><|start|>assistant to=user<|message|>answer<|eot|>
 *     … <|start|>assistant to=read_file<|message|><atem:function_calls>…</atem:function_calls><|eom|>
 *
 * mlx_lm.server 0.32.1+ loads Muse Glimmer but has no response format for it (mlx-lm PR #2108, not
 * released): it moves the <atem:function_calls> blocks into OpenAI tool calls (its muse_spark tool
 * parser, picked from the chat template) and leaves the rest, headers and reasoning included, in
 * `content`. This filter keeps what is meant for the user: messages to "user" or "commentary",
 * without their headers. Reasoning ("to=self") and what is left of a tool message are dropped (the
 * agent runs models without a visible reasoning pass, like Ollama's think:false).
 *
 * A reply that does not start with a header (a server that already splits the channels) passes
 * through untouched, as does one whose "header" never closes within HEADER_MAX characters.
 */

const MESSAGE = "<|message|>";
const START = "<|start|>";
/** Ends of a message: more messages follow (eom), the turn ends (eot), or the text does. */
const ENDS = ["<|eom|>", "<|eot|>", "<|end_of_text|>", START] as const;
const MARKERS = [MESSAGE, ...ENDS];
/** Recipients whose messages the user sees. */
const VISIBLE = new Set(["user", "commentary", "final"]);
/** A header longer than this is not one: give the text back as it came. */
export const HEADER_MAX = 256;

type Mode = "sniff" | "pass" | "header" | "visible" | "hidden";

/** Length of the longest suffix of `s` that is a proper prefix of a marker (text to hold back). */
function heldTail(s: string): number {
  const max = Math.min(s.length, Math.max(...MARKERS.map((m) => m.length)) - 1);
  for (let n = max; n > 0; n--) {
    const tail = s.slice(s.length - n);
    if (MARKERS.some((m) => m.startsWith(tail))) return n;
  }
  return 0;
}

/** Streaming filter: push() each content piece, then end(); both return the text to show. */
export class AtemChannelFilter {
  private mode: Mode = "sniff";
  private buf = "";

  push(text: string): string {
    this.buf += text;
    return this.drain(false);
  }

  end(): string {
    return this.drain(true);
  }

  private drain(final: boolean): string {
    let out = "";
    for (;;) {
      if (this.mode === "pass") {
        out += this.buf;
        this.buf = "";
        return out;
      }
      if (this.mode === "sniff") {
        const head = this.buf.trimStart();
        if (head.startsWith("to=") || head.startsWith(START) || head.startsWith("assistant to=")) {
          this.mode = "header";
          continue;
        }
        const undecided = ["to=", START, "assistant to="].some((p) => p.startsWith(head));
        if (undecided && !final) return out;
        this.mode = "pass";
        continue;
      }
      if (this.mode === "header") {
        const i = this.buf.indexOf(MESSAGE);
        if (i < 0) {
          if (this.buf.length > HEADER_MAX) {
            this.mode = "pass";
            continue;
          }
          // A header cut off by the end of the reply holds nothing for the user.
          if (final) this.buf = "";
          return out;
        }
        const recipient = /to=\s*([^\s<]+)/.exec(this.buf.slice(0, i))?.[1]?.toLowerCase() ?? "user";
        this.mode = VISIBLE.has(recipient) ? "visible" : "hidden";
        this.buf = this.buf.slice(i + MESSAGE.length);
        continue;
      }
      // In a message: up to the next end or header.
      let at = -1;
      let len = 0;
      for (const m of ENDS) {
        const j = this.buf.indexOf(m);
        if (j >= 0 && (at < 0 || j < at)) {
          at = j;
          len = m === START ? 0 : m.length;
        }
      }
      if (at >= 0) {
        if (this.mode === "visible") out += this.buf.slice(0, at);
        this.buf = this.buf.slice(at + len);
        this.mode = "header";
        continue;
      }
      const keep = final ? 0 : heldTail(this.buf);
      if (this.mode === "visible") out += this.buf.slice(0, this.buf.length - keep);
      this.buf = this.buf.slice(this.buf.length - keep);
      return out;
    }
  }
}

/** The text a whole ATEM reply shows the user (tests, non-streamed replies). */
export function atemVisibleText(text: string): string {
  const f = new AtemChannelFilter();
  return f.push(text) + f.end();
}
