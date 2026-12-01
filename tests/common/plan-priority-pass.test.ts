import { generateKeyPairSync, sign } from "node:crypto";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { PLAN_PASS_MAX_LIFETIME_MS, PLAN_PASS_TTL_MS, planPassExpiresAtMs, planPassRank, signPlanPriorityPass, verifyPlanPriorityPass } from "../../src/common/plan-priority-pass.js";
import { parseSigningKey, parseVerifyKey, publicKeyBase64, signPortalAction, verifyPortalAction } from "../../src/security/portal-action.js";
import { registerPlanRoutes } from "../../src/portal/plans/routes.js";
import type { PlanService } from "../../src/portal/plans/service.js";
import { PLAN_PASS_SEND_MARGIN_MS, withHeldPlanPass } from "../../src/swarm/local-forwarder.js";

/*
 * Signed priority pass (docs/plans-design.md "Built: step 3"): the portal signs a short-lived pass
 * for one account; a coordinator ranks a direct call by it only when the portal's key signed it, it
 * hasn't expired and its account is the one billed.
 */

const newKey = () => parseSigningKey(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
const key = newKey();
const other = newKey();
const verifyKeys = [parseVerifyKey(publicKeyBase64(key))];
const T0 = 1_800_000_000_000;

describe("verifyPlanPriorityPass", () => {
  it("accepts a pass the portal signed for the billed account, until it ends", () => {
    const { pass, expiresAtMs } = signPlanPriorityPass(key, { accountId: "acct-u1", priority: "top", nowMs: T0 });
    expect(expiresAtMs).toBe(T0 + PLAN_PASS_TTL_MS);
    expect(planPassExpiresAtMs(pass)).toBe(expiresAtMs);
    expect(verifyPlanPriorityPass(pass, { keys: verifyKeys, accountId: "acct-u1", nowMs: T0 + 1_000 })).toMatchObject({ ok: true, priority: "top", rank: 2 });
    expect(planPassRank(pass, verifyKeys, "acct-u1", T0 + PLAN_PASS_TTL_MS - 1)).toBe(2);
    const pri = signPlanPriorityPass(key, { accountId: "acct-u1", priority: "priority", nowMs: T0 }).pass;
    expect(planPassRank(pri, verifyKeys, "acct-u1", T0)).toBe(1);
  });

  it("refuses a forged pass (another key, or a payload changed after signing)", () => {
    const forged = signPlanPriorityPass(other, { accountId: "acct-u1", priority: "top", nowMs: T0 }).pass;
    expect(verifyPlanPriorityPass(forged, { keys: verifyKeys, accountId: "acct-u1", nowMs: T0 })).toEqual({ ok: false, reason: "bad_signature" });
    // Promote a priority pass to top by editing its payload: the signature no longer matches.
    const real = signPlanPriorityPass(key, { accountId: "acct-u1", priority: "priority", nowMs: T0 }).pass;
    const [body, sig] = real.split(".");
    const edited = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), priority: "top" })).toString("base64url");
    expect(verifyPlanPriorityPass(`${edited}.${sig}`, { keys: verifyKeys, accountId: "acct-u1", nowMs: T0 }).ok).toBe(false);
    expect(planPassRank("garbage", verifyKeys, "acct-u1", T0)).toBe(0);
    expect(planPassRank(undefined, verifyKeys, "acct-u1", T0)).toBe(0);
    expect(verifyPlanPriorityPass(real, { keys: [], accountId: "acct-u1", nowMs: T0 })).toEqual({ ok: false, reason: "no_keys" });
  });

  it("refuses an expired pass, one from the future, and one that lives too long", () => {
    const { pass } = signPlanPriorityPass(key, { accountId: "acct-u1", priority: "top", nowMs: T0 });
    expect(verifyPlanPriorityPass(pass, { keys: verifyKeys, accountId: "acct-u1", nowMs: T0 + PLAN_PASS_TTL_MS })).toEqual({ ok: false, reason: "expired" });
    expect(verifyPlanPriorityPass(pass, { keys: verifyKeys, accountId: "acct-u1", nowMs: T0 - 60_000 })).toEqual({ ok: false, reason: "not_yet_valid" });
    // A pass hand-made with a long life (signed with the real key) is still refused.
    const payload = Buffer.from(JSON.stringify({ v: 1, typ: "plan-priority-pass", aud: "coordinator-queue", accountId: "acct-u1", priority: "top", nonce: "n", iat: T0, exp: T0 + PLAN_PASS_MAX_LIFETIME_MS + 1 }));
    const long = `${payload.toString("base64url")}.${sign(null, Buffer.concat([Buffer.from("edgecoder-plan-priority-pass-v1\n"), payload]), key).toString("base64url")}`;
    expect(verifyPlanPriorityPass(long, { keys: verifyKeys, accountId: "acct-u1", nowMs: T0 })).toEqual({ ok: false, reason: "lifetime_too_long" });
  });

  it("never boosts a different account", () => {
    const { pass } = signPlanPriorityPass(key, { accountId: "acct-u1", priority: "top", nowMs: T0 });
    expect(verifyPlanPriorityPass(pass, { keys: verifyKeys, accountId: "acct-u2", nowMs: T0 })).toEqual({ ok: false, reason: "wrong_account" });
    expect(planPassRank(pass, verifyKeys, "", T0)).toBe(0);
  });

  it("is not interchangeable with a portal action assertion signed by the same key", () => {
    const assertion = signPortalAction(key, { accountId: "acct-u1", action: "payout.withdraw", body: { bolt11: "lnbc1" } });
    expect(verifyPlanPriorityPass(assertion, { keys: verifyKeys, accountId: "acct-u1" }).ok).toBe(false);
    const { pass } = signPlanPriorityPass(key, { accountId: "acct-u1", priority: "top" });
    return verifyPortalAction(pass, { accountId: "acct-u1", action: "payout.withdraw", body: { bolt11: "lnbc1" } }, { keys: verifyKeys, nonceOnce: async () => true }).then((r) => expect(r).toEqual({ ok: false, reason: "bad_signature" }));
  });
});

