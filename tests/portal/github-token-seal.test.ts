import { describe, expect, it } from "vitest";
import { BotSecrets } from "../../src/portal/cloud-bots/secrets.js";
import { githubTokenBinding, isSealedGithubToken, openGithubToken, sealGithubToken, sealGithubTokensAtRest } from "../../src/portal/github-token-seal.js";
import { PortalStore } from "../../src/portal/store.js";

const KEY = Buffer.alloc(32, 9);

/** portal_github_tokens in memory, answering the statements the sealing and the store use. */
class FakePool {
  rows = new Map<string, { access_token: string; github_login: string | null; github_avatar_url: string | null }>();
  async query(sql: string, params: unknown[] = []): Promise<{ rows: any[]; rowCount: number }> {
    const q = sql.replace(/\s+/g, " ").trim();
    if (q.startsWith("SELECT user_id, access_token FROM portal_github_tokens WHERE access_token NOT LIKE 'v1.%'")) {
      const rows = [...this.rows.entries()].filter(([, r]) => !r.access_token.startsWith("v1.")).sort(([a], [b]) => a.localeCompare(b)).slice(0, Number(params[0])).map(([user_id, r]) => ({ user_id, access_token: r.access_token }));
      return { rows, rowCount: rows.length };
    }
    if (q.startsWith("UPDATE portal_github_tokens SET access_token = $1 WHERE user_id = $2 AND access_token = $3")) {
      const r = this.rows.get(String(params[1]));
      if (!r || r.access_token !== params[2]) return { rows: [], rowCount: 0 };
      r.access_token = String(params[0]);
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith("INSERT INTO portal_github_tokens")) {
      this.rows.set(String(params[0]), { access_token: String(params[1]), github_login: (params[2] as string) ?? null, github_avatar_url: (params[3] as string) ?? null });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith("SELECT access_token, github_login, github_avatar_url FROM portal_github_tokens WHERE user_id = $1")) {
      const r = this.rows.get(String(params[0]));
      return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
    }
    throw new Error(`unexpected SQL: ${q.slice(0, 80)}`);
  }
}

describe("GitHub connection sealed at rest", () => {
  const secrets = new BotSecrets(KEY);

  it("seals with the key, bound to the user, and opens only for that user", () => {
    const sealed = sealGithubToken(secrets, "u1", "gho_abc");
    expect(isSealedGithubToken(sealed)).toBe(true);
    expect(sealed).not.toContain("gho_abc");
    expect(openGithubToken(secrets, "u1", sealed)).toBe("gho_abc");
    expect(openGithubToken(secrets, "u2", sealed)).toBeNull();
    expect(githubTokenBinding("u1")).toBe("github-token:u1");
  });

  it("reads plaintext rows as they are (before the migration), and without a key stores plaintext", () => {
    expect(openGithubToken(secrets, "u1", "gho_plain")).toBe("gho_plain");
    const off = new BotSecrets(null);
    expect(sealGithubToken(off, "u1", "gho_x")).toBe("gho_x");
    // A sealed row with the key gone reads as not connected.
    expect(openGithubToken(off, "u1", sealGithubToken(secrets, "u1", "gho_x"))).toBeNull();
  });

  it("the migration seals every plaintext row, is idempotent, and leaves the tokens readable", async () => {
    const pool = new FakePool();
    for (let i = 0; i < 7; i++) pool.rows.set(`u${i}`, { access_token: `gho_token_${i}`, github_login: null, github_avatar_url: null });
    pool.rows.set("u-sealed", { access_token: sealGithubToken(secrets, "u-sealed", "gho_already"), github_login: null, github_avatar_url: null });
    expect(await sealGithubTokensAtRest(pool, secrets, 3)).toBe(7);
    for (const [, r] of pool.rows) expect(isSealedGithubToken(r.access_token)).toBe(true);
    expect(await sealGithubTokensAtRest(pool, secrets, 3)).toBe(0);
    const store = new PortalStore(pool as never, undefined, secrets);
    expect((await store.getGitHubToken("u4"))?.accessToken).toBe("gho_token_4");
    expect((await store.getGitHubToken("u-sealed"))?.accessToken).toBe("gho_already");
  });

  it("does nothing without the key", async () => {
    const pool = new FakePool();
    pool.rows.set("u1", { access_token: "gho_plain", github_login: null, github_avatar_url: null });
    expect(await sealGithubTokensAtRest(pool, new BotSecrets(null))).toBe(0);
    expect(pool.rows.get("u1")!.access_token).toBe("gho_plain");
  });

  it("the store seals new sign-ins and opens them", async () => {
    const pool = new FakePool();
    const store = new PortalStore(pool as never, undefined, secrets);
    await store.saveGitHubToken({ userId: "u1", accessToken: "gho_new", githubLogin: "ada" });
    expect(isSealedGithubToken(pool.rows.get("u1")!.access_token)).toBe(true);
    expect(await store.getGitHubToken("u1")).toEqual({ accessToken: "gho_new", githubLogin: "ada", githubAvatarUrl: null });
    // A row that won't open (key changed) is "not connected".
    const other = new PortalStore(pool as never, undefined, new BotSecrets(Buffer.alloc(32, 1)));
    expect(await other.getGitHubToken("u1")).toBeNull();
  });
});
