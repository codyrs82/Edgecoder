import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { cloudRepoList, registerCodeRoutes } from "../../src/portal/routes/code.js";

/*
 * The New session pickers in the Mac and iPhone apps: the repositories and branches the account's
 * own GitHub connection can read. Signed in only; the token goes only to api.github.com.
 */
type Call = { url: string; auth: string | null };

function build(opts: { token?: string | null; failover?: boolean; github?: (url: string) => { status: number; body: unknown } } = {}) {
  const calls: Call[] = [];
  const app = Fastify();
  const githubFetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, auth: (init?.headers as Record<string, string>)?.authorization ?? null });
    const r = opts.github ? opts.github(url) : { status: 200, body: [] };
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  registerCodeRoutes(app, {
    PORTAL_SERVICE_TOKEN: "",
    EXTERNAL_HTTP_TIMEOUT_MS: 1000,
    discoverCoordinatorUrlsForPortal: async () => [],
    getCurrentUser: async (req) => (req.headers.authorization === "Bearer good" ? { userId: "u1" } : null),
    store: null,
    codeFailover: opts.failover === false ? null : ({ enabled: true, attach: () => undefined } as never),
    githubToken: async (userId) => (userId === "u1" ? (opts.token === undefined ? "gho_secret" : opts.token) : null),
    githubFetch,
  });
  return { app, calls };
}
const auth = { authorization: "Bearer good" };

describe("cloudRepoList", () => {
  it("keeps valid, unarchived repositories, newest push first, filtered by the search", () => {
    const list = cloudRepoList([
      { full_name: "me/old", default_branch: "main", private: false, pushed_at: "2026-01-01T00:00:00Z" },
      { full_name: "me/new", default_branch: "dev", private: true, pushed_at: "2026-11-01T00:00:00Z" },
      { full_name: "me/archived", archived: true },
      { full_name: "not a repo" },
      null,
    ]);
    expect(list).toEqual([
      { fullName: "me/new", defaultBranch: "dev", private: true, pushedAtMs: Date.parse("2026-11-01T00:00:00Z") },
      { fullName: "me/old", defaultBranch: "main", private: false, pushedAtMs: Date.parse("2026-01-01T00:00:00Z") },
    ]);
    expect(cloudRepoList([{ full_name: "me/Edgecoder" }, { full_name: "me/notes" }], "edge").map((r) => r.fullName)).toEqual(["me/Edgecoder"]);
    expect(cloudRepoList({ message: "Bad credentials" })).toEqual([]);
  });
});

describe("GET /portal/api/code/cloud/repos", () => {
  it("needs a signed-in user", async () => {
    const { app, calls } = build();
    const r = await app.inject({ method: "GET", url: "/portal/api/code/cloud/repos" });
    expect(r.statusCode).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("lists the account's repositories with its own GitHub token, no-store", async () => {
    const { app, calls } = build({ github: () => ({ status: 200, body: [{ full_name: "me/app", default_branch: "main", pushed_at: "2026-11-01T00:00:00Z" }] }) });
    const r = await app.inject({ method: "GET", url: "/portal/api/code/cloud/repos", headers: auth });
    expect(r.statusCode).toBe(200);
    expect(r.headers["cache-control"]).toContain("no-store");
    expect(r.json().repos).toEqual([{ fullName: "me/app", defaultBranch: "main", private: false, pushedAtMs: Date.parse("2026-11-01T00:00:00Z") }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url.startsWith("https://api.github.com/user/repos?")).toBe(true);
    expect(calls[0].auth).toBe("Bearer gho_secret");
    expect(r.body).not.toContain("gho_secret");
  });

  it("says to connect GitHub when the account has no connection, or it expired", async () => {
    const none = build({ token: null });
    const a = await none.app.inject({ method: "GET", url: "/portal/api/code/cloud/repos", headers: auth });
    expect(a.statusCode).toBe(409);
    expect(a.json().error).toBe("no_token");
    expect(none.calls).toHaveLength(0);
    const expired = build({ github: () => ({ status: 401, body: { message: "Bad credentials" } }) });
    const b = await expired.app.inject({ method: "GET", url: "/portal/api/code/cloud/repos", headers: auth });
    expect(b.statusCode).toBe(409);
    expect(b.json()).toMatchObject({ error: "no_token", message: expect.stringContaining("Connect GitHub again") });
  });

  it("works where cloud sessions are off (bits use it), and GitHub errors are a 502", async () => {
    const off = build({ failover: false, github: () => ({ status: 200, body: [{ full_name: "me/app" }] }) });
    const listed = await off.app.inject({ method: "GET", url: "/portal/api/code/cloud/repos", headers: auth });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().repos.map((r: { fullName: string }) => r.fullName)).toEqual(["me/app"]);
    const down = build({ github: () => ({ status: 500, body: {} }) });
    const r = await down.app.inject({ method: "GET", url: "/portal/api/code/cloud/repos", headers: auth });
    expect(r.statusCode).toBe(502);
    expect(r.json().error).toBe("github_unavailable");
  });
});

describe("GET /portal/api/code/cloud/repos/:owner/:name/branches", () => {
  it("lists branches, the default first and the cloud's work branches last", async () => {
    const { app, calls } = build({
      github: (url) =>
        url.endsWith("/repos/me/app")
          ? { status: 200, body: { default_branch: "main" } }
          : { status: 200, body: [{ name: "edgecoder/cloud/abc" }, { name: "feature" }, { name: "main" }] },
    });
    const r = await app.inject({ method: "GET", url: "/portal/api/code/cloud/repos/me/app/branches", headers: auth });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ defaultBranch: "main", branches: ["main", "feature", "edgecoder/cloud/abc"] });
    expect(calls.map((c) => c.url)).toEqual(["https://api.github.com/repos/me/app", "https://api.github.com/repos/me/app/branches?per_page=100"]);
  });

  it("refuses a malformed repository and says when GitHub doesn't show it", async () => {
    const { app, calls } = build({ github: () => ({ status: 404, body: { message: "Not Found" } }) });
    const bad = await app.inject({ method: "GET", url: "/portal/api/code/cloud/repos/-x/a%20b/branches", headers: auth });
    expect(bad.statusCode).toBe(400);
    expect(calls).toHaveLength(0);
    const missing = await app.inject({ method: "GET", url: "/portal/api/code/cloud/repos/me/secret/branches", headers: auth });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe("unknown_repo");
  });
});

