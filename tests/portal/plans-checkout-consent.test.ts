import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { TERMS_VERSION } from "../../src/common/legal-notices.js";
import { PLAN_CHECKOUT_CONSENT, registerPlansPage } from "../../src/portal/pages/plans.js";
import { registerPlanRoutes } from "../../src/portal/plans/routes.js";
import type { PlanConsent } from "../../src/portal/plans/logic.js";
import type { PlanService } from "../../src/portal/plans/service.js";

// Plan checkout consent (Terms section 4A): the web page's required box, and the route that makes
// the invoice passing `consentImmediateSupply` on to the service (which refuses an invoice without it,
// tests/portal/plans-service.test.ts).

function build() {
  const calls: Array<{ tier: string; cycle: string; consent: PlanConsent | null | undefined }> = [];
  const plans = {
    enabled: true,
    async buy(_userId: string, tier: string, cycle: string, consent?: PlanConsent | null) {
      calls.push({ tier, cycle, consent });
      if (!consent) return { ok: false, status: 400, error: "consent_required", message: "Tick the box to start your plan now." };
      return { ok: true, kind: "invoice", purchase: { intentId: "i1", invoice: "lnbc1", kind: "new", tier, cycle, usd: 20, sats: 33_000, expiresAtMs: 1 } };
    },
  } as unknown as PlanService;
  const app = Fastify();
  registerPlanRoutes(app, { plans, getCurrentUser: async () => ({ userId: "u1" }) });
  registerPlansPage(app);
  return { app, calls };
}

describe("plan checkout consent", () => {
  it("the route needs consentImmediateSupply: true for an invoice, and records the time and Terms version", async () => {
    const { app, calls } = build();
    for (const extra of [{}, { consentImmediateSupply: false }]) {
      const res = await app.inject({ method: "POST", url: "/portal/api/plans/buy", payload: { tier: "pro", cycle: "monthly", ...extra } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe("consent_required");
    }
    expect(calls.map((c) => c.consent)).toEqual([null, null]);
    // Only a boolean: "true" as a string is not consent.
    expect((await app.inject({ method: "POST", url: "/portal/api/plans/buy", payload: { tier: "pro", consentImmediateSupply: "true" } })).statusCode).toBe(400);
    expect(calls).toHaveLength(2);

    const before = Date.now();
    const ok = await app.inject({ method: "POST", url: "/portal/api/plans/buy", payload: { tier: "pro", cycle: "annual", consentImmediateSupply: true } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ intentId: "i1", invoice: "lnbc1" });
    const c = calls[2];
    expect(c).toMatchObject({ tier: "pro", cycle: "annual", consent: { termsVersion: TERMS_VERSION } });
    expect(c.consent!.atMs).toBeGreaterThanOrEqual(before);
    expect(c.consent!.atMs).toBeLessThanOrEqual(Date.now());
  });

  it("the Plans page has the box, linked to the Terms' Plans section, and paid buttons wait for it", async () => {
    const { app } = build();
    const res = await app.inject({ url: "/portal/settings/plans" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<input id="plConsent" type="checkbox" />');
    expect(res.body).toContain(PLAN_CHECKOUT_CONSENT);
    expect(res.body).toContain('href="/terms#4a-plans"');
    expect(res.body).toContain('b.disabled = !$("plConsent").checked');
    expect(res.body).toContain('consentImmediateSupply: $("plConsent").checked');
    // The line says both things the law asks for: start now, and the 14-day right lost once it starts.
    expect(PLAN_CHECKOUT_CONSENT).toMatch(/start my plan now/i);
    expect(PLAN_CHECKOUT_CONSENT).toMatch(/lose my right to cancel within 14 days/);
  });
});
