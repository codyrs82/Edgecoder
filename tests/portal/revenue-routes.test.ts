import Fastify, { type FastifyInstance } from "fastify";
import { createHash, timingSafeEqual } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { REVENUE_CAP_USER, registerRevenueRoutes, revenueChallengeUser, type RevenueStepUpDeps } from "../../src/portal/routes/revenue.js";
import type { WithdrawStore } from "../../src/portal/routes/payouts.js";
import type { WithdrawChallenge } from "../../src/portal/store.js";
import { encodeTestBolt11 } from "../economy/helpers/bolt11-encode.js";

const sha256Hex = (v: string) => createHash("sha256").update(v).digest("hex");
const secureCompare = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const INVOICE_TS = Math.floor(Date.now() / 1000);
const invoice = (amountMsat: number | undefined) => encodeTestBolt11({ network: "bcrt", amountMsat, paymentHashHex: "cd".repeat(32), timestamp: INVOICE_TS, expirySeconds: 3600 });

function memoryStore() {
  const rows = new Map<string, WithdrawChallenge & { createdAtMs: number; consumed?: boolean; approved?: boolean; released?: boolean }>();
  const calls: string[] = [];
  const store: WithdrawStore = {
    async createWithdrawChallenge(i) { calls.push("create"); rows.set(i.challengeId, { ...i, createdAtMs: Date.now() }); },
    async countWithdrawChallengesSince(userId, sinceMs) { calls.push("count"); return [...rows.values()].filter((r) => r.userId === userId && r.createdAtMs > sinceMs).length; },
    async consumeWithdrawChallenge(id, userId) { calls.push("consume"); const r = rows.get(id); if (!r || r.consumed || r.userId !== userId) return null; r.consumed = true; return r; },
    async withdrawnMsatSince(userId) { calls.push("withdrawn"); return [...rows.values()].filter((r) => r.userId === userId && r.approved && !r.released).reduce((n, r) => n + r.amountMsat, 0); },
    async approveWithdrawChallenge(i) {
      calls.push("approve");
      const r = rows.get(i.challengeId);
      if (!r || r.approved || r.userId !== i.userId) return false;
      const used = [...rows.values()].filter((o) => o.userId === i.userId && o.approved && !o.released).reduce((n, o) => n + o.amountMsat, 0);
      if (i.capMsat > 0 && used + r.amountMsat > i.capMsat) return false;
      r.approved = true;
      return true;
    },
    async releaseWithdrawChallenge(id) { calls.push("release"); const r = rows.get(id); if (r) r.released = true; }
  };
  return { store, rows, calls };
}

