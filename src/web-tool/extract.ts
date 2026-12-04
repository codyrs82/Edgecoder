// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Readable text from a fetched page, without dependencies: the title and the main text of HTML
 * (scripts, styles, navigation, headers, footers, forms and asides dropped; headings, paragraphs,
 * list items and table rows kept as lines), JSON pretty-printed, plain text as it is, and the text
 * of simple PDFs (uncompressed or Flate streams with Tj/TJ text; anything else is refused).
 */

import { inflateSync } from "node:zlib";

/** Longest text a page read returns (characters). */
export const PAGE_TEXT_MAX_CHARS = 20_000;

export interface PageText {
  title: string;
  text: string;
  /** The text was cut at PAGE_TEXT_MAX_CHARS. */
  truncated: boolean;
}

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™", middot: "·", bull: "•",
  laquo: "«", raquo: "»", deg: "°", euro: "€", pound: "£", yen: "¥", cent: "¢", times: "×", divide: "÷",
};

/** Decode HTML character references (named ones above, decimal and hex). */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    return NAMED[ref.toLowerCase()] ?? m;
  });
}

/** Whitespace tidied: no runs of spaces, at most one blank line between blocks. */
function tidy(s: string): string {
  return s
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v ]+/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function cap(title: string, text: string): PageText {
  const truncated = text.length > PAGE_TEXT_MAX_CHARS;
  return { title: title.slice(0, 300), text: truncated ? `${text.slice(0, PAGE_TEXT_MAX_CHARS)}\n\n[… cut at ${PAGE_TEXT_MAX_CHARS.toLocaleString("en-US")} characters]` : text, truncated };
}

/** Elements dropped with everything inside them. */
const DROP = ["script", "style", "noscript", "template", "svg", "canvas", "iframe", "object", "nav", "header", "footer", "aside", "form", "button", "select", "dialog", "menu"];

/*
 * Linear scanning (M2). Lazy regexes such as `<!--[\s\S]*?-->` or `<tag\b[^>]*>[\s\S]*?</tag>`
 * rescan to the end of the page from every opener that has no closer, so a 2 MB page of "<!--"
 * took minutes. Elements are found with indexOf, always moving forward: each pass is O(n).
 */

const isNameChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_:-]/.test(c);

/** Where `<tag` (a whole tag name, any case) next starts at or after `from` in `lower`, or -1. */
function findOpen(lower: string, tag: string, from: number): number {
  const needle = `<${tag}`;
  for (let i = lower.indexOf(needle, from); i >= 0; i = lower.indexOf(needle, i + 1)) {
    if (!isNameChar(lower[i + needle.length])) return i;
  }
  return -1;
}

/** `</tag` followed by optional whitespace and `>`: [start, end) of the next one at or after `from`, or null. */
function findClose(lower: string, tag: string, from: number): [number, number] | null {
  const needle = `</${tag}`;
  for (let i = lower.indexOf(needle, from); i >= 0; i = lower.indexOf(needle, i + 1)) {
    let j = i + needle.length;
    while (j < lower.length && /\s/.test(lower[j])) j++;
    if (lower[j] === ">") return [i, j + 1];
  }
  return null;
}

interface Element { start: number; innerStart: number; innerEnd: number; end: number }

/**
 * Each `<tag ...>...</tag>` in order, an opener paired with the first closer after it (what a
 * lazy regex matched). An opener with no closer is yielded with innerStart === end (the tag alone),
 * an opener with no `>` ends the scan (nothing after it can be a tag of this kind either).
 */
function* elements(html: string, tag: string): Generator<Element> {
  const lower = html.toLowerCase();
  let from = 0;
  while (from < html.length) {
    const start = findOpen(lower, tag, from);
    if (start < 0) return;
    const gt = html.indexOf(">", start);
    if (gt < 0) return;
    const close = findClose(lower, tag, gt + 1);
    if (!close) {
      yield { start, innerStart: gt + 1, innerEnd: gt + 1, end: gt + 1 };
      from = gt + 1;
      // No closer anywhere after here: the rest are openers alone.
      for (let s = findOpen(lower, tag, from); s >= 0; s = findOpen(lower, tag, from)) {
        const g = html.indexOf(">", s);
        if (g < 0) return;
        yield { start: s, innerStart: g + 1, innerEnd: g + 1, end: g + 1 };
        from = g + 1;
      }
      return;
    }
    yield { start, innerStart: gt + 1, innerEnd: close[0], end: close[1] };
    from = close[1];
  }
}

/** The first `<tag>...</tag>` (closed) element's inner HTML, or null. */
function firstInner(html: string, tag: string): string | null {
  for (const e of elements(html, tag)) if (e.innerStart !== e.end) return html.slice(e.innerStart, e.innerEnd);
  return null;
}

