import { describe, expect, it } from "vitest";
import { htmlToText, pdfToText } from "../../src/web-tool/extract.js";

/*
 * M2: htmlToText ran lazy regexes (`<!--[\s\S]*?-->`, `<tag\b[^>]*>[\s\S]*?</tag>`, ...) that go
 * quadratic on an opener repeated without its closer: a 2 MB page of "<!--" held a coordinator's
 * event loop for minutes. Every shape here must finish well under a second at 2 MB.
 */
const MB2 = 2 * 1024 * 1024;
const shapes: Record<string, string> = {
  comment: "<!--".repeat(500_000),
  cdata: "<![CDATA[".repeat(MB2 / 9),
  title: "<title>".repeat(MB2 / 7),
  titleOpen: "<title".repeat(MB2 / 6),
  head: "<head>".repeat(MB2 / 6),
  script: "<script>".repeat(MB2 / 8),
  scriptOpen: "<script ".repeat(MB2 / 8),
  main: "<main>".repeat(MB2 / 6),
  heading: "<h2>".repeat(MB2 / 4),
  h1: "<h1 ".repeat(MB2 / 4),
  lt: "<".repeat(MB2),
  li: "<li ".repeat(MB2 / 4),
  mixed: "<div><!--<script><h3><svg ".repeat(MB2 / 26),
};

describe("htmlToText is linear on hostile pages", () => {
  for (const [name, html] of Object.entries(shapes)) {
    it(`${name} (${(html.length / 1024 / 1024).toFixed(1)} MB)`, () => {
      const t0 = performance.now();
      htmlToText(html);
      expect(performance.now() - t0).toBeLessThan(name === "comment" ? 200 : 1000);
    });
  }

  it("a PDF of repeated dictionary openers is linear too", () => {
    const buf = Buffer.from("%PDF-1.4\n" + "<<".repeat(MB2 / 2), "latin1");
    const t0 = performance.now();
    pdfToText(buf);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

describe("htmlToText keeps its output", () => {
  it("comments, CDATA, head, scripts and navigation go; main text, headings, lists stay", () => {
    const page = `<!doctype html><html><head><title>The &amp; Title</title><style>x{}</style></head><body>
      <!-- a comment <p>hidden</p> --><nav><a>Home</a></nav>
      <SCRIPT type="x">alert(1)</SCRIPT><svg/><p>Intro <b>bold</b>.</p>
      <main><h2 class="x">Section <i>two</i></h2><p>${"Words in the main region. ".repeat(12)}</p>
      <ul><li>one<li>two</ul><table><tr><td>a</td><td>b</td></tr></table><![CDATA[gone]]></main>
      <footer>foot</footer></body></html>`;
    const r = htmlToText(page);
    expect(r.title).toBe("The & Title");
    expect(r.text).toContain("## Section two");
    expect(r.text).toContain("- one");
    expect(r.text).toContain("a | b");
    expect(r.text).not.toMatch(/hidden|alert|Home|foot|gone|Intro/);
  });

  it("an unclosed dropped element drops only its tag; an unclosed comment drops the rest", () => {
    expect(htmlToText("<p>before</p><form action=x><p>kept</p>").text).toContain("kept");
    expect(htmlToText("<p>before</p><!-- never closed <p>after</p>").text).toBe("before");
    expect(htmlToText("<h1>Heading</h1><p>body</p>").title).toBe("Heading");
  });
});

describe("pdfToText still reads nested stream dictionaries", () => {
  it("a Flate stream whose dictionary nests another", async () => {
    const { deflateSync } = await import("node:zlib");
    const z = deflateSync(Buffer.from("BT /F1 12 Tf (Quarterly revenue grew by twelve percent overall) Tj ET"));
    const pdf = Buffer.concat([Buffer.from(`%PDF-1.4\n2 0 obj << /Length ${z.length} /Filter /FlateDecode /DecodeParms << /Columns 1 >> >>\nstream\n`), z, Buffer.from("\nendstream\nendobj\n%%EOF")]);
    expect(pdfToText(pdf)?.text).toContain("Quarterly revenue");
  });
});
