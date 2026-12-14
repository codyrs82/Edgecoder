import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerPortalPages } from "../../src/portal/pages/index.js";
import { once } from "../../src/portal/pages/once.js";
import { PgWorkspaceStore } from "../../src/portal/cloud-workspaces/store.js";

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
    for (const url of ["/terms", "/bluetooth", "/portal/settings", "/portal/settings/compute", "/portal/settings/plan", "/portal/settings/plans", "/portal/settings/nodes", "/portal/settings/admin", "/portal/settings/revenue", "/portal/reviews"]) {
      const a = await app.inject({ method: "GET", url });
      const b = await app.inject({ method: "GET", url });
      expect(a.statusCode, url).toBe(200);
      expect(a.headers["content-type"], url).toMatch(/text\/html/);
      expect(b.body, url).toBe(a.body);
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