/** Replace each element of `tag` (an opener alone when unclosed) with what `fn` returns. */
function replaceElements(html: string, tag: string, fn: (inner: string, closed: boolean) => string): string {
  const out: string[] = [];
  let last = 0;
  for (const e of elements(html, tag)) {
    out.push(html.slice(last, e.start), fn(html.slice(e.innerStart, e.innerEnd), e.innerStart !== e.end));
    last = e.end;
  }
  if (last === 0) return html;
  out.push(html.slice(last));
  return out.join("");
}

/** Everything from `open` to the next `close` replaced by a space; an unclosed `open` drops the rest. */
function dropBetween(html: string, open: string, close: string): string {
  const out: string[] = [];
  let last = 0;
  for (let i = html.indexOf(open); i >= 0; ) {
    out.push(html.slice(last, i), " ");
    const j = html.indexOf(close, i + open.length);
    if (j < 0) return out.join("");
    last = j + close.length;
    i = html.indexOf(open, last);
  }
  out.push(html.slice(last));
  return out.join("");
}

function dropElements(html: string, tags: string[]): string {
  let out = html;
  for (const tag of tags) out = replaceElements(out, tag, () => " ");
  return out;
}

/** The inner HTML of the largest <main> or <article>, when the page has one with real text. */
function mainRegion(html: string): string | null {
  let best: string | null = null;
  for (const tag of ["main", "article"]) {
    for (const e of elements(html, tag)) {
      if (e.innerStart === e.end) continue;
      const inner = html.slice(e.innerStart, e.innerEnd);
      if (stripTags(inner, " ").trim().length > 200 && (!best || inner.length > best.length)) best = inner;
    }
    if (best) return best;
  }
  return best;
}

/**
 * Tags replaced by `sep`. `/<[^>]*>/g` is linear only while a `>` follows: after the last `>` no
 * `<` can start a tag, so the regex runs on the part before it and the rest is kept as it is.
 */
function stripTags(s: string, sep: string): string {
  return onTagPart(s, (h) => h.replace(/<[^>]*>/g, sep));
}

/** Apply `fn` (tag regexes of the form `<...[^>]*>`) to the part of `s` up to its last `>`. */
function onTagPart(s: string, fn: (head: string) => string): string {
  const lastGt = s.lastIndexOf(">");
  if (lastGt < 0) return s;
  return fn(s.slice(0, lastGt + 1)) + s.slice(lastGt + 1);
}

/** Title and main text of an HTML page. */
export function htmlToText(html: string): PageText {
  let s = dropBetween(dropBetween(html, "<!--", "-->"), "<![CDATA[", "]]>");
  const titleInner = firstInner(s, "title");
  let title = titleInner !== null ? tidy(decodeEntities(stripTags(titleInner, ""))).replace(/\n/g, " ") : "";
  s = replaceElements(s, "head", () => " ");
  s = dropElements(s, DROP);
  s = mainRegion(s) ?? s;
  if (!title) {
    const h1 = firstInner(s, "h1");
    if (h1 !== null) title = tidy(decodeEntities(stripTags(h1, ""))).replace(/\n/g, " ");
  }
  for (let level = 1; level <= 6; level++) {
    s = replaceElements(s, `h${level}`, (inner, closed) =>
      closed ? `\n\n${"#".repeat(level)} ${stripTags(inner, " ").replace(/\s+/g, " ").trim()}\n\n` : " "
    );
  }
  s = onTagPart(s, (h) =>
    h
      .replace(/<li\b[^>]*>/gi, "\n- ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|section|article|main|blockquote|pre|ul|ol|table|tr|dl|dt|dd|figure|figcaption|h[1-6])\s*>/gi, "\n\n")
      .replace(/<(p|div|section|blockquote|pre|tr|dt|dd|figure)\b[^>]*>/gi, "\n")
      .replace(/<\/t[dh]\s*>/gi, " | ")
      // Inline elements join their text to the words around them ("<b>bold</b>." stays "bold.").
      .replace(/<\/?(?:a|b|i|u|s|em|strong|span|code|small|sup|sub|abbr|mark|q|cite|time|kbd|var|bdi|bdo|data|font)\b[^>]*>/gi, "")
      .replace(/<[^>]*>/g, " ")
  );
  const text = tidy(decodeEntities(s)).replace(/ \|\s*$/gm, "");
  return cap(title, text);
}

/** JSON pretty-printed (or as it came when it doesn't parse). */
export function jsonToText(raw: string): PageText {
  try {
    return cap("", JSON.stringify(JSON.parse(raw), null, 2));
  } catch {
    return cap("", raw.trim());
  }
}

export function plainToText(raw: string): PageText {
  return cap("", tidy(raw));
}

// ---------------------------------------------------------------------------
// PDF: the text-showing operators of simple PDFs
// ---------------------------------------------------------------------------

/** A PDF literal string's bytes as text ((…) with escapes). */
function pdfLiteral(s: string): string {
  return s.replace(/\\([nrtbf()\\]|[0-7]{1,3}|\r?\n)/g, (_m, e: string) => {
    if (/^[0-7]+$/.test(e)) return String.fromCharCode(parseInt(e, 8));
    return ({ n: "\n", r: "", t: " ", b: "", f: "", "(": "(", ")": ")", "\\": "\\" } as Record<string, string>)[e] ?? "";
  });
}

/** The text a content stream shows: (…) Tj, ' and ", [(…) n (…)] TJ, with line breaks at T*, Td, TD. */
function pdfStreamText(content: string): string {
  const out: string[] = [];
  const re = /\((?:\\.|[^\\)])*\)\s*(?:Tj|'|")|\[((?:\((?:\\.|[^\\)])*\)|[^\]])*)\]\s*TJ|T\*|-?[\d.]+\s+-?[\d.]+\s+T[dD]|ET/g;
  for (const m of content.matchAll(re)) {
    const tok = m[0];
    if (tok === "T*" || /T[dD]$/.test(tok) || tok === "ET") {
      out.push("\n");
      continue;
    }
    if (tok.startsWith("[")) {
      for (const part of (m[1] ?? "").matchAll(/\((?:\\.|[^\\)])*\)|-?\d+(?:\.\d+)?/g)) {
        const p = part[0];
        if (p.startsWith("(")) out.push(pdfLiteral(p.slice(1, -1)));
        else if (Number(p) < -200) out.push(" ");
      }
      continue;
    }
    const lit = /^\(((?:\\.|[^\\)])*)\)/.exec(tok);
    if (lit) out.push(pdfLiteral(lit[1]));
  }
  return out.join("");
}