describe("POST /portal/api/plans/priority-pass", () => {
  const saved = process.env.PORTAL_ACTION_SIGNING_KEY;
  afterEach(() => {
    if (saved === undefined) delete process.env.PORTAL_ACTION_SIGNING_KEY;
    else process.env.PORTAL_ACTION_SIGNING_KEY = saved;
  });

  function build(opts: { enabled: boolean; priority: "standard" | "priority" | "top"; user?: string | null }) {
    const plans = { enabled: opts.enabled, perks: async () => (opts.enabled ? { priority: opts.priority } : null) } as unknown as PlanService;
    const app = Fastify();
    registerPlanRoutes(app, { plans, getCurrentUser: async () => (opts.user === null ? null : { userId: opts.user ?? "u1" }) });
    return app;
  }

  it("issues Max and Ultra a pass for their own account, signed with the portal's key", async () => {
    process.env.PORTAL_ACTION_SIGNING_KEY = key.export({ format: "pem", type: "pkcs8" }).toString();
    const res = await build({ enabled: true, priority: "top" }).inject({ method: "POST", url: "/portal/api/plans/priority-pass" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const j = res.json();
    expect(j.priority).toBe("top");
    expect(verifyPlanPriorityPass(j.pass, { keys: verifyKeys, accountId: "acct-u1" })).toMatchObject({ ok: true, rank: 2, expiresAtMs: j.expiresAtMs });
  });

  it("gives no pass to Free/Pro, with plans off, without a signing key, or when signed out", async () => {
    process.env.PORTAL_ACTION_SIGNING_KEY = key.export({ format: "pem", type: "pkcs8" }).toString();
    for (const app of [build({ enabled: true, priority: "standard" }), build({ enabled: false, priority: "top" })]) {
      const res = await app.inject({ method: "POST", url: "/portal/api/plans/priority-pass" });
      expect(res.json()).toEqual({ pass: null, priority: "standard" });
    }
    expect((await build({ enabled: true, priority: "top", user: null }).inject({ method: "POST", url: "/portal/api/plans/priority-pass" })).statusCode).toBe(401);
    delete process.env.PORTAL_ACTION_SIGNING_KEY;
    expect((await build({ enabled: true, priority: "top" }).inject({ method: "POST", url: "/portal/api/plans/priority-pass" })).json().pass).toBeNull();
  });
});

describe("withHeldPlanPass (the agent's forwarder)", () => {
  const { pass, expiresAtMs } = signPlanPriorityPass(key, { accountId: "acct-u1", priority: "top", nowMs: T0 });
  const raw = JSON.stringify({ taskId: "t1", model: "m" });

  it("adds the held pass to a model call until it ends", () => {
    expect(JSON.parse(withHeldPlanPass(raw, JSON.parse(raw), pass, T0))).toEqual({ taskId: "t1", model: "m", planPass: pass });
    expect(withHeldPlanPass(raw, JSON.parse(raw), pass, expiresAtMs - PLAN_PASS_SEND_MARGIN_MS)).toBe(raw);
  });

  it("leaves the body alone with no pass, a caller's own pass, or a body that isn't an object", () => {
    expect(withHeldPlanPass(raw, JSON.parse(raw), null, T0)).toBe(raw);
    const own = JSON.stringify({ taskId: "t1", planPass: "theirs" });
    expect(withHeldPlanPass(own, JSON.parse(own), pass, T0)).toBe(own);
    expect(withHeldPlanPass("[1]", [1], pass, T0)).toBe("[1]");
  });
});
