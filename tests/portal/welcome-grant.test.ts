import { describe, expect, it, vi } from "vitest";
import { WELCOME_GRANT_LAUNCH_MS, makeWelcomeGrant, makeWelcomeGrantRetry, welcomeGrantConfig } from "../../src/portal/welcome-grant.js";
import { verifyForWelcomeLine } from "../../src/portal/welcome-grant-config.js";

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

// A grant lost to the daily cap or a control-plane error is retried on the next sign-in or page load.
describe("welcome cSats retry for verified accounts", () => {
  const DAY = 86_400_000;
  const launch = WELCOME_GRANT_LAUNCH_MS;
  const verified = (n: number, verifiedAtMs = launch + DAY) => ({ ...user(n), emailVerified: true, createdAtMs: verifiedAtMs - 1000, verifiedAtMs });

  function retrySetup(dailyCap = 1, answer: () => { status: number; body: unknown } = () => ({ status: 200, body: { status: "granted" } })) {
    let t = launch + 2 * DAY;
    const config = { credits: 500, expiresInDays: 30, dailyCap };
    const post = vi.fn(async () => answer());
    const grant = makeWelcomeGrant({ config, post, ensureAccount: async () => {}, isPlaceholderEmail: () => false, now: () => t });
    const retry = makeWelcomeGrantRetry({ grant, config, now: () => t, retryIntervalMs: 60_000 });
    return { grant, retry, post, advance: (ms: number) => { t += ms; } };
  }

  it("a capped account gets its grant on a later visit, once the cap allows (the cap still applies)", async () => {
    const { grant, retry, advance } = retrySetup(1);
    expect(await grant(user(1))).toBe("granted");
    expect(await grant(user(2))).toBe("capped");
    // Same day: still capped (and then throttled for the retry interval).
    expect(await retry(verified(2))).toBe("capped");
    expect(await retry(verified(2))).toBe("waiting");
    advance(DAY);
    expect(await retry(verified(2))).toBe("granted");
    // Settled: no more calls for this account in this process.
    expect(await retry(verified(2))).toBe("waiting");
  });

  it("a control-plane failure is retried after the interval; an account that already has it is 'already'", async () => {
    let status = 503;
    const { retry, post, advance } = retrySetup(5, () => (status === 503 ? { status: 503, body: null } : { status: 200, body: { status: "duplicate" } }));
    expect(await retry(verified(3))).toBe("failed");
    expect(await retry(verified(3))).toBe("waiting");
    status = 200;
    advance(61_000);
    expect(await retry(verified(3))).toBe("already");
    expect(post).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenLastCalledWith("/credits/acct-u3/plan-grant", { credits: 500, expiresInDays: 30, key: "welcome" });
  });

  it("never for unverified accounts, accounts verified before welcome cSats existed, or past the grant's lifetime", async () => {
    const { retry, post, advance } = retrySetup(5);
    expect(await retry({ ...verified(4), emailVerified: false })).toBe("ineligible");
    expect(await retry(verified(5, launch - DAY))).toBe("ineligible");
    expect(await retry({ ...user(6), emailVerified: true, createdAtMs: launch - 10 * DAY })).toBe("ineligible");
    advance(40 * DAY);
    expect(await retry(verified(7))).toBe("ineligible");
    expect(post).not.toHaveBeenCalled();
  });

  it("is off when welcome cSats are off", async () => {
    const post = vi.fn();
    const config = { credits: 0, expiresInDays: 30, dailyCap: 25 };
    const grant = makeWelcomeGrant({ config, post: post as any, ensureAccount: async () => {}, isPlaceholderEmail: () => false });
    expect(await makeWelcomeGrantRetry({ grant, config })(verified(8))).toBe("off");
    expect(post).not.toHaveBeenCalled();
  });

  it("the verify-for-cSats line follows WELCOME_GRANT_CSATS", () => {
    expect(verifyForWelcomeLine({ WELCOME_GRANT_CSATS: "500" })).toBe("Verify your email to get 500 free cSats");
    expect(verifyForWelcomeLine({})).toBe("");
  });
});