/**
 * The text of a simple PDF: each stream (Flate-decoded when it says so) scanned for text
 * operators. Fonts with custom encodings (most CID fonts) come out as noise or nothing; then null.
 */
/** Where the `<<` matching the `>>` ending at `close` starts (nested dictionaries balanced), or -1; looks back at most 64 KB. */
function dictStart(raw: string, close: number): number {
  let depth = 0;
  for (let i = close, stop = Math.max(0, close - 65_536); i > stop; i--) {
    if (raw[i] === ">" && raw[i - 1] === ">") { depth++; i--; }
    else if (raw[i] === "<" && raw[i - 1] === "<") { depth--; i--; if (depth === 0) return i; }
  }
  return -1;
}

export function pdfToText(buf: Buffer): PageText | null {
  if (buf.subarray(0, 5).toString("latin1") !== "%PDF-") return null;
  const raw = buf.toString("latin1");
  const parts: string[] = [];
  // Each "stream" keyword with the dictionary just before it, found with indexOf (M2: the lazy
  // `<<[\s\S]*?>>\s*stream` regex was quadratic on a file of "<<").
  for (let at = raw.indexOf("stream"); at >= 0; at = raw.indexOf("stream", at + 6)) {
    const nl = raw[at + 6] === "\r" && raw[at + 7] === "\n" ? at + 8 : raw[at + 6] === "\n" ? at + 7 : -1;
    if (nl < 0 || raw.startsWith("end", at - 3)) continue;
    let k = at - 1;
    while (k >= 0 && /\s/.test(raw[k])) k--;
    if (raw[k] !== ">" || raw[k - 1] !== ">") continue;
    const open = dictStart(raw, k);
    if (open < 0) continue;
    const start = nl;
    const end = raw.indexOf("endstream", start);
    if (end < 0) break;
    const dict = raw.slice(open + 2, k - 1);
    let data = buf.subarray(start, end);
    if (/\/FlateDecode/.test(dict)) {
      try {
        data = inflateSync(data);
      } catch {
        continue;
      }
    } else if (/\/Filter/.test(dict)) continue; // other filters (images, LZW, ...) aren't text we can read
    const text = pdfStreamText(data.toString("latin1"));
    if (text.trim()) parts.push(text);
  }
  const titleMatch = /\/Title\s*\(((?:\\.|[^\\)])*)\)/.exec(raw);
  const text = tidy(parts.join("\n"));
  // Mostly readable characters, or it's an encoding we can't map.
  const readable = text.replace(/[^\p{L}\p{N}\p{P}\s]/gu, "").length;
  if (text.length < 20 || readable / text.length < 0.85) return null;
  return cap(titleMatch ? pdfLiteral(titleMatch[1]).trim() : "", text);
}