/** Settings > Revenue's APIs: system admins only; the coordinator admin token stays server-side. */
describe("portal revenue routes", () => {
  const seen: Array<{ method: string; url: string; adminToken: unknown; body: any }> = [];
  const coordinator = Fastify();
  let base = "";
  let user: { userId: string; email: string; emailVerified: boolean } | null;
  let isAdmin = true;
  let mem: ReturnType<typeof memoryStore>;
  const sent: Array<{ email: string; code: string; amountSats: number }> = [];

  beforeAll(async () => {
    coordinator.get("/admin/revenue", async (req) => {
      seen.push({ method: "GET", url: req.url, adminToken: req.headers["x-admin-token"], body: undefined });
      return { accountId: "network:fee_pool", feeIncome: { totalMsat: 6_000_000, payments: 2 }, balance: { payableMsat: 6_000_000 } };
    });
    coordinator.post("/admin/revenue/withdraw", async (req, reply) => {
      seen.push({ method: "POST", url: req.url, adminToken: req.headers["x-admin-token"], body: req.body });
      if (payStatus >= 300) return reply.code(payStatus).send({ ok: false, error: "refused" });
      return { ok: true, payout: { accountId: "network:fee_pool", amountMsat: 2_000_000, status: "paid" } };
    });
    await coordinator.listen({ port: 0, host: "127.0.0.1" });
    const addr = coordinator.server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });
  afterAll(async () => { await coordinator.close(); });

  let extra: Partial<RevenueStepUpDeps> = {};
  let payStatus = 200;
  const build = (token = "coord-admin-token"): FastifyInstance => {
    const app = Fastify();
    let code = 300000;
    registerRevenueRoutes(
      app,
      {
        coordinatorAdminToken: token,
        EXTERNAL_HTTP_TIMEOUT_MS: 3000,
        discoverCoordinatorUrlsForPortal: async () => [base + "/"],
        getCurrentUser: async () => user,
        buildAccessContext: async () => ({ isSystemAdmin: isAdmin })
      },
      { store: mem.store, emailConfigured: true, codeTtlMs: 600_000, sendCode: async (i) => { sent.push(i); }, generateSixDigitCode: () => String(code++), sha256Hex, secureCompare, ...extra }
    );
    return app;
  };

  beforeEach(() => {
    seen.length = 0;
    sent.length = 0;
    mem = memoryStore();
    user = { userId: "u-root", email: "root@example.com", emailVerified: true };
    isAdmin = true;
    extra = {};
    payStatus = 200;
  });

  it("refuses anyone who is not a system admin, before any coordinator call or store use", async () => {
    const app = build();
    user = null;
    expect((await app.inject({ method: "GET", url: "/portal/api/admin/revenue" })).statusCode).toBe(401);
    user = { userId: "u-user", email: "user@example.com", emailVerified: true };
    isAdmin = false;
    expect((await app.inject({ method: "GET", url: "/portal/api/admin/revenue" })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/portal/api/admin/revenue/withdraw", payload: { bolt11: invoice(2_000_000) } })).statusCode).toBe(403);
    expect(seen).toEqual([]);
    expect(mem.calls).toEqual([]);
  });

  it("relays the coordinator's revenue report, sending the coordinator admin token server-side", async () => {
    const res = await build().inject({ method: "GET", url: "/portal/api/admin/revenue" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ accountId: "network:fee_pool", feeIncome: { totalMsat: 6_000_000 } });
    expect(seen).toEqual([{ method: "GET", url: "/admin/revenue", adminToken: "coord-admin-token", body: undefined }]);
    expect(res.body).not.toContain("coord-admin-token");
  });

  it("without COORDINATOR_ADMIN_TOKEN the page is told it is not configured, and nothing is called", async () => {
    const res = await build("").inject({ method: "GET", url: "/portal/api/admin/revenue" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: "coordinator_admin_token_not_configured" });
    expect(seen).toEqual([]);
  });

  it("a withdrawal needs the emailed code, bound to the invoice; then the coordinator pays from the fee pool", async () => {
    const app = build();
    const bolt11 = invoice(2_000_000);
    const first = await app.inject({ method: "POST", url: "/portal/api/admin/revenue/withdraw", payload: { bolt11 } });
    expect(first.statusCode).toBe(202);
    expect(sent).toEqual([{ email: "root@example.com", code: "300000", amountSats: 2_000 }]);
    expect(seen).toEqual([]);
    const { challengeId } = first.json();
    // The challenge is kept apart from the admin's own wallet withdrawals.
    expect(mem.rows.get(challengeId)?.userId).toBe(revenueChallengeUser("u-root"));

    // A different invoice with the right code is refused (and uses the challenge up).
    const other = await app.inject({ method: "POST", url: "/portal/api/admin/revenue/withdraw", payload: { bolt11: invoice(3_000_000), challengeId, emailCode: "300000" } });
    expect(other.statusCode).toBe(400);
    expect(seen).toEqual([]);

    const again = (await app.inject({ method: "POST", url: "/portal/api/admin/revenue/withdraw", payload: { bolt11 } })).json();
    const wrong = await app.inject({ method: "POST", url: "/portal/api/admin/revenue/withdraw", payload: { bolt11, challengeId: again.challengeId, emailCode: "999999" } });
    expect(wrong.statusCode).toBe(401);
    expect(seen).toEqual([]);

    const third = (await app.inject({ method: "POST", url: "/portal/api/admin/revenue/withdraw", payload: { bolt11 } })).json();
    const ok = await app.inject({ method: "POST", url: "/portal/api/admin/revenue/withdraw", payload: { bolt11, challengeId: third.challengeId, emailCode: sent.at(-1)!.code } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true, payout: { accountId: "network:fee_pool" } });
    expect(seen).toEqual([{ method: "POST", url: "/admin/revenue/withdraw", adminToken: "coord-admin-token", body: { bolt11, actor: "root@example.com" } }]);
  });

  it("refuses an amountless invoice", async () => {
    const res = await build().inject({ method: "POST", url: "/portal/api/admin/revenue/withdraw", payload: { bolt11: invoice(undefined) } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "amountless_invoice" });
  });

  async function withdraw(app: FastifyInstance, bolt11: string) {
    const first = await app.inject({ method: "POST", url: "/portal/api/admin/revenue/withdraw", payload: { bolt11 } });
    if (first.statusCode !== 202) return first;
    return app.inject({ method: "POST", url: "/portal/api/admin/revenue/withdraw", payload: { bolt11, challengeId: first.json().challengeId, emailCode: sent.at(-1)!.code } });
  }

  it("E3: a locked admin account cannot withdraw revenue (no code sent, no coordinator call)", async () => {
    extra = { security: { load: async () => ({ lock: { atMs: 1 } }) } as never };
    const res = await build().inject({ method: "POST", url: "/portal/api/admin/revenue/withdraw", payload: { bolt11: invoice(2_000_000) } });
    expect(res.statusCode).toBe(423);
    expect(res.json()).toMatchObject({ code: "account_locked" });
    expect(sent).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("E3: revenue has a daily cap shared by all admins; a refused payout no longer counts", async () => {
    extra = { dailyCapSats: 3_000 };
    const app = build();
    expect((await withdraw(app, invoice(4_000_000))).json()).toMatchObject({ code: "revenue_withdraw_daily_cap" });
    expect(sent).toEqual([]);
    expect((await withdraw(app, invoice(2_000_000))).statusCode).toBe(200);
    // Another admin shares the same cap.
    user = { userId: "u-other", email: "other@example.com", emailVerified: true };
    expect((await withdraw(app, invoice(2_000_000))).json()).toMatchObject({ code: "revenue_withdraw_daily_cap" });
    expect((await withdraw(app, invoice(1_000_000))).statusCode).toBe(200);
    expect(seen.filter((s) => s.method === "POST")).toHaveLength(2);
    // The cap row can never be redeemed as a challenge.
    const capRow = [...mem.rows.values()].find((r) => r.userId === REVENUE_CAP_USER)!;
    expect(capRow.expiresAtMs).toBeLessThanOrEqual(Date.now());
  });

  it("E3: a payout the coordinator refuses is released from the cap", async () => {
    extra = { dailyCapSats: 2_000 };
    const app = build();
    payStatus = 409;
    expect((await withdraw(app, invoice(2_000_000))).statusCode).toBe(409);
    payStatus = 200;
    expect((await withdraw(app, invoice(2_000_000))).statusCode).toBe(200);
  });

  it("E3: every confirmed withdrawal writes an audit row (accepted, refused, over the cap)", async () => {
    const audits: any[] = [];
    extra = { dailyCapSats: 2_000, audit: async (e) => { audits.push(e); } };
    const app = build();
    payStatus = 409;
    await withdraw(app, invoice(2_000_000));
    payStatus = 200;
    // Two codes asked for before either is confirmed: the second confirm finds the cap full.
    const a = invoice(2_000_000);
    const b = encodeTestBolt11({ network: "bcrt", amountMsat: 1_000_000, paymentHashHex: "ef".repeat(32), timestamp: INVOICE_TS, expirySeconds: 3600 });
    const ca = (await app.inject({ method: "POST", url: "/portal/api/admin/revenue/withdraw", payload: { bolt11: a } })).json().challengeId;
    const codeA = sent.at(-1)!.code;
    const cb = (await app.inject({ method: "POST", url: "/portal/api/admin/revenue/withdraw", payload: { bolt11: b } })).json().challengeId;
    const codeB = sent.at(-1)!.code;
    expect((await app.inject({ method: "POST", url: "/portal/api/admin/revenue/withdraw", payload: { bolt11: a, challengeId: ca, emailCode: codeA } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/portal/api/admin/revenue/withdraw", payload: { bolt11: b, challengeId: cb, emailCode: codeB } })).statusCode).toBe(429);
    expect(audits.map((x) => [x.action, x.actorUserId, x.detail.outcome])).toEqual([
      ["revenue.withdraw", "u-root", "refused"],
      ["revenue.withdraw", "u-root", "accepted"],
      ["revenue.withdraw", "u-root", "refused_daily_cap"]
    ]);
    expect(audits[1].detail.destination).not.toContain(invoice(2_000_000));
  });

  it("E3: a failing audit write never hides the coordinator's answer", async () => {
    extra = { audit: async () => { throw new Error("db down"); } };
    expect((await withdraw(build(), invoice(2_000_000))).statusCode).toBe(200);
  });
});
