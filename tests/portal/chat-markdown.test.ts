import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerPortalPages } from "../../src/portal/pages/index.js";
import { escapeHtml } from "../../src/portal/pages/escape.js";

/* The web chat's Markdown (pages/chat.ts renderMarkdown): lists, code fences, and escaping first. */
async function render(): Promise<(t: string) => string> {
  const app = Fastify();
  registerPortalPages(app);
  const html = (await app.inject({ url: "/portal/chat" })).body;
  await app.close();
  const script = [...html.matchAll(/<script nonce="[^"]*">([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes("function renderMarkdown(text)"))!;
  const fn = /function renderMarkdown\(text\) \{[\s\S]*?\n    \}/.exec(script)![0];
  return new Function("escapeHtml", `${fn}; return renderMarkdown;`)(escapeHtml) as (t: string) => string;
}

describe("web chat Markdown", () => {
  it("turns consecutive - / * lines into one <ul> and numbered lines into an <ol>", async () => {
    const r = await render();
    expect(r("Pick one:\n- **Auto**: any model\n* Yours: free\n\nThen:\n1. Open it\n2. Choose")).toBe(
      "Pick one:<ul><li><strong>Auto</strong>: any model</li><li>Yours: free</li></ul>Then:<ol><li>Open it</li><li>Choose</li></ol>",
    );
    expect(r("3. third\n4. fourth")).toBe('<ol start="3"><li>third</li><li>fourth</li></ol>');
    expect(r("a\nb")).toBe("a<br>b");
    // Emphasis doesn't run across lines.
    expect(r("2 * 3\nis 6 * 1")).toBe("2 * 3<br>is 6 * 1");
  });

  it("renders code fences as <pre> (the language line dropped) and inline code, untouched by the rest", async () => {
    const r = await render();
    const out = r("Run:\n```bash\nnpm test -- *a* **b**\n- not a list\n```\nand `x*y*z`.");
    expect(out).toMatch(/^Run:<br><pre id="codeblock-[a-z0-9]+"><button class="code-copy-btn" data-copy-block="codeblock-[a-z0-9]+">Copy<\/button><code data-lang="bash">npm test -- \*a\* \*\*b\*\*\n- not a list<\/code><\/pre><br>and <code>x\*y\*z<\/code>\.$/);
  });

  it("escapes everything first: markup in text, lists and code stays text", async () => {
    const r = await render();
    const out = r('- <img src=x onerror=alert(1)>\n```\n<script>alert(1)</script>\n```\n`<b>`');
    expect(out).not.toMatch(/<img|<script|<b>/);
    expect(out).toContain("<li>&lt;img src=x onerror=alert(1)&gt;</li>");
    expect(out).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(r("```js\" onclick=\"x\n1\n```")).not.toContain('onclick="x');
  });
});
