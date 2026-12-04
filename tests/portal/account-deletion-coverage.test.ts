import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { RETAINED_USER_COLUMNS, USER_DELETE_PLAN, USER_KEYED_ROW_PREFIXES } from "../../src/portal/account-admin.js";

/*
 * Deleting an account (admin or self-serve) must reach every place the portal keeps an account's
 * data. tests/portal/admin-users-delete.test.ts covers the tables PortalStore.migrate() creates;
 * this covers what that misses:
 * - keyed rows in portal_onboarding (`<prefix><userId>`, no schema of their own): every
 *   `*KEY_PREFIX = "..."` constant in src/ must be in USER_DELETE_PLAN or listed below as not an
 *   account's row;
 * - tables created by other modules on the portal database with a user column: they must cascade
 *   from portal_users, or be listed below with the reason.
 */

const ROOT = join(__dirname, "../..");

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sourceFiles(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

const SOURCES = sourceFiles(join(ROOT, "src")).map((p) => ({ path: relative(ROOT, p), text: readFileSync(p, "utf8") }));

/** `*KEY_PREFIX = "..."` constants that do not key an account's portal_onboarding row, with the reason. */
const NOT_ACCOUNT_ROWS: Record<string, string> = {
  eck_: "API_KEY_PREFIX: the visible start of an API key, not a stored row",
  "passkey:": "chat-e2e.ts PASSKEY_PREFIX: a recipient inside portal_chat_e2e_wraps (deleted by user_id)",
  "clilogin:": "cli-login.ts CLI_LOGIN_KEY_PREFIX: one row of pending terminal sign-ins (hashed codes, each gone within 10 minutes), not an account's row",
  "nodeclaim:": "node-transfer.ts NODE_CLAIM_KEY_PREFIX: a hashed claim challenge (2 minutes) and hourly claim counters, not an account's data"
};

/**
 * Tables on the portal database created outside PortalStore.migrate() with a user/account column,
 * and why deleting an account does not touch them. (src/db/ is the coordinators' and control
 * plane's database: the credit ledger and usage, kept for accounting under the random account id;
 * the deletion takes the email off credit_accounts.)
 */
const PORTAL_DB_MODULES = /^src\/(portal|growth|social|alerting)\//;
const CASCADES_OR_KEPT: Record<string, string> = {
  growth_signups: "REFERENCES portal_users ON DELETE CASCADE"
};

describe("account deletion reaches every keyed row", () => {
  it("every keyed-row prefix constant in src/ is deleted with the account (or is not an account's row)", () => {
    const planned = new Set(USER_DELETE_PLAN.flatMap((s) => ("keyPrefix" in s && s.keyPrefix ? [s.keyPrefix] : [])));
    const found = new Map<string, string>();
    for (const f of SOURCES) for (const m of f.text.matchAll(/^\s*(?:export\s+)?const\s+\w*KEY_PREFIX\s*=\s*"([^"]+)"/gm)) found.set(m[1]!, f.path);
    expect(found.size).toBeGreaterThan(5);
    const missing = [...found].filter(([prefix]) => !planned.has(prefix) && !NOT_ACCOUNT_ROWS[prefix]).map(([p, file]) => `${p} (${file})`);
    expect(missing, "add a { table: \"portal_onboarding\", keyPrefix } step to USER_DELETE_PLAN and USER_KEYED_ROW_PREFIXES in src/portal/account-admin.ts").toEqual([]);
  });

  it("USER_KEYED_ROW_PREFIXES and the plan agree", () => {
    const planned = USER_DELETE_PLAN.flatMap((s) => ("keyPrefix" in s && s.keyPrefix ? [s.keyPrefix] : []));
    expect([...planned].sort()).toEqual([...USER_KEYED_ROW_PREFIXES].sort());
  });

  it("every module that reads or writes keyed rows uses a prefix from the plan", () => {
    // Callers (`.getKeyedRow(` / `.compareAndSetKeyedRow(`), not the store or the interfaces that declare them.
    const users = SOURCES.filter((f) => /\.(getKeyedRow|compareAndSetKeyedRow)\(/.test(f.text) && f.path !== "src/portal/store.ts");
    expect(users.length).toBeGreaterThan(3);
    for (const f of users) {
      const usesKnown = /KEY_PREFIX|securityKey\(/.test(f.text);
      expect(usesKnown, `${f.path}: key its rows with a prefix constant listed in USER_KEYED_ROW_PREFIXES`).toBe(true);
    }
  });

  it("covers the rows added recently: plans, share inbox, cloud failover, cloud workspace billing, the deletion itself", () => {
    for (const p of ["plan:", "shareinbox:", "cloudfailover:", "cloudwsbill:", "acctdel:", "acctsec:", "bots-pending:"]) expect(USER_KEYED_ROW_PREFIXES).toContain(p);
    const tables = new Set(USER_DELETE_PLAN.map((s) => s.table));
    for (const t of ["portal_cloud_workspaces", "portal_chat_e2e_keys", "portal_chat_e2e_devices", "portal_chat_e2e_wraps", "portal_conversations", "portal_messages", "portal_cloud_bots", "portal_api_keys", "portal_github_tokens", "portal_sessions", "portal_passkey_credentials", "portal_node_enrollments"]) {
      expect(tables.has(t), t).toBe(true);
    }
  });
});

describe("account deletion reaches tables created outside PortalStore.migrate()", () => {
  it("every such table with a user or account column cascades, is in the plan, or is listed with a reason", () => {
    const planned = new Set(USER_DELETE_PLAN.map((s) => s.table));
    const retained = new Set(Object.keys(RETAINED_USER_COLUMNS).map((k) => k.split(".")[0]!));
    const missing: string[] = [];
    for (const f of SOURCES) {
      if (f.path === "src/portal/store.ts" || !PORTAL_DB_MODULES.test(f.path)) continue;
      for (const m of f.text.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\s*\)/g)) {
        const [, table, body] = m;
        if (!/\b(user_id|owner_user_id|email|account_id)\b/.test(body!)) continue;
        if (planned.has(table!) || retained.has(table!) || CASCADES_OR_KEPT[table!]) continue;
        if (/REFERENCES portal_users[^,]*ON DELETE CASCADE/i.test(body!)) continue;
        missing.push(`${table} (${f.path})`);
      }
    }
    expect(missing, "add the table to USER_DELETE_PLAN (src/portal/account-admin.ts), or to the list in this test with the reason").toEqual([]);
  });
});
