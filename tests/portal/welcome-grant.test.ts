import { describe, expect, it, vi } from "vitest";
import { makeWelcomeGrant, welcomeGrantConfig } from "../../src/portal/welcome-grant.js";

const user = (n: number) => ({ userId: `u${n}`, email: `p${n}@example.com` });

function setup(config = { credits: 500, expiresInDays: 30, dailyCap: 2 }, status: "granted" | "duplicate" = "granted") {
  const post = vi.fn(async (_path: string, _body: unknown) => ({ status: 200, body: { status, grantedCSats: status === "granted" ? 500 : 0 } }));
  const ensureAccount = vi.fn(async () => {});
  let t = Date.parse("2026-12-06T12:00:00Z");
  const grant = makeWelcomeGrant({ config, post, ensureAccount, isPlaceholderEmail: (e) => e.endsWith("@agents.invalid"), now: () => t });
  return { grant, post, ensureAccount, advanceDay: () => { t += 86_400_000; } };
}

describe("welcome cSats", () => {
  it("is off by default (WELCOME_GRANT_CSATS unset)", async () => {
    expect(welcomeGrantConfig({}).credits).toBe(0);
    const { grant, post } = setup({ credits: 0, expiresInDays: 30, dailyCap: 25 });
    expect(await grant(user(1))).toBe("off");
    expect(post).not.toHaveBeenCalled();
  });

  it("reads and bounds its settings", () => {
    expect(welcomeGrantConfig({ WELCOME_GRANT_CSATS: "500" })).toEqual({ credits: 500, expiresInDays: 30, dailyCap: 25 });
    expect(welcomeGrantConfig({ WELCOME_GRANT_CSATS: "99999999", WELCOME_GRANT_EXPIRES_DAYS: "0", WELCOME_GRANT_DAILY_CAP: "-3" })).toEqual({ credits: 10_000, expiresInDays: 1, dailyCap: 25 });
  });

  it("grants once per account as an idempotent, expiring plan grant", async () => {
    const { grant, post, ensureAccount } = setup();
    expect(await grant(user(1))).toBe("granted");
    expect(ensureAccount).toHaveBeenCalledWith(user(1));
    expect(post).toHaveBeenCalledWith("/credits/acct-u1/plan-grant", { credits: 500, expiresInDays: 30, key: "welcome" });
  });

  it("a repeat for the same account is 'already' and doesn't use up the daily cap", async () => {
    const { grant } = setup(undefined, "duplicate");
    expect(await grant(user(1))).toBe("already");
    expect(await grant(user(1))).toBe("already");
    expect(await grant(user(1))).toBe("already");
  });

  it("stops at the daily cap and resets the next UTC day", async () => {
    const { grant, advanceDay } = setup();
    expect(await grant(user(1))).toBe("granted");
    expect(await grant(user(2))).toBe("granted");
    expect(await grant(user(3))).toBe("capped");
    advanceDay();
    expect(await grant(user(3))).toBe("granted");
  });

  it("skips placeholder agent accounts", async () => {
    const { grant, post } = setup();
    expect(await grant({ userId: "a", email: "agent-x@agents.invalid" })).toBe("skipped");
    expect(post).not.toHaveBeenCalled();
  });

  it("a coordinator error is 'failed' and gives the slot back", async () => {
    const post = vi.fn(async () => ({ status: 503, body: null }));
    const grant = makeWelcomeGrant({ config: { credits: 500, expiresInDays: 30, dailyCap: 1 }, post, ensureAccount: async () => {}, isPlaceholderEmail: () => false });
    expect(await grant(user(1))).toBe("failed");
    post.mockImplementationOnce(async () => ({ status: 200, body: { status: "granted" } }) as any);
    expect(await grant(user(2))).toBe("granted");
  });

  it("logs why a grant failed: not_configured, the HTTP status, or the error", async () => {
    const log = vi.fn();
    const post = vi.fn()
      .mockResolvedValueOnce({ status: 503, body: null, reason: "not_configured" })
      .mockResolvedValueOnce({ status: 401, body: null })
      .mockRejectedValueOnce(new Error("boom"));
    const grant = makeWelcomeGrant({ config: { credits: 500, expiresInDays: 30, dailyCap: 5 }, post, ensureAccount: async () => {}, isPlaceholderEmail: () => false, log });
    for (const n of [1, 2, 3]) expect(await grant(user(n))).toBe("failed");
    expect(log.mock.calls.map((c) => c[1].reason)).toEqual(["not_configured", "http_401", "error"]);
    expect(log.mock.calls.every((c) => c[0] === "welcome_grant_failed")).toBe(true);
  });
});
