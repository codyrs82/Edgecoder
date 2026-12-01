import { generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cachedPlanPriorityLookup, setPlanPriorityLookup, withPlanPriority } from "../../src/portal/plans/queue-priority.js";
import { portalCoordinatorTransport } from "../../src/portal/routes/compute.js";
import { configurePortalCoordinatorAuth } from "../../src/portal/coordinator-request.js";
import { verifyPortalRequest } from "../../src/security/service-request-signing.js";
import { trustedPlanRank } from "../../src/common/plan-priority.js";

/*
 * Plans step 3: the portal sends the buyer's plan priority with each model call it forwards, inside
 * the signed body, only while plans are on and only above standard.
 */

afterEach(() => setPlanPriorityLookup(null));

describe("withPlanPriority", () => {
  const body = { taskId: "t1", model: "m", messages: [] };

  it("leaves the body as it was with plans off (no lookup)", async () => {
    expect(await withPlanPriority("/inference/submit", body, "acct-u1")).toBe(body);
  });

  it("adds priority and top to model calls only", async () => {
    setPlanPriorityLookup(async (acct) => (acct === "acct-ultra" ? "top" : acct === "acct-max" ? "priority" : "standard"));
    expect(await withPlanPriority("/inference/submit", body, "acct-ultra")).toEqual({ ...body, planPriority: "top" });
    expect(await withPlanPriority("/inference/submit", body, "acct-max")).toEqual({ ...body, planPriority: "priority" });
    // Standard is not sent: the request is exactly today's.
    expect(await withPlanPriority("/inference/submit", body, "acct-free")).toBe(body);
    // Not a queued call.
    expect(await withPlanPriority("/inference/stream", body, "acct-ultra")).toBe(body);
    expect(await withPlanPriority("/inference/models", undefined, "acct-ultra")).toBeUndefined();
  });

  it("sends nothing when the lookup fails", async () => {
    setPlanPriorityLookup(async () => {
      throw new Error("db down");
    });
    expect(await withPlanPriority("/inference/submit", body, "acct-ultra")).toBe(body);
  });
});

describe("cachedPlanPriorityLookup", () => {
  it("maps acct-<userId> to the plan's priority and caches it for the TTL", async () => {
    let t = 0;
    const perks = vi.fn(async (userId: string) => (userId === "u1" ? { priority: "top" as const } : null));
    const lookup = cachedPlanPriorityLookup(perks, { ttlMs: 1_000, now: () => t });
    expect(await lookup("acct-u1")).toBe("top");
    expect(await lookup("acct-u1")).toBe("top");
    expect(perks).toHaveBeenCalledTimes(1);
    expect(perks).toHaveBeenCalledWith("u1");
    t = 1_000;
    await lookup("acct-u1");
    expect(perks).toHaveBeenCalledTimes(2);
    expect(await lookup("acct-u2")).toBeNull();
    // Not a portal account id: never looked up.
    expect(await lookup("agent-xyz")).toBeNull();
    expect(perks).toHaveBeenCalledTimes(3);
  });
});

describe("portal -> coordinator transport", () => {
  const portal = generateKeyPairSync("ed25519");
  let server: Server;
  let base = "";
  const received: Array<{ headers: Record<string, unknown>; raw: string; method: string; url: string }> = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        received.push({ headers: req.headers as Record<string, unknown>, raw, method: req.method ?? "", url: req.url ?? "" });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    configurePortalCoordinatorAuth({ signingKey: () => portal.privateKey });
  });
  afterAll(async () => {
    configurePortalCoordinatorAuth({});
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("puts the priority in the signed body; the coordinator believes it only with a good signature", async () => {
    setPlanPriorityLookup(async () => "top");
    const transport = portalCoordinatorTransport({ PORTAL_SERVICE_TOKEN: undefined, discoverCoordinatorUrlsForPortal: async () => [base] }, "acct-u1");
    received.length = 0;
    const r = await transport("POST", "/inference/submit", { taskId: "t1", model: "m" });
    expect(r.status).toBe(200);
    const got = received[0];
    expect(JSON.parse(got.raw).planPriority).toBe("top");
    const decision = await verifyPortalRequest({ headers: got.headers, method: got.method, path: got.url, rawBody: got.raw, keys: [portal.publicKey], audiences: null });
    expect(decision.ok).toBe(true);
    expect(trustedPlanRank(JSON.parse(got.raw).planPriority, decision.ok)).toBe(2);

    // A client that edits the body to promote itself breaks the signature: treated as standard.
    const forged = got.raw.replace('"top"', '"top" ').replace("t1", "t2");
    const bad = await verifyPortalRequest({ headers: got.headers, method: got.method, path: got.url, rawBody: forged, keys: [portal.publicKey], audiences: null });
    expect(bad.ok).toBe(false);
    expect(trustedPlanRank(JSON.parse(forged).planPriority, bad.ok)).toBe(0);
  });

  it("sends today's body with plans off", async () => {
    const transport = portalCoordinatorTransport({ PORTAL_SERVICE_TOKEN: undefined, discoverCoordinatorUrlsForPortal: async () => [base] }, "acct-u1");
    received.length = 0;
    await transport("POST", "/inference/submit", { taskId: "t1", model: "m" });
    expect(JSON.parse(received[0].raw)).toEqual({ taskId: "t1", model: "m" });
  });
});
