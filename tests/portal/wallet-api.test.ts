import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerWalletApiRoutes, walletOverviewView } from "../../src/portal/routes/wallet-api.js";

const BOLT11_FAKE = "lnbcrt200u1pnz8kq0pp5qy7d3xw6r0mnt9vxk2c8a0l4ghs3e5u7wqzq3jf2ky6v8s0n9pxsdqqcqzzsxqyz5vqsp5h7e2d9k6c0w3m8xr5qv4n2t7l9s6f3a7g8j0p5q2z4y7x6c3";

/** A coordinator that answers like the real one for the routes the wallet calls. */
async function fakeCoordinator(opts: { payouts?: boolean } = {}) {
  const seen: Array<{ method: string; path: string; body: any; token: unknown }> = [];
  const co = Fastify();
  const note = (req: any) => seen.push({ method: req.method, path: req.url, body: req.body, token: req.headers["x-portal-service-token"] });
  co.post("/account/summary", async (req) => (note(req), { accountId: (req.body as any).accountId, cSats: 19700, earnedSats: 1234, routingFeeSats: 2.4, recent: [{ type: "earn", cSats: 19700, reason: "credit_purchase:pi-1", atMs: 1 }, { type: "earn", cSats: 2.4, reason: "routing_fee:t1", taskId: "t1", atMs: 2, coordinator: "coord.example.org" }] }));
  co.post("/account/usage", async (req) => (note(req), { sinceMs: 1, totals: { requests: 3, promptTokens: 10, outputTokens: 5 }, byCategory: { sinceMs: (req.body as any).sinceMs ?? 1, untilMs: 9, totalCSats: 12, categories: [{ key: "gpu", cSats: 9, pct: 75, count: 2 }, { key: "web", cSats: 3, pct: 25, count: 1 }] } }));
  co.get("/inference/models", async (req) => (note(req), { models: [{ model: "qwen3.5:9b", agents: 2, classes: ["gpu"], cSatsPerMTokens: { input: 40, output: 100 } }], classes: { gpu: { label: "GPU", cSatsPerSecondBaseTier: 0.05 } } }));
  co.get("/economy/rates/current", async (req) => (note(req), { epoch: { btcUsd: 100000, createdAtMs: 5 }, stale: false }));
  co.get("/economy/market/book", async (req) => (note(req), { books: [], networkFeeBps: 500, purchaseFeeBps: 150 }));
  co.get("/economy/payouts/:accountId", async (req, reply) => {
    note(req);
    if (opts.payouts === false) return reply.code(503).send({ error: "nope" });
    return { accountId: (req.params as any).accountId, balance: { earnedMsat: 1_234_000, heldMsat: 234_000, maturesAtMs: 99, paidMsat: 0, pendingMsat: 0, payableMsat: 1_000_000, capacityMsat: 5e9 }, payouts: [], policy: { network: "regtest", minPayoutSats: 1000, maxFeeBps: 100, lightningEnabled: true, paused: false, limits: { maxSingleSats: 100000 } } };
  });
  co.post("/account/buy", async (req) => {
    note(req);
    const amountSats = (req.body as any).amountSats;
    const feeSats = Math.floor((amountSats * 150) / 10000);
    return { intentId: "pi-1", invoice: BOLT11_FAKE, amountSats, cSats: amountSats - feeSats, feeSats, network: "regtest", expiresInSeconds: 900 };
  });
  co.post("/account/intent", async (req, reply) => {
    note(req);
    if ((req.body as any).intentId !== "pi-1") return reply.code(404).send({ error: "unknown_intent" });
    return { intentId: "pi-1", status: "settled", cSats: 19700 };
  });
  const ADDR = "bcrt1pqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqsxs0cuf";
  co.post("/account/onchain/address", async (req) => (note(req), { enabled: true, network: "regtest", address: ADDR, uri: `bitcoin:${ADDR.toUpperCase()}`, confirmationsRequired: 1, minSats: 10000, deposits: [] }));
  co.post("/account/onchain/deposits", async (req) => (note(req), { enabled: true, network: "regtest", address: ADDR, confirmationsRequired: 1, minSats: 10000, deposits: [{ txid: "aa".repeat(32), vout: 0, amountSats: 50000, confirmations: 0, requiredConfirmations: 1, status: "pending" }] }));
  await co.listen({ port: 0, host: "127.0.0.1" });
  const addr = co.server.address() as { port: number };
  return { co, seen, url: `http://127.0.0.1:${addr.port}` };
}

