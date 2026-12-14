import { describe, expect, it } from "vitest";
import { anyMessageEnvelope, messageEnvelope } from "../../src/portal/chat-e2e.js";

/*
 * Web turns (docs/chat-e2e.md "Web turns"): anyone who knows a device's public key can make a `pw`
 * wrap, so only the portal writes web-turn envelopes. The client schema (conversation sync, Code
 * commands) refuses a `pw` wrap or a `w_` key id; the portal's own shape takes them.
 */
const base = { v: 1, kid: "k_abcdefghijkl", t: 1_000, n: "A".repeat(16), c: "Q".repeat(40) };
const pw = { d_desktop0001: { epk: "B".repeat(87), n: "C".repeat(16), c: "D".repeat(64) } };

describe("client message envelopes never carry a web turn", () => {
  it("a chat key's envelope (and a cloud turn's) is taken as before", () => {
    expect(messageEnvelope.safeParse(base).success).toBe(true);
    expect(messageEnvelope.safeParse({ ...base, kid: "t_aaaaaaaaaaaaaaaa", w: { v: 1, kid: "k_abcdefghijkl", n: "A".repeat(16), c: "E".repeat(64) } }).success).toBe(true);
  });

  it("a `pw` wrap or a `w_` key id is refused from a client; the portal's own shape takes them", () => {
    expect(messageEnvelope.safeParse({ ...base, kid: "w_aaaaaaaaaaaaaaaa", pw }).success).toBe(false);
    expect(messageEnvelope.safeParse({ ...base, kid: "w_aaaaaaaaaaaaaaaa" }).success).toBe(false);
    expect(messageEnvelope.safeParse({ ...base, pw }).success).toBe(false);
    expect(anyMessageEnvelope.safeParse({ ...base, kid: "w_aaaaaaaaaaaaaaaa", pw }).success).toBe(true);
  });
});
