import { describe, expect, it } from "vitest";
import { addMonths, DEFAULT_PLAN_CATALOG as CAT, monthlyAllowance, usdToSats } from "../../src/portal/plans/logic.js";
import { PlanService } from "../../src/portal/plans/service.js";
import type { KeyedRows } from "../../src/portal/cloud-failover/service.js";

// Plans on the portal (src/portal/plans/service.ts) with a fake seed: purchase → grant, annual
// monthly grants, reminder once, auto-renew from bought cSats, grace then Free, upgrade, downgrade.

const BTC = 59_368;
const DAY = 86_400_000;

function memoryRows(): KeyedRows {
  const rows = new Map<string, { state: unknown; version: number }>();
  let v = 0;
  return {
    async getKeyedRow(key) {
      const r = rows.get(key);
      return r ? { state: JSON.parse(JSON.stringify(r.state)), version: r.version } : null;
    },
    async compareAndSetKeyedRow(key, expected, state) {
      const cur = rows.get(key);
      if ((cur?.version ?? null) !== expected) return null;
      rows.set(key, { state: JSON.parse(JSON.stringify(state)), version: ++v });
      return v;
    },
    async listKeyedRows(prefix) {
      return [...rows].filter(([k]) => k.startsWith(prefix)).map(([key, r]) => ({ key, state: r.state, version: r.version }));
    },
  };
}

function fakeSeed() {
  const intents = new Map<string, { status: string; sats: number }>();
  const grants: Array<{ funding: { kind: string; id: string }; m: number; paid: number; bonus: number; expiresAtMs: number }> = [];
  const renewals = new Map<string, number>();
  const seed = { bought: 0, intents, grants, renewals, n: 0 };
  const coord = async (_acct: string, _method: string, path: string, body: Record<string, unknown> = {}) => {
    if (path === "/account/plan/invoice") {
      const id = `intent-${++seed.n}`;
      intents.set(id, { status: "created", sats: Number(body.amountSats) });
      return { status: 200, json: { intentId: id, invoice: `lnbc${id}`, amountSats: body.amountSats, expiresInSeconds: 900 } };
    }
    if (path === "/account/intent") return { status: 200, json: { status: intents.get(String(body.intentId))?.status ?? "unknown" } };
    if (path === "/account/plan/grant") {
      const funding = body.funding as { kind: string; id: string };
      const granted: number[] = [];
      const duplicate: number[] = [];
      for (const g of body.grants as Array<{ m: number; paidCredits: number; bonusCredits: number; expiresAtMs: number }>) {
        if (grants.some((x) => x.funding.id === funding.id && x.m === g.m)) duplicate.push(g.m);
        else {
          grants.push({ funding, m: g.m, paid: g.paidCredits, bonus: g.bonusCredits, expiresAtMs: g.expiresAtMs });
          granted.push(g.m);
        }
      }
      return { status: 200, json: { status: "granted", granted, duplicate } };
    }
    if (path === "/account/plan/renew") {
      const key = String(body.key);
      if (renewals.has(key)) return { status: 200, json: { status: "duplicate", paidCSats: renewals.get(key), boughtCSats: seed.bought } };
      if (seed.bought < Number(body.amountCSats)) return { status: 200, json: { status: "insufficient", paidCSats: 0, boughtCSats: seed.bought } };
      seed.bought -= Number(body.amountCSats);
      renewals.set(key, Number(body.amountCSats));
      return { status: 200, json: { status: "renewed", paidCSats: Number(body.amountCSats), boughtCSats: seed.bought } };
    }
    if (path === "/account/summary") return { status: 200, json: { planCSats: 10, boughtCSats: seed.bought, nextPlanExpiry: null } };
    return { status: 404, json: { error: "not_found" } };
  };
  return { seed, coord };
}

function service(nowRef: { t: number }) {
  const { seed, coord } = fakeSeed();
  const reminders: Array<{ userId: string; line: string }> = [];
  const svc = new PlanService({
    enabled: true,
    catalog: CAT,
    rows: memoryRows(),
    coord: coord as never,
    btcUsd: async () => BTC,
    remind: async (userId, m) => {
      reminders.push({ userId, line: m.line });
    },
    now: () => nowRef.t,
  });
  return { svc, seed, reminders };
}