async function portal(coordUrl: string | null) {
  const app = Fastify();
  registerWalletApiRoutes(app, {
    store: {} as never,
    getCurrentUser: async (req: { headers: Record<string, unknown> }) => (req.headers.cookie === "session" ? ({ userId: "u1" } as never) : null),
    PORTAL_SERVICE_TOKEN: "svc",
    discoverCoordinatorUrlsForPortal: async () => (coordUrl ? [coordUrl] : []),
    fallbackNetwork: "signet",
  });
  return app;
}

describe("portal wallet API", () => {
  let coord: Awaited<ReturnType<typeof fakeCoordinator>>;
  let app: FastifyInstance;
  const auth = { cookie: "session" };
  beforeAll(async () => {
    coord = await fakeCoordinator();
    app = await portal(coord.url);
  });
  afterAll(async () => {
    await app.close();
    await coord.co.close();
  });

  it("needs a signed-in user", async () => {
    for (const [method, url] of [["GET", "/portal/api/wallet/overview"], ["POST", "/portal/api/wallet/topup"], ["GET", "/portal/api/wallet/topup/pi-1"]] as const) {
      expect((await app.inject({ method, url, payload: method === "POST" ? { amountSats: 20000 } : undefined })).statusCode, url).toBe(401);
    }
  });

  it("gathers balance, network, rate, fees, prices and payouts for the session's account", async () => {
    const r = await app.inject({ url: "/portal/api/wallet/overview", headers: auth });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      connected: true,
      network: "regtest",
      networkSource: "coordinator",
      accountId: "acct-u1",
      cSats: 19700,
      earnedSats: 1234,
      // Routing fees: part of the earnings, each row naming the coordinator that routed the call.
      routingFeeSats: 2.4,
      recent: [expect.anything(), { type: "earn", cSats: 2.4, reason: "routing_fee:t1", taskId: "t1", atMs: 2, coordinator: "coord.example.org" }],
      btcUsd: 100000,
      fees: { purchaseFeeBps: 150, networkFeeBps: 500 },
      topup: { minSats: 100, maxSats: 1_000_000 },
      models: [{ model: "qwen3.5:9b", cSatsPerMTokens: { input: 40, output: 100 } }],
      payouts: { balance: { heldMsat: 234_000, maturesAtMs: 99, payableMsat: 1_000_000 }, policy: { paused: false, network: "regtest" } },
    });
    expect(coord.seen.find((s) => s.path === "/economy/payouts/acct-u1")).toMatchObject({ method: "GET", token: "svc" });
    expect(coord.seen.find((s) => s.path === "/account/summary")).toMatchObject({ body: { accountId: "acct-u1" } });
  });

  it("creates a top-up invoice through /account/buy for the session's account and passes the coordinator's pricing through", async () => {
    const r = await app.inject({ method: "POST", url: "/portal/api/wallet/topup", headers: auth, payload: { amountSats: 20000, accountId: "acct-someone-else" } });
    expect(r.statusCode).toBe(200);
    const { qrSvg, ...rest } = r.json();
    expect(rest).toEqual({ intentId: "pi-1", invoice: BOLT11_FAKE, amountSats: 20000, cSats: 19700, feeSats: 300, network: "regtest", expiresInSeconds: 900 });
    // The invoice's QR code, drawn by the portal from the BOLT11 string.
    expect(qrSvg).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
    const call = coord.seen.filter((s) => s.path === "/account/buy").at(-1);
    expect(call).toMatchObject({ body: { amountSats: 20000, accountId: "acct-u1" }, token: "svc" });
  });

  it("refuses amounts outside 100 to 1,000,000 whole sats", async () => {
    for (const amountSats of [99, 1_000_001, 10.5, "20000"]) {
      const r = await app.inject({ method: "POST", url: "/portal/api/wallet/topup", headers: auth, payload: { amountSats } });
      expect(r.statusCode, String(amountSats)).toBe(400);
    }
  });

  it("reports whether a top-up was paid, and relays unknown intents", async () => {
    expect((await app.inject({ url: "/portal/api/wallet/topup/pi-1", headers: auth })).json()).toEqual({ intentId: "pi-1", status: "settled", cSats: 19700 });
    expect((await app.inject({ url: "/portal/api/wallet/topup/pi-2", headers: auth })).statusCode).toBe(404);
    expect(coord.seen.filter((s) => s.path === "/account/intent").at(-1)).toMatchObject({ body: { intentId: "pi-2", accountId: "acct-u1" } });
  });

  it("without a coordinator: not connected, the portal's network, and a 503 for top-ups", async () => {
    const offline = await portal(null);
    const r = (await offline.inject({ url: "/portal/api/wallet/overview", headers: auth })).json();
    expect(r).toMatchObject({ connected: false, network: "signet", networkSource: "portal", cSats: null, btcUsd: null, payouts: null, fees: { purchaseFeeBps: null, networkFeeBps: null } });
    expect((await offline.inject({ method: "POST", url: "/portal/api/wallet/topup", headers: auth, payload: { amountSats: 20000 } })).statusCode).toBe(503);
    await offline.close();
  });
});