describe("cloud sessions with no repository (routes)", () => {
  function withFailover(github: (url: string) => { status: number; body: unknown } = () => ({ status: 200, body: { permissions: { push: true } } })) {
    const created: unknown[] = [];
    const attached: unknown[] = [];
    const app = Fastify();
    registerCodeRoutes(app, {
      PORTAL_SERVICE_TOKEN: "",
      EXTERNAL_HTTP_TIMEOUT_MS: 1000,
      discoverCoordinatorUrlsForPortal: async () => [],
      getCurrentUser: async (req) => (req.headers.authorization === "Bearer good" ? { userId: "u1" } : null),
      store: null,
      codeFailover: {
        enabled: true,
        attach: () => undefined,
        createCloudSession: async (_u: string, input: unknown) => (created.push(input), { status: 201, body: { sessionId: "s1", agentId: "cloud-workspaces" } }),
        attachRepo: async (_u: string, id: string, input: unknown) => (attached.push([id, input]), { status: 200, body: { repo: "me/app", pushed: true } }),
      } as never,
      githubToken: async () => "gho_secret",
      githubFetch: (async (input: string | URL) => {
        const r = github(String(input));
        return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    });
    return { app, created, attached };
  }
  const SID = "11111111-2222-4333-8444-555555555555";

  it("POST /portal/api/code/cloud/sessions takes no repo", async () => {
    const t = withFailover();
    const r = await t.app.inject({ method: "POST", url: "/portal/api/code/cloud/sessions", headers: auth, payload: { text: "Make a page" } });
    expect(r.statusCode).toBe(201);
    expect(t.created).toEqual([expect.objectContaining({ text: "Make a page" })]);
    expect((t.created[0] as { repo?: string }).repo).toBeUndefined();
  });

  it("choose a repo to push: owner/repo or a GitHub URL, only one the account can push to", async () => {
    const t = withFailover();
    expect((await t.app.inject({ method: "POST", url: `/portal/api/code/cloud/sessions/${SID}/repo`, payload: { repo: "me/app" } })).statusCode).toBe(401);
    expect((await t.app.inject({ method: "POST", url: `/portal/api/code/cloud/sessions/${SID}/repo`, headers: auth, payload: { repo: "nope" } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: "POST", url: `/portal/api/code/cloud/sessions/not-a-uuid/repo`, headers: auth, payload: { repo: "me/app" } })).statusCode).toBe(400);
    const ok = await t.app.inject({ method: "POST", url: `/portal/api/code/cloud/sessions/${SID}/repo`, headers: auth, payload: { repo: "https://github.com/me/app.git" } });
    expect(ok.statusCode).toBe(200);
    expect(t.attached).toEqual([[SID, { repo: "me/app" }]]);
    const ro = withFailover(() => ({ status: 200, body: { permissions: { push: false } } }));
    const r = await ro.app.inject({ method: "POST", url: `/portal/api/code/cloud/sessions/${SID}/repo`, headers: auth, payload: { repo: "me/app" } });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe("no_push");
    expect(ro.attached).toHaveLength(0);
  });
});
