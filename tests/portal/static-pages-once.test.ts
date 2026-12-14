import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerPortalPages } from "../../src/portal/pages/index.js";
import { registerPortalSecurity } from "../../src/portal/security.js";
import { once } from "../../src/portal/pages/once.js";
import { PgWorkspaceStore } from "../../src/portal/cloud-workspaces/store.js";

// Counts Markdown renders, so the tests can see a cached page is not rebuilt on the next request.
const markdownRenders = vi.hoisted(() => ({ n: 0 }));
vi.mock("../../src/portal/legal/markdown.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../src/portal/legal/markdown.js")>();
  return { ...mod, renderMarkdown: (...args: Parameters<typeof mod.renderMarkdown>) => (markdownRenders.n++, mod.renderMarkdown(...args)) };
});

const CACHED_PAGES = ["/terms", "/privacy", "/acceptable-use", "/host-agreement", "/bluetooth", "/portal/settings", "/portal/settings/compute", "/portal/settings/plan", "/portal/settings/plans", "/portal/settings/network", "/portal/settings/world", "/portal/settings/social", "/portal/settings/nodes", "/portal/settings/admin", "/portal/settings/revenue", "/portal/reviews"];

describe("static pages are rendered once", () => {
  it("once() renders on the first call only", () => {
    let n = 0;
    const page = once(() => `page ${++n}`);
    expect(n).toBe(0);
    expect(page()).toBe("page 1");
    expect(page()).toBe("page 1");
    expect(n).toBe(1);
  });

  it("serves the same HTML on repeated requests to the static pages", async () => {
    const app = Fastify();
    registerPortalPages(app);
    for (const url of CACHED_PAGES) {
      const a = await app.inject({ method: "GET", url });
      const b = await app.inject({ method: "GET", url });
      expect(a.statusCode, url).toBe(200);
      expect(a.headers["content-type"], url).toMatch(/text\/html/);
      expect(b.body, url).toBe(a.body);
    }
    await app.close();
  });

  it("renders a legal page's and /bluetooth's Markdown on the first request only", async () => {
    const app = Fastify();
    registerPortalPages(app);
    for (const url of ["/host-agreement", "/bluetooth"]) {
      await app.inject({ method: "GET", url });
      const after = markdownRenders.n;
      expect((await app.inject({ method: "GET", url })).statusCode, url).toBe(200);
      await app.inject({ method: "GET", url });
      expect(markdownRenders.n, url).toBe(after);
    }
    await app.close();
  });

  it("gives every response of a cached page its own CSP nonce", async () => {
    const app = Fastify();
    await registerPortalSecurity(app, { publicOrigin: "https://edgecoder.io", trustedOrigins: [] });
    registerPortalPages(app);
    await app.ready();
    for (const url of CACHED_PAGES) {
      const nonces: string[] = [];
      for (let i = 0; i < 2; i++) {
        const res = await app.inject({ method: "GET", url });
        expect(res.statusCode, url).toBe(200);
        const nonce = /'nonce-([A-Za-z0-9+/=]{20,})'/.exec(String(res.headers["content-security-policy"]))?.[1];
        expect(nonce, url).toBeTruthy();
        expect(res.body, url).toContain(`nonce="${nonce}"`);
        expect(res.body, url).not.toContain("csp-nonce-marker");
        nonces.push(nonce!);
      }
      expect(nonces[1], url).not.toBe(nonces[0]);
    }
    await app.close();
  });
});

describe("PgWorkspaceStore.listLiveForUser", () => {
  it("reads only the account's live rows (no scan of every live workspace)", async () => {
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const pool = { query: async (sql: string, values?: unknown[]) => (queries.push({ sql, values }), { rows: [] }) } as never;
    expect(await new PgWorkspaceStore(pool).listLiveForUser("u1")).toEqual([]);
    expect(queries).toHaveLength(1);
    expect(queries[0]!.sql).toMatch(/WHERE user_id = \$1 AND state <> 'destroyed'/);
    expect(queries[0]!.values).toEqual(["u1"]);
  });
});