describe("Fund with Bitcoin", () => {
  it("gets the session account's deposit address with a bitcoin: QR, and lists its deposits", async () => {
    const coord = await fakeCoordinator();
    const app = await portal(coord.url);
    expect((await app.inject({ method: "POST", url: "/portal/api/wallet/onchain/address" })).statusCode).toBe(401);
    const r = await app.inject({ method: "POST", url: "/portal/api/wallet/onchain/address", headers: { cookie: "session" }, payload: { accountId: "acct-other" } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ enabled: true, address: expect.stringMatching(/^bcrt1p/), confirmationsRequired: 1 });
    expect(r.json().qrSvg).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
    expect(coord.seen.find((s) => s.path === "/account/onchain/address")).toMatchObject({ body: { accountId: "acct-u1" }, token: "svc" });
    const d = await app.inject({ url: "/portal/api/wallet/onchain", headers: { cookie: "session" } });
    expect(d.json().deposits).toEqual([expect.objectContaining({ amountSats: 50000, confirmations: 0, status: "pending" })]);
    await app.close();
    await coord.co.close();
  });

  it("shares the top-up rate limit (an address can come from the node)", async () => {
    const { rateLimitFor, TOPUP_RATE_LIMIT } = await import("../../src/portal/security.js");
    expect(rateLimitFor("/portal/api/wallet/onchain/address", "POST")).toEqual(TOPUP_RATE_LIMIT);
  });
});

describe("walletOverviewView", () => {
  it("never reports a network the coordinator did not state as coming from it", () => {
    const v = walletOverviewView({ fallbackNetwork: "bitcoin", overview: { connected: true, account: { cSats: 1 } }, rates: null, book: null, payouts: { policy: {} } });
    expect(v).toMatchObject({ network: "bitcoin", networkSource: "portal", connected: true, btcUsd: null });
  });

  it("keeps `launch` as null for shipped clients that still decode it (the soft-launch caps are gone)", () => {
    const launch = { mode: "invite", maxBuySatsPerDay: 50000, maxBalanceSats: 200000, maxPayoutSatsPerDay: 50000, boughtWindowSats: 1200 };
    const v = walletOverviewView({ fallbackNetwork: "bitcoin", overview: null, rates: null, book: null, payouts: { policy: { launch } } });
    expect(v).toHaveProperty("launch", null);
    expect(walletOverviewView({ fallbackNetwork: "bitcoin", overview: null, rates: null, book: null, payouts: null })).toHaveProperty("launch", null);
  });
});

describe("wallet top-up rate limit", () => {
  it("the session top-up carries the same limit as the API top-up (each one creates a Lightning invoice)", async () => {
    const { rateLimitFor, TOPUP_RATE_LIMIT } = await import("../../src/portal/security.js");
    expect(rateLimitFor("/portal/api/wallet/topup", "POST")).toEqual(TOPUP_RATE_LIMIT);
    expect(rateLimitFor("/v1/account/topup", "POST")).toEqual(TOPUP_RATE_LIMIT);
    expect(rateLimitFor("/portal/api/wallet/topup/abc", "GET")).toBeUndefined();
  });
});

