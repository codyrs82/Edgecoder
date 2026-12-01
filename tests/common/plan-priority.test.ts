import { describe, expect, it } from "vitest";
import { DEFAULT_PLAN_AGING_MS, effectivePlanRank, planAgingMsFromEnv, planRankOf, trustedPlanRank } from "../../src/common/plan-priority.js";

describe("plan queue priority (plans step 3)", () => {
  it("ranks the known tiers and nothing else", () => {
    expect(planRankOf("standard")).toBe(0);
    expect(planRankOf("priority")).toBe(1);
    expect(planRankOf("top")).toBe(2);
    for (const v of ["TOP", "ultra", "", undefined, null, 2, {}, "__proto__", "constructor"]) expect(planRankOf(v)).toBe(0);
  });

  it("believes a priority only from the portal", () => {
    expect(trustedPlanRank("top", true)).toBe(2);
    expect(trustedPlanRank("priority", true)).toBe(1);
    expect(trustedPlanRank("top", false)).toBe(0);
    expect(trustedPlanRank("bogus", true)).toBe(0);
  });

  it("ages a waiting call one rank per step, capped at top", () => {
    expect(effectivePlanRank(0, 0, 5_000)).toBe(0);
    expect(effectivePlanRank(0, 4_999, 5_000)).toBe(0);
    expect(effectivePlanRank(0, 5_000, 5_000)).toBe(1);
    expect(effectivePlanRank(0, 10_000, 5_000)).toBe(2);
    expect(effectivePlanRank(1, 5_000, 5_000)).toBe(2);
    expect(effectivePlanRank(2, 60_000, 5_000)).toBe(2);
    // Aging 0: every call ranks the same (plan priority off).
    expect(effectivePlanRank(0, 0, 0)).toBe(effectivePlanRank(2, 0, 0));
  });

  it("reads PLAN_PRIORITY_AGING_MS within bounds", () => {
    expect(planAgingMsFromEnv({})).toBe(DEFAULT_PLAN_AGING_MS);
    expect(planAgingMsFromEnv({ PLAN_PRIORITY_AGING_MS: "" })).toBe(DEFAULT_PLAN_AGING_MS);
    expect(planAgingMsFromEnv({ PLAN_PRIORITY_AGING_MS: "abc" })).toBe(DEFAULT_PLAN_AGING_MS);
    expect(planAgingMsFromEnv({ PLAN_PRIORITY_AGING_MS: "0" })).toBe(0);
    expect(planAgingMsFromEnv({ PLAN_PRIORITY_AGING_MS: "2500" })).toBe(2_500);
    expect(planAgingMsFromEnv({ PLAN_PRIORITY_AGING_MS: "999999" })).toBe(120_000);
    expect(planAgingMsFromEnv({ PLAN_PRIORITY_AGING_MS: "-5" })).toBe(0);
  });
});
