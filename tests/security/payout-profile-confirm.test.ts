import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerWalletApiRoutes } from "../../src/portal/routes/wallet-api.js";
import { createSecondFactorGate } from "../../src/portal/routes/account-security.js";
import { base32Decode, totp } from "../../src/portal/totp.js";
import { HOUR, testSecurity } from "../portal/fixtures/account-security-memory.js";

/*
 * E1 (security audit 2026-12-03): the direct-payments payout profile (where a host's direct
 * reservation payments go) could be set with a session alone. Now a set needs what a payout
 * destination change needs: the second factor when 2FA is on, a code emailed to the account, and a
 * cooling-off (1 h for a first profile, 24 h for a change) before the coordinator is told. A
 * locked account can't change it; the change can be cancelled while it cools off.
 */
const LN = "host@wallet.example";

type Seen = { set?: Record<string, string> };
let coord: FastifyInstance;
let app: FastifyInstance;
let seen: Seen[];
let profile: Record<string, string>;
let mail: Array<{ email: string; code: string }>;
let t: ReturnType<typeof testSecurity>;
let passkeys = 0;

beforeEach(async () => {
  seen = [];
  profile = {};
  mail = [];
  passkeys = 0;
  coord = Fastify();
  coord.post("/account/payout-profile", async (req) => {
    const b = req.body as { set?: Record<string, string> };
    seen.push({ set: b.set });
    if (b.set) profile = { ...profile, ...b.set };
    return { profile };
  });
  await coord.listen({ port: 0, host: "127.0.0.1" });
  const url = `http://127.0.0.1:${(coord.server.address() as { port: number }).port}`;
  t = testSecurity();
  app = Fastify();
  registerWalletApiRoutes(app, {
    store: {} as never,
    getCurrentUser: async (req: { headers: Record<string, unknown> }) => (req.headers.cookie === "session" ? ({ userId: "u1", email: "u1@mail.example", emailVerified: true } as never) : null),
    PORTAL_SERVICE_TOKEN: "svc",
    discoverCoordinatorUrlsForPortal: async () => [url],
    fallbackNetwork: "regtest",
    payoutProfile: {
      security: t.security,
      secondFactor: createSecondFactorGate(t.security, { listPasskeysByUserId: async () => Array.from({ length: passkeys }, () => ({})) as never }),
      emailConfigured: true,
      sendCode: async (m) => void mail.push({ email: m.email, code: m.code }),
    },
  } as never);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  await coord.close();
});

const post = (body: Record<string, unknown>, action = "payout-profile") => app.inject({ method: "POST", url: `/portal/api/payments/${action}`, headers: { cookie: "session" }, payload: body });
const sets = () => seen.filter((s) => s.set);

describe("E1: setting the payout profile needs confirmation and a cooling-off", () => {
  it("a session alone gets 202 and an emailed code; nothing reaches the coordinator yet", async () => {
    const r = await post({ set: { lightningAddress: LN } });
    expect(r.statusCode).toBe(202);
    expect(r.json()).toMatchObject({ verificationRequired: true, challengeId: expect.any(String), cooldownHours: 1 });
    expect(mail).toHaveLength(1);
    expect(mail[0]!.email).toBe("u1@mail.example");
    expect(sets()).toEqual([]);
  });

  it("the right code starts the cooling-off; the profile is set only once it is over", async () => {
    const { challengeId } = (await post({ set: { lightningAddress: LN } })).json();
    expect((await post({ set: { lightningAddress: LN }, challengeId, emailCode: "000000" })).statusCode).toBe(400);
    // The code is for this profile only.
    expect((await post({ set: { lightningAddress: "other@wallet.example" }, challengeId, emailCode: mail[0]!.code })).statusCode).toBe(400);
    const ok = await post({ set: { lightningAddress: LN }, challengeId, emailCode: mail[0]!.code });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().pendingProfile).toMatchObject({ confirmed: true, activatesAtMs: t.clock.now + HOUR });
    expect(sets()).toEqual([]);
    // Still cooling off: a read shows the pending change and sets nothing.
    t.clock.now += HOUR - 1000;
    const read = await post({});
    expect(read.json().pendingProfile).toMatchObject({ confirmed: true });
    expect(sets()).toEqual([]);
    t.clock.now += 2000;
    const after = await post({});
    expect(sets()).toEqual([{ set: { lightningAddress: LN } }]);
    expect(after.json().profile).toMatchObject({ lightningAddress: LN });
    expect(after.json().pendingProfile).toBeNull();
  });

  it("changing an existing profile cools off 24 hours", async () => {
    profile = { lightningAddress: "old@wallet.example" };
    const r = await post({ set: { lightningAddress: LN } });
    expect(r.json().cooldownHours).toBe(24);
    const ok = await post({ set: { lightningAddress: LN }, challengeId: r.json().challengeId, emailCode: mail[0]!.code });
    expect(ok.json().pendingProfile.activatesAtMs).toBe(t.clock.now + 24 * HOUR);
  });

  it("with 2FA on, the second factor is needed first", async () => {
    const s = await t.security.startTotp("u1", "u1@mail.example");
    if (!s.ok) throw new Error(s.error);
    const e = await t.security.enableTotp("u1", totp(base32Decode(s.secret), t.clock.now));
    if (!e.ok) throw new Error(e.error);
    const r = await post({ set: { lightningAddress: LN } });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe("two_factor_required");
    expect(mail).toEqual([]);
  });

  it("a locked account can't change it", async () => {
    await t.security.lock("u1", "admin");
    const r = await post({ set: { lightningAddress: LN } });
    expect(r.statusCode).toBe(423);
    expect(mail).toEqual([]);
  });

  it("emailed codes are capped per account (one a minute)", async () => {
    expect((await post({ set: { lightningAddress: LN } })).statusCode).toBe(202);
    const again = await post({ set: { lightningAddress: LN } });
    expect(again.statusCode).toBe(429);
    expect(mail).toHaveLength(1);
  });

  it("a cooling-off change can be cancelled", async () => {
    const { challengeId } = (await post({ set: { lightningAddress: LN } })).json();
    await post({ set: { lightningAddress: LN }, challengeId, emailCode: mail[0]!.code });
    expect((await post({}, "payout-profile-cancel")).statusCode).toBe(200);
    t.clock.now += 2 * HOUR;
    await post({});
    expect(sets()).toEqual([]);
  });
});