describe("Activity and Usage (docs/wallet-activity.md)", () => {
  it("GET /portal/api/wallet/spend: the period's spend by class, from sinceMs or days", async () => {
    const coord = await fakeCoordinator();
    const app = await portal(coord.url);
    const r = await app.inject({ url: "/portal/api/wallet/spend?sinceMs=1000", headers: { cookie: "session" } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ sinceMs: 1000, totalCSats: 12, requests: 3, categories: [{ key: "gpu", pct: 75 }, { key: "web", pct: 25 }] });
    expect(coord.seen.find((s) => s.path === "/account/usage")?.body).toMatchObject({ sinceMs: 1000 });
    await app.inject({ url: "/portal/api/wallet/spend?days=7", headers: { cookie: "session" } });
    expect(coord.seen.filter((s) => s.path === "/account/usage").at(-1)?.body).toMatchObject({ days: 7 });
    expect((await app.inject({ url: "/portal/api/wallet/spend?days=500", headers: { cookie: "session" } })).statusCode).toBe(400);
    expect((await app.inject({ url: "/portal/api/wallet/spend" })).statusCode).toBe(401);
    await app.close();
    await coord.co.close();
  });

  it("the overview passes the items on (null from older coordinators) and the workspace hour price", () => {
    const items = [{ id: "task:a", kind: "model_call", cSats: 9.42 }];
    expect(walletOverviewView({ fallbackNetwork: "bitcoin", overview: { connected: true, account: { cSats: 1, items } }, rates: null, book: null, payouts: null }).items).toEqual(items);
    expect(walletOverviewView({ fallbackNetwork: "bitcoin", overview: { connected: true, account: { cSats: 1 } }, rates: null, book: null, payouts: null }).items).toBeNull();
    expect(walletOverviewView({ fallbackNetwork: "bitcoin", overview: null, rates: null, book: null, payouts: null, workspaceCSatsPerHour: 48 }).workspaceCSatsPerHour).toBe(48);
  });

  it("the page's row helpers: one short line, net amount, details, groups, plan coverage", async () => {
    const { WALLET_ACTIVITY_LIB } = await import("../../src/portal/pages/wallet-activity-script.js");
    const f = new Function(`const fmtNum = (n, d) => Number(n).toFixed(d === undefined ? 2 : d).replace(/\\.?0+$/, ""); const activityText = (t) => "row:" + t.reason; ${WALLET_ACTIVITY_LIB}; return { itemTitle, itemSecondary, itemAmount, itemDetail, groupItems, groupLine, planCoverage, fmtHours, usagePeriodStart, originTitle, foldRuns, runTitle, runSecondary, runAmount, runDetail };`)();
    const call = { kind: "model_call", type: "spend", cSats: 9.421, setAsideCSats: 36.449, returnedCSats: 27.028, model: "qwen3.5:27b", computeClass: "gpu", origin: { kind: "chat", id: "c-1", title: "BTIG proposal" }, basis: "tokens", promptTokens: 1200, outputTokens: 300, atMs: 5 };
    expect(f.itemTitle(call)).toBe("Model call");
    expect(f.itemSecondary(call)).toBe("BTIG proposal · qwen3.5:27b · GPU");
    expect(f.itemAmount(call)).toBe("−9.421");
    expect(f.itemAmount({ ...call, status: "in_progress" })).toBe("in progress (set aside 36.449)");
    expect(f.itemDetail(call).map((d: string[]) => d[0])).toEqual(["Used by", "Kind", "Model", "Compute", "Tokens", "Priced", "Set aside", "Returned"]);
    // The hardware once ("Cloud (hosted API)", not "Cloud hosted · Cloud (hosted API) (cloud)"); Auto in a few words, the full line behind "Why".
    const cloud = { ...call, computeClass: "cloud", where: { label: "cloud-•••1a", own: false, hardware: "Cloud (hosted API) (cloud)" }, routing: "routed to x on cloud because agentic · … (cloud overflow: …)", routingWhy: "Picked for agent work; no machine free" };
    const cd = Object.fromEntries(f.itemDetail(cloud));
    expect(cd["Compute"]).toBe("Cloud (hosted API)");
    expect(cd["Auto"]).toBe("Picked for agent work; no machine free");
    expect(Object.fromEntries(f.itemDetail({ ...call, where: { label: "lin", own: false, hardware: "Datacenter GPU (gpu.dc40)" } }))["Compute"]).toBe("Datacenter GPU (gpu.dc40)");
    expect(f.originTitle({ kind: "code", title: "Refactor", machine: "Cody's Mac" })).toBe("Refactor");
    // A Bit run's calls fold into one row: title, "12 model calls · model · Bit", sum, time of the first call.
    const bitCall = (i: number) => ({ ...call, id: "b" + i, cSats: 1.5, atMs: 100_000 - i * 5_000, model: "deepseek-v4", origin: { kind: "bit", id: "bit-h", title: "Harry" } });
    const rows = f.foldRuns([bitCall(0), call, bitCall(1), bitCall(2), { ...bitCall(3), atMs: 100_000 - 3 * 5_000 - 200_000 }]);
    expect(rows).toHaveLength(3);
    expect(f.runTitle(rows[0].run)).toBe("Harry");
    expect(f.runSecondary(rows[0].run)).toBe("3 model calls · deepseek-v4 · Bit");
    expect(f.runAmount(rows[0].run)).toBe("−4.5");
    expect(rows[0].atMs).toBe(90_000);
    expect(f.runDetail(rows[0].run).map((d: string[]) => d[0])).toEqual(["Calls", "Tokens", "Set aside", "Returned", "Net"]);
    expect(rows[2].item.id).toBe("b3");
    expect(f.itemSecondary({ ...call, origin: { kind: "chat", encrypted: true } })).toBe("Encrypted chat · qwen3.5:27b · GPU");
    expect(f.originTitle({ kind: "helper", title: "write tests", parentTitle: "BTIG proposal" })).toBe("write tests · Helper of BTIG proposal");
    expect(f.itemTitle({ kind: "entry", reason: "credit_purchase" })).toBe("row:credit_purchase");
    const groups = f.groupItems([call, { ...call, cSats: 1, atMs: 9 }, { kind: "web_search", type: "spend", cSats: 0.5, atMs: 7, reason: "tool:web_search" }]);
    expect(f.groupLine(groups.find((g: { key: string }) => g.key === "chat:c-1"))).toBe("BTIG proposal · 2 items · 10.421 cSats");
    const cover = f.planCoverage(3600, { cpu: { cSatsPerSecondBaseTier: 0.01 }, gpu: { cSatsPerSecondBaseTier: 0.1 } }, 48);
    expect(cover.map((c: { key: string; hours: number }) => [c.key, c.hours])).toEqual([["cpu", 100], ["gpu", 10], ["workspace", 75]]);
    expect(f.planCoverage(0, {}, 48)).toEqual([]);
    const now = new Date(2026, 10, 30, 12).getTime();
    expect(f.usagePeriodStart(null, now)).toEqual({ sinceMs: new Date(2026, 10, 1).getTime(), label: "This month" });
    expect(f.usagePeriodStart({ current: { tier: "pro", termEndMs: new Date(2026, 11, 15).getTime() } }, now)).toEqual({ sinceMs: new Date(2026, 10, 15).getTime(), label: "This plan period" });
  });
});

