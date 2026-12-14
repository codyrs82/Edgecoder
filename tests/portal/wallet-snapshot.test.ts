import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getControlPlaneAdmin } from "../../src/portal/control-plane-admin.js";
import { loadWalletSnapshot } from "../../src/portal/wallet-snapshot.js";

/**
 * GET /dashboard/summary's walletSnapshot (the Credits tile). Production sets no CONTROL_PLANE_URL,
 * only CONTROL_PLANE_ADMIN_URLS (the seeds' internal listeners): the snapshot must be read there,
 * moving past a seed that is down.
 */
describe("dashboard wallet snapshot", () => {
  const controlPlane = Fastify();
  const seen: Array<{ url: string; auth: unknown; svc: unknown }> = [];
  let cpUrl = "";

  beforeAll(async () => {
    controlPlane.addHook("onRequest", async (req) => void seen.push({ url: req.url, auth: req.headers.authorization, svc: req.headers["x-portal-service-token"] }));
    controlPlane.get("/credits/:id/balance", async (req) => ({ accountId: (req.params as { id: string }).id, balance: 500 }));
    controlPlane.get("/credits/:id/history", async () => ({ history: [{ type: "earn", credits: 500, reason: "plan_grant" }] }));
    controlPlane.get("/wallets/:id", async () => ({ wallets: [{ walletType: "lightning" }], paymentIntents: [] }));
    controlPlane.get("/economy/credits/:id/quote", async (_req, reply) => reply.code(500).send({ error: "no_price" }));
    await controlPlane.listen({ port: 0, host: "127.0.0.1" });
    const addr = controlPlane.server.address();
    cpUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });
  afterAll(async () => {
    await controlPlane.close();
  });

  const get = (urls: string[]) => (path: string) =>
    getControlPlaneAdmin({ urls, token: "cp-admin", path, headers: { "x-portal-service-token": "svc" }, timeoutMs: 2000 });

  it("reads balance, history and wallets from the second seed when the first is down", async () => {
    seen.length = 0;
    const snap = await loadWalletSnapshot("u1", { configured: true, get: get(["http://127.0.0.1:1", cpUrl]) });
    expect(snap).toEqual({
      credits: { accountId: "acct-u1", balance: 500 },
      quote: null,
      creditHistory: [{ type: "earn", credits: 500, reason: "plan_grant" }],
      wallets: [{ walletType: "lightning" }],
      paymentIntents: []
    });
    expect(seen.map((s) => s.url).sort()).toEqual(["/credits/acct-u1/balance", "/credits/acct-u1/history", "/economy/credits/acct-u1/quote", "/wallets/acct-u1"]);
    expect(seen.every((s) => s.auth === "Bearer cp-admin" && s.svc === "svc")).toBe(true);
  });

  it("is empty (no requests) when no control plane is configured, and when none answers", async () => {
    seen.length = 0;
    expect(await loadWalletSnapshot("u1", { configured: false, get: get([cpUrl]) })).toEqual({ credits: null, creditHistory: [], wallets: [], paymentIntents: [] });
    expect(seen).toEqual([]);
    expect(await loadWalletSnapshot("u1", { configured: true, get: get(["http://127.0.0.1:1"]) })).toEqual({ credits: null, quote: null, creditHistory: [], wallets: [], paymentIntents: [] });
  });
});
