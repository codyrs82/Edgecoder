// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Sources under a web answer are hidden until asked for (docs/web-tool.md). The reply keeps them
 * (the stream's `web.sources`, or the "**Sources**" list stored after the text), and the quiet
 * "3 searches · 2 pages · 1.9 cSats" line has a "Sources" link that opens them. A reply whose
 * question asked for sources, citations, links or references shows them open.
 *
 * The same rules live in desktop/src/lib/web-tool.ts and ios/.../Chat/WebSourcesDisplay.swift.
 */

import type { WebSource } from "./tools.js";

/** The user's message asks for sources, citations, links or references, in so many words. */
export const ASKS_FOR_SOURCES = /\b(?:sources?|citations?|cite|references?|links?)\b/i;

/** Show this reply's sources open: the message that started its turn asked for them. */
export function asksForSources(userText: string | null | undefined): boolean {
  return ASKS_FOR_SOURCES.test(String(userText ?? ""));
}

/** The text of the last user message (the one that started the turn), or "". */
export function lastUserMessage(messages: ReadonlyArray<{ role: string; content: unknown }>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user") return typeof m.content === "string" ? m.content : "";
  }
  return "";
}

const STORED_BLOCK = /\n\n\*\*Sources\*\*\n((?:\d{1,3}\. \[[^\]\n]*\]\(https?:\/\/[^\s)]+\)\n?)+)\s*$/;
const STORED_LINE = /^(\d{1,3})\. \[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\)$/;

/**
 * A stored reply split into its text and the sources list saved after it (src/web-tool/tools.ts
 * sourcesMarkdown: "\n\n**Sources**\n1. [title](https://…)"). No list: the text as it is.
 */
export function splitStoredSources(content: string): { text: string; sources: WebSource[] } {
  const m = STORED_BLOCK.exec(content);
  if (!m) return { text: content, sources: [] };
  const sources: WebSource[] = [];
  for (const line of m[1].split("\n")) {
    const s = STORED_LINE.exec(line.trim());
    if (s) sources.push({ n: Number(s[1]), title: s[2] || s[3], url: s[3] });
  }
  return sources.length ? { text: content.slice(0, m.index), sources } : { text: content, sources: [] };
}

/**
 * The same two functions for the browser pages (chat.ts, bots.ts), kept in step with the ones above
 * by tests/web-tool/sources-display.test.ts.
 */
export const SOURCES_DISPLAY_JS = String.raw`
    /* Web sources stay hidden unless asked for (src/web-tool/sources-display.ts). */
    function asksForSources(userText) {
      return /\b(?:sources?|citations?|cite|references?|links?)\b/i.test(String(userText == null ? "" : userText));
    }
    function splitStoredSources(content) {
      content = String(content || "");
      var m = /\n\n\*\*Sources\*\*\n((?:\d{1,3}\. \[[^\]\n]*\]\(https?:\/\/[^\s)]+\)\n?)+)\s*$/.exec(content);
      if (!m) return { text: content, sources: [] };
      var sources = [];
      var lines = m[1].split("\n");
      for (var i = 0; i < lines.length; i++) {
        var s = /^(\d{1,3})\. \[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\)$/.exec(lines[i].trim());
        if (s) sources.push({ n: Number(s[1]), title: s[2] || s[3], url: s[3] });
      }
      return sources.length ? { text: content.slice(0, m.index), sources: sources } : { text: content, sources: [] };
    }
    /**
     * The quiet web line under a reply ("3 searches · 2 pages · 1.9 cSats"), with a "Sources" link
     * that opens the numbered list in place (and closes it again). open: start open (asked for).
     */
    function webSourcesBox(sources, footer, open) {
      var list = [];
      for (var i = 0; i < (sources || []).length; i++) if (/^https?:\/\//i.test(String(sources[i].url || ""))) list.push(sources[i]);
      if (!list.length && !footer) return null;
      var box = document.createElement("div");
      box.className = "msg-sources";
      var line = document.createElement("div");
      line.className = "msg-meta msg-sources-line";
      if (footer) line.appendChild(document.createTextNode(footer));
      var ol = null;
      if (list.length) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "msg-sources-toggle";
        btn.textContent = "Sources";
        btn.setAttribute("aria-expanded", open ? "true" : "false");
        if (footer) line.appendChild(document.createTextNode(" · "));
        line.appendChild(btn);
        ol = document.createElement("ol");
        ol.hidden = !open;
        for (var j = 0; j < list.length; j++) {
          var src = list[j];
          var li = document.createElement("li");
          li.value = Number(src.n) || (j + 1);
          var a = document.createElement("a");
          a.href = src.url; a.target = "_blank"; a.rel = "noopener noreferrer";
          a.textContent = src.title || src.url;
          li.appendChild(a);
          var host = document.createElement("span");
          host.className = "src-host";
          try { host.textContent = new URL(src.url).hostname.replace(/^www\./, ""); } catch (e) {}
          li.appendChild(host);
          ol.appendChild(li);
        }
        btn.addEventListener("click", function() {
          var show = ol.hidden;
          ol.hidden = !show;
          btn.setAttribute("aria-expanded", show ? "true" : "false");
        });
      }
      box.appendChild(line);
      if (ol) box.appendChild(ol);
      return box;
    }
    /** The same as HTML for pages drawn as strings (needs the page's escapeHtml): a "Sources" disclosure. */
    function webSourcesHtml(sources, open) {
      var items = "";
      for (var i = 0; i < (sources || []).length; i++) {
        var s = sources[i];
        if (!/^https?:\/\//i.test(String(s.url || ""))) continue;
        items += '<li value="' + (Number(s.n) || i + 1) + '"><a href="' + escapeHtml(s.url) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(s.title || s.url) + "</a></li>";
      }
      if (!items) return "";
      return '<details class="msg-sources"' + (open ? " open" : "") + '><summary class="msg-sources-toggle">Sources</summary><ol>' + items + "</ol></details>";
    }
`;

/** The sources box's look, for pages that use webSourcesBox (chat's WEB_TOGGLE_CSS has its own copy). */
export const SOURCES_DISPLAY_CSS = `
      .msg-sources { margin-top:8px; font-size:12.5px; line-height:1.5; }
      .msg-sources ol { margin:4px 0 0; padding-left:22px; }
      .msg-sources ol[hidden] { display:none; }
      .msg-sources a { color:var(--brand); word-break:break-word; }
      .msg-sources .src-host { color:var(--muted); margin-left:6px; }
      .msg-sources-toggle { background:none; border:none; padding:0; min-height:0; font:inherit; color:var(--muted); text-decoration:underline; text-underline-offset:2px; cursor:pointer; }
      .msg-sources-toggle:hover { color:var(--text); }
      details.msg-sources > summary { display:inline; list-style:none; }
      details.msg-sources > summary::-webkit-details-marker { display:none; }
`;