describe("wallet page: routing-fee earnings", () => {
  it("labels a routing-fee row with its coordinator and notes routing fees in the earnings", async () => {
    const { WALLET_SCRIPT, WALLET_CONTENT } = await import("../../src/portal/pages/wallet.js");
    const start = WALLET_SCRIPT.indexOf("const REASONS = {");
    const end = WALLET_SCRIPT.indexOf("\n", WALLET_SCRIPT.indexOf("function routingNote("));
    expect(start).toBeGreaterThan(0);
    const fns = new Function(`const fmtNum = (n, d) => String(n); ${WALLET_SCRIPT.slice(start, end)}; return { activityText, routingNote };`)();
    expect(fns.activityText({ reason: "routing_fee:t1", coordinator: "coord.example.org" })).toBe("Routing fee (coordinator coord.example.org)");
    expect(fns.activityText({ reason: "routing_fee:t1" })).toBe("Routing fee");
    expect(fns.activityText({ reason: "compute_contribution" })).toBe("Earned running jobs");
    expect(fns.routingNote(2.4)).toBe("incl. 2.4 sats routing fees");
    expect(fns.routingNote(0)).toBe("");
    expect(WALLET_SCRIPT).toContain("escapeHtml(activityText(t))");
    expect(WALLET_CONTENT).toContain('id="balanceEarnedNote"');
    expect(WALLET_CONTENT).toContain('id="payoutEarnedNote"');
  });
});

describe("wallet page: purchase limits", () => {
  it("ships the shared limit and error helpers to the browser, and uses them for presets, the custom range and refusals", async () => {
    const { WALLET_PRICE_LIB, WALLET_SCRIPT, WALLET_CONTENT } = await import("../../src/portal/pages/wallet.js");
    const lib = new Function(`${WALLET_PRICE_LIB}; return { buyLimit, buyRangeLabel, buyLimitText, buyErrorText, buyAmountFits };`)();
    const l = lib.buyLimit({ globalMin: 100, globalMax: 1000000 });
    expect(l.maxSats).toBe(1000000);
    expect(lib.buyRangeLabel(l)).toBe("100 to 1M");
    expect(lib.buyAmountFits(5000000, l)).toBe(false);
    expect(lib.buyLimitText(5000000, l)).toBe("The most you can buy at once is 1,000,000 sats.");
    expect(lib.buyErrorText("payments_disabled")).toBe("Buying cSats is turned off on this coordinator.");
    expect(WALLET_SCRIPT).not.toContain("launch");
    // Presets over the limit are disabled with a tooltip; the custom label and input follow the limit.
    expect(WALLET_SCRIPT).toContain("b.disabled = off");
    expect(WALLET_SCRIPT).toContain('$("customRange").textContent = range');
    expect(WALLET_SCRIPT).toContain("buyErrorText(");
    expect(WALLET_SCRIPT).not.toContain("Could not start the payment (");
    expect(WALLET_CONTENT).toContain('id="overLimit"');
  });
});