const T0 = Date.UTC(2026, 2, 1, 12);
/** The checkout box (Terms section 4A), as routes.ts records it. */
const CONSENT = { atMs: T0 - 1000, termsVersion: "2026-11-30" };

describe("PlanService", () => {
  it("buy monthly → invoice at today's price; paid → Pro, month 0 granted once; perks follow", async () => {
    const now = { t: T0 };
    const { svc, seed } = service(now);
    expect(await svc.perks("u1")).toMatchObject({ tier: "free", cloudSessionsAtOnce: 1, bits: 20 });
    const r = await svc.buy("u1", "pro", "monthly", CONSENT);
    expect(r).toMatchObject({ ok: true, kind: "invoice", purchase: { kind: "new", usd: 20, sats: usdToSats(20, BTC) } });
    const id = (r as { purchase: { intentId: string } }).purchase.intentId;
    expect(await svc.purchaseStatus("u1", id)).toEqual({ status: "created" });
    seed.intents.get(id)!.status = "settled";
    expect(await svc.purchaseStatus("u1", id)).toEqual({ status: "settled" });
    expect(seed.grants).toEqual([{ funding: { kind: "invoice", id }, m: 0, paid: usdToSats(20, BTC), bonus: monthlyAllowance(CAT, "pro", BTC) - usdToSats(20, BTC), expiresAtMs: addMonths(T0, 2) }]);
    await svc.process("u1");
    expect(seed.grants).toHaveLength(1);
    expect(await svc.perks("u1")).toMatchObject({ tier: "pro", cloudSessionsAtOnce: 2, dailyCloudCapCSats: 2_000, bits: 40 });
    const view = await svc.view("u1");
    expect(view).toMatchObject({ enabled: true, current: { tier: "pro", cycle: "monthly", termEndMs: addMonths(T0, 1) }, allowance: { planCSats: 10, monthCSats: monthlyAllowance(CAT, "pro", BTC), monthEndMs: addMonths(T0, 1) } });
  });

  it("annual: one invoice for 10 months; allowances granted month by month", async () => {
    const now = { t: T0 };
    const { svc, seed } = service(now);
    const r = (await svc.buy("u2", "max", "annual", CONSENT)) as { purchase: { intentId: string; usd: number } };
    expect(r.purchase.usd).toBe(1_000);
    seed.intents.get(r.purchase.intentId)!.status = "settled";
    await svc.tick();
    expect(seed.grants.map((g) => g.m)).toEqual([0]);
    for (let m = 1; m <= 4; m++) {
      now.t = addMonths(T0, m) + 1000;
      await svc.tick();
    }
    expect(seed.grants.map((g) => g.m)).toEqual([0, 1, 2, 3, 4]);
    // Within a cSat of the monthly allowance (scaled to the 1.26 cap a funding may buy).
    expect(seed.grants.every((g) => Math.abs(g.paid + g.bonus - monthlyAllowance(CAT, "max", BTC)) <= 1)).toBe(true);
  });

  it("reminder once 3 days before the end; auto-renew from bought cSats; short → grace → Free", async () => {
    const now = { t: T0 };
    const { svc, seed, reminders } = service(now);
    const r = (await svc.buy("u3", "pro", "monthly", CONSENT)) as { purchase: { intentId: string } };
    seed.intents.get(r.purchase.intentId)!.status = "settled";
    await svc.tick();
    await svc.settings("u3", { autoRenew: true });
    const end = addMonths(T0, 1);
    now.t = end - 2 * DAY;
    await svc.tick();
    await svc.tick();
    expect(reminders).toEqual([{ userId: "u3", line: expect.stringMatching(/renews from your cSats/) }]);

    // At the end: bought cSats cover it → renewed, the new term's month 0 granted from the balance.
    seed.bought = 50_000;
    now.t = end + 60_000;
    await svc.tick();
    expect(seed.renewals.get(`renew-${end}`)).toBe(usdToSats(20, BTC));
    expect(seed.grants.filter((g) => g.funding.kind === "balance").map((g) => [g.funding.id, g.m])).toEqual([[`renew-${end}`, 0]]);
    expect((await svc.view("u3")).current).toMatchObject({ tier: "pro", termEndMs: addMonths(end, 1) });

    // Next end: too few bought cSats → still Pro in the grace days, then Free.
    const end2 = addMonths(end, 1);
    now.t = end2 + 60_000;
    await svc.tick();
    expect(await svc.perks("u3")).toMatchObject({ tier: "pro" });
    expect((await svc.view("u3")).notice).toMatch(/renew by/);
    now.t = end2 + 3 * DAY + 1;
    await svc.tick();
    expect(await svc.perks("u3")).toMatchObject({ tier: "free" });
  });

  it("downgrade waits for the renewal; upgrade is paid prorated now", async () => {
    const now = { t: T0 };
    const { svc, seed } = service(now);
    const r = (await svc.buy("u4", "max", "monthly", CONSENT)) as { purchase: { intentId: string } };
    seed.intents.get(r.purchase.intentId)!.status = "settled";
    await svc.tick();
    expect(await svc.buy("u4", "pro", "monthly")).toEqual({ ok: true, kind: "scheduled", change: { tier: "pro", cycle: "monthly" } });
    expect((await svc.view("u4")).current).toMatchObject({ tier: "max", pendingChange: { tier: "pro", cycle: "monthly" } });

    const half = T0 + (addMonths(T0, 1) - T0) / 2;
    now.t = half;
    const up = (await svc.buy("u4", "ultra", "monthly", CONSENT)) as { ok: boolean; purchase: { kind: string; usd: number; intentId: string } };
    expect(up.purchase).toMatchObject({ kind: "upgrade", usd: 50 });
    seed.intents.get(up.purchase.intentId)!.status = "settled";
    await svc.tick();
    expect(await svc.perks("u4")).toMatchObject({ tier: "ultra" });
    const g = seed.grants.find((x) => x.funding.id === up.purchase.intentId)!;
    expect(g.paid).toBe(usdToSats(50, BTC));

    // At the renewal the scheduled downgrade applies.
    seed.bought = 1_000_000;
    await svc.settings("u4", { autoRenew: true });
    now.t = addMonths(T0, 1) + 60_000;
    await svc.tick();
    expect((await svc.view("u4")).current).toMatchObject({ tier: "pro", pendingChange: null });
  });

  it("renewing early is refused; cancel turns auto-renew off", async () => {
    const now = { t: T0 };
    const { svc, seed } = service(now);
    const r = (await svc.buy("u5", "pro", "monthly", CONSENT)) as { purchase: { intentId: string } };
    seed.intents.get(r.purchase.intentId)!.status = "settled";
    await svc.tick();
    expect(await svc.buy("u5", "pro", "monthly", CONSENT)).toMatchObject({ ok: false, error: "already_on_plan" });
    await svc.settings("u5", { autoRenew: true });
    await svc.settings("u5", { cancel: true });
    expect((await svc.view("u5")).current).toMatchObject({ autoRenew: false, pendingChange: null });
  });

  it("an invoice needs the checkout consent; it is kept on the purchase and then on the payment", async () => {
    const now = { t: T0 };
    const { svc, seed } = service(now);
    for (const c of [undefined, null]) expect(await svc.buy("u6", "pro", "monthly", c)).toMatchObject({ ok: false, status: 400, error: "consent_required" });
    expect(seed.intents.size).toBe(0);
    const r = (await svc.buy("u6", "pro", "monthly", CONSENT)) as { purchase: { intentId: string; consent: unknown } };
    expect(r.purchase.consent).toEqual(CONSENT);
    expect((await svc.state("u6")).state.purchases[0].consent).toEqual(CONSENT);
    seed.intents.get(r.purchase.intentId)!.status = "settled";
    await svc.tick();
    expect((await svc.state("u6")).state.term!.fundings[0]).toMatchObject({ id: r.purchase.intentId, consent: CONSENT });
    // A scheduled change (nothing to pay) doesn't need it.
    expect(await svc.buy("u6", "free", "monthly")).toMatchObject({ ok: true, kind: "scheduled" });
  });

  it("off: no perks (the services' settings apply), no purchases", async () => {
    const { coord } = fakeSeed();
    const svc = new PlanService({ enabled: false, catalog: CAT, rows: memoryRows(), coord: coord as never, btcUsd: async () => BTC });
    expect(await svc.perks("u")).toBeNull();
    expect(await svc.buy("u", "pro", "monthly")).toMatchObject({ ok: false, error: "plans_off" });
  });
});
