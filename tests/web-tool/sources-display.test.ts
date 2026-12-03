import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { SOURCES_DISPLAY_JS, asksForSources, lastUserMessage, splitStoredSources } from "../../src/web-tool/sources-display.js";
import { sourcesMarkdown } from "../../src/web-tool/tools.js";
import { registerPortalPages } from "../../src/portal/pages/index.js";

/** A small stand-in for the browser DOM: enough for webSourcesBox. */
interface FakeEl {
  tag: string;
  className: string;
  textContent: string;
  hidden: boolean;
  href?: string;
  value?: number;
  type?: string;
  children: FakeEl[];
  attrs: Record<string, string>;
  listeners: Record<string, () => void>;
  appendChild(c: FakeEl): FakeEl;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  addEventListener(k: string, f: () => void): void;
}
function el(tag: string): FakeEl {
  const e: FakeEl = {
    tag, className: "", textContent: "", hidden: false, children: [], attrs: {}, listeners: {},
    appendChild(c) { e.children.push(c); return c; },
    setAttribute(k, v) { e.attrs[k] = v; },
    getAttribute(k) { return e.attrs[k] ?? null; },
    addEventListener(k, f) { e.listeners[k] = f; },
  };
  return e;
}
const fakeDocument = { createElement: el, createTextNode: (t: string) => ({ ...el("#text"), textContent: t }) };
const escapeHtml = (s: unknown) => String(s ?? "").replace(/[&<>"'`]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" })[c]!);

type Src = { n: number; title: string; url: string };
const browser = new Function("document", "escapeHtml", `${SOURCES_DISPLAY_JS}; return { asksForSources, splitStoredSources, webSourcesBox, webSourcesHtml };`)(fakeDocument, escapeHtml) as {
  asksForSources(t: unknown): boolean;
  splitStoredSources(c: string): { text: string; sources: Src[] };
  webSourcesBox(s: Src[], footer: string, open: boolean): FakeEl | null;
  webSourcesHtml(s: Src[], open: boolean): string;
};

const sources: Src[] = [
  { n: 1, title: "Rust 1.80 notes", url: "https://blog.rust-lang.org/2024/07/25/Rust-1.80.0.html" },
  { n: 3, title: "LazyLock [docs]", url: "https://doc.rust-lang.org/std/sync/struct.LazyLock.html" },
];

describe("sources on request: when to show them open", () => {
  const asks = ["What's new in Rust? Cite your sources.", "links please", "Any references?", "with citations", "source?", "SOURCES"];
  const doesNot = ["What's new in Rust 1.80?", "linked list in C", "what's the weather today", "", "referenced by"];
  it("opens them only when the user's message asks for sources, citations, links or references", () => {
    for (const q of asks) expect(asksForSources(q), q).toBe(true);
    for (const q of doesNot) expect(asksForSources(q), q).toBe(false);
    expect(asksForSources(null)).toBe(false);
  });

  it("the page script decides the same way", () => {
    for (const q of [...asks, ...doesNot]) expect(browser.asksForSources(q), q).toBe(asksForSources(q));
  });

  it("reads the message that started the turn", () => {
    expect(lastUserMessage([{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "cite it" }])).toBe("cite it");
    expect(lastUserMessage([{ role: "user", content: [{ type: "text" }] }])).toBe("");
    expect(lastUserMessage([])).toBe("");
  });
});

describe("sources stored after a reply's text", () => {
  it("splits what sourcesMarkdown saved back into the text and the sources", () => {
    const stored = "It shipped in July [1]." + sourcesMarkdown(sources);
    const split = splitStoredSources(stored);
    expect(split.text).toBe("It shipped in July [1].");
    expect(split.sources).toEqual([sources[0], { ...sources[1], title: "LazyLock docs" }]);
    expect(browser.splitStoredSources(stored)).toEqual(split);
  });

  it("leaves a reply without the list (or with something else that looks like it) alone", () => {
    for (const c of ["Plain answer.", "**Sources**\n1. [A](https://a.example/)", "Text\n\n**Sources**\n1. [A](javascript:alert(1))", "Text\n\n**Sources**\n1. [A](https://a.example/)\nand then more prose"]) {
      expect(splitStoredSources(c)).toEqual({ text: c, sources: [] });
      expect(browser.splitStoredSources(c)).toEqual({ text: c, sources: [] });
    }
  });
});

describe("the web pages' Sources link", () => {
  it("is closed by default and one tap opens it (and closes it again)", () => {
    const box = browser.webSourcesBox(sources, "3 searches · 2 pages · 1.9 cSats", false)!;
    const [line, list] = box.children;
    expect(line.children.map((c) => c.textContent)).toEqual(["3 searches · 2 pages · 1.9 cSats", " · ", "Sources"]);
    const btn = line.children[2];
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(list.hidden).toBe(true);
    expect(list.children.map((li) => li.value)).toEqual([1, 3]);
    expect(list.children[0].children[0]).toMatchObject({ href: sources[0].url, textContent: "Rust 1.80 notes" });
    btn.listeners.click();
    expect(list.hidden).toBe(false);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    btn.listeners.click();
    expect(list.hidden).toBe(true);
  });

  it("starts open when asked for; a web line with no sources has no link; nothing at all draws nothing", () => {
    expect(browser.webSourcesBox(sources, "", true)!.children[1].hidden).toBe(false);
    const noSrc = browser.webSourcesBox([], "1 search · 0.5 cSats", false)!;
    expect(noSrc.children).toHaveLength(1);
    expect(noSrc.children[0].children.map((c) => c.textContent)).toEqual(["1 search · 0.5 cSats"]);
    expect(browser.webSourcesBox([{ n: 1, title: "x", url: "javascript:alert(1)" }], "", false)).toBeNull();
  });

  it("as HTML (bits page): a closed Sources disclosure with escaped links, open when asked for", () => {
    const html = browser.webSourcesHtml([...sources, { n: 4, title: '<img src=x onerror="y">', url: "https://e.example/?a=1&b=2" }, { n: 5, title: "bad", url: "javascript:alert(1)" }], false);
    expect(html.startsWith('<details class="msg-sources"><summary class="msg-sources-toggle">Sources</summary><ol>')).toBe(true);
    expect(html).toContain('<li value="4"><a href="https://e.example/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">&lt;img src=x onerror=&quot;y&quot;&gt;</a></li>');
    expect(html).not.toContain("javascript:");
    expect(browser.webSourcesHtml(sources, true)).toContain('<details class="msg-sources" open>');
    expect(browser.webSourcesHtml([], false)).toBe("");
  });

  it("the chat and bits pages carry the script, and every script still parses", async () => {
    const app = Fastify();
    registerPortalPages(app);
    for (const url of ["/portal/chat", "/portal/bots"]) {
      const res = await app.inject({ url });
      if (res.statusCode !== 200) continue;
      expect(res.body, url).toContain("function webSourcesBox(sources, footer, open)");
      for (const m of res.body.matchAll(/<script nonce="[^"]*">([\s\S]*?)<\/script>/g)) expect(() => new Function(m[1])).not.toThrow();
    }
    const chat = await app.inject({ url: "/portal/chat" });
    expect(chat.body).toContain("renderWebSources(assistantBubble, doneWeb, asksForSources(text));");
    expect(chat.body).toContain("splitStoredSources(m.content || \"\").text");
    await app.close();
  });
});
