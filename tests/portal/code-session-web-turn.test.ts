import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CODE_SESSION_JS } from "../../src/portal/pages/code-session.js";

/*
 * Web turns (docs/chat-e2e.md "Web turns"): the web page's own crypto (pages/code-session.ts) makes a
 * turn key and opens what the portal sealed under it. Checked against the shared vector the portal
 * (e2e-turn.ts) made, so the page, the portal, the desktop and the iPhone read the same bytes.
 */
const v = JSON.parse(readFileSync(new URL("../security/fixtures/chat-e2e-web-turn-vectors.json", import.meta.url), "utf8"));

function page() {
  const store = new Map<string, string>();
  const sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, val: string) => void store.set(k, val) };
  const f = new Function("sessionStorage", "crypto", `${CODE_SESSION_JS}; cs.sessionId = "s1"; return { cs, webB64u, webFromB64u, webTurnOpen, webTurnNew, webTurnKeys, webTurnHistory };`);
  return { store, ...f(sessionStorage, globalThis.crypto) };
}

describe("the web page's web turns (pages/code-session.ts)", () => {
  it("opens a turn the portal sealed under the key the page made", async () => {
    const p = page();
    expect(Array.from(p.webFromB64u(p.webB64u(new Uint8Array([251, 255, 254, 0, 1]))))).toEqual([251, 255, 254, 0, 1]);
    const opened = await p.webTurnOpen(v.conversationId, { id: v.message.messageId, role: "user", e2eRole: "user", e2e: v.message.envelope }, v.turnRaw);
    expect(opened).toMatchObject({ content: v.message.content, by: "remote" });
    await expect(p.webTurnOpen("another-conversation", { id: v.message.messageId, role: "user", e2eRole: "user", e2e: v.message.envelope }, v.turnRaw)).rejects.toThrow();
  });

  it("makes a w_ key of 32 random bytes, kept in this tab only", () => {
    const p = page();
    const t = p.webTurnNew();
    expect(t.kid).toMatch(/^w_[A-Za-z0-9_-]{16}$/);
    expect(Buffer.from(t.raw, "base64url")).toHaveLength(32);
    expect(p.webTurnKeys()).toEqual({ [t.kid]: t.raw });
    expect([...p.store.keys()]).toEqual(["edgecoder-web-turns:s1"]);
  });

  it("sends the history it can read, ending with the new message; sealed ones it can't open stay out", () => {
    const p = page();
    p.cs.acct = [
      { id: "a", role: "user", content: "[End-to-end encrypted: open this chat in the EdgeCoder app on one of your devices]", at: 1, e2e: { kid: "k_x" } },
      { id: "b", role: "assistant", content: "Earlier reply", at: 2 },
      { id: "c", role: "user", content: "[End-to-end encrypted: …]", at: 3, e2e: { kid: "w_aaaaaaaaaaaaaaaa" } },
    ];
    p.cs.opened = { c: { content: "Opened here" } };
    expect(p.webTurnHistory("Now this")).toEqual([{ role: "user", content: "Opened here" }, { role: "user", content: "Now this" }]);
  });
});
