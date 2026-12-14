import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerReviewRoutes } from "../../src/portal/routes/reviews.js";

/** /portal/api/reviews proxies every task's escalation with the service token: operators only, no upstream text to clients. */
describe("portal review routes", () => {
  const coordinator = Fastify();
  let portal: FastifyInstance;
  const decisions: unknown[] = [];
  const users: Record<string, { userId: string; email: string; admin: boolean }> = {
    "Bearer user": { userId: "u1", email: "u@x.io", admin: false },
    "Bearer admin": { userId: "a1", email: "a@x.io", admin: true }
  };

  beforeAll(async () => {
    coordinator.get("/escalate", async () => ({ escalations: [{ taskId: "t1", status: "pending", request: { task: "fix it", language: "python" } }] }));
    coordinator.get("/escalate/:taskId", async (req, reply) => {
      const { taskId } = req.params as { taskId: string };
      if (taskId === "boom") return reply.code(500).send("internal stack trace at /srv/coordinator.ts:123");
      return { taskId, status: "pending", request: { task: "fix it", failedCode: "print(1" } };
    });
    coordinator.post("/escalate/:taskId/result", async (req) => {
      decisions.push(req.body);
      return { ok: true, internal: "coordinator-internal-detail" };
    });
    await coordinator.listen({ port: 0, host: "127.0.0.1" });
    const addr = coordinator.server.address() as { port: number };
    portal = Fastify();
    registerReviewRoutes(portal, {
      EXTERNAL_HTTP_TIMEOUT_MS: 5_000,
      PORTAL_SERVICE_TOKEN: "svc",
      buildAccessContext: async (u: { userId: string }) => ({ isSystemAdmin: u.userId === "a1", isCoordinatorAdmin: false }),
      discoverCoordinatorUrlsForPortal: async () => [`http://127.0.0.1:${addr.port}`],
      getCurrentUser: async (req: any) => users[String(req.headers.authorization)] ?? null,
      store: {}
    } as never);
  });
  afterAll(async () => {
    await portal.close();
    await coordinator.close();
  });

  it("requires a session, then an operator, on every route", async () => {
    for (const [method, url] of [["GET", "/portal/api/reviews"], ["GET", "/portal/api/reviews/t1"], ["POST", "/portal/api/reviews/t1/decision"]] as const) {
      const payload = method === "POST" ? { decision: "accept" } : undefined;
      expect((await portal.inject({ method, url, payload })).statusCode).toBe(401);
      const res = await portal.inject({ method, url, payload, headers: { authorization: "Bearer user" } });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "operator_only" });
    }
    expect(decisions).toHaveLength(0);
  });

  it("lets an operator list, read and decide", async () => {
    const auth = { authorization: "Bearer admin" };
    const list = await portal.inject({ url: "/portal/api/reviews", headers: auth });
    expect(list.json().reviews[0]).toMatchObject({ taskId: "t1", task: "fix it" });
    const one = await portal.inject({ url: "/portal/api/reviews/t1", headers: auth });
    expect(one.json()).toMatchObject({ taskId: "t1", failedCode: "print(1" });
    const dec = await portal.inject({ method: "POST", url: "/portal/api/reviews/t1/decision", headers: auth, payload: { decision: "reject" } });
    expect(dec.statusCode).toBe(200);
    expect(dec.json()).toEqual({ ok: true });
    expect(decisions).toHaveLength(1);
  });

  it("returns a fixed error instead of the coordinator's response text", async () => {
    const res = await portal.inject({ url: "/portal/api/reviews/boom", headers: { authorization: "Bearer admin" } });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "coordinator_error" });
    expect(res.body).not.toContain("stack trace");
  });
});

/**
 * A denied request is answered once. With an async onSend hook (the portal has several) the guard's
 * 401/403 is still in flight when the handler returns, so a bare `return` made Fastify send again:
 * ERR_HTTP_HEADERS_SENT / FST_ERR_REP_ALREADY_SENT in the log on every page load by a non-operator.
 */
describe("portal review routes answer a denied request once", () => {
  it("logs no second reply for 401 or 403", async () => {
    const lines: string[] = [];
    const portal = Fastify({ logger: { level: "warn", stream: { write: (l: string) => void lines.push(l) } } });
    portal.addHook("onSend", async (_req, _reply, payload) => {
      await new Promise((r) => setTimeout(r, 5));
      return payload;
    });
    const upstreamCalls: string[] = [];
    registerReviewRoutes(portal, {
      EXTERNAL_HTTP_TIMEOUT_MS: 1_000,
      PORTAL_SERVICE_TOKEN: "svc",
      buildAccessContext: async () => ({ isSystemAdmin: false, isCoordinatorAdmin: false }),
      discoverCoordinatorUrlsForPortal: async () => {
        upstreamCalls.push("discover");
        return [];
      },
      getCurrentUser: async (req: any) => (req.headers.authorization ? { userId: "u1", email: "u@x.io" } : null),
      store: {}
    } as never);
    try {
      for (const [method, url] of [["GET", "/portal/api/reviews"], ["GET", "/portal/api/reviews/t1"], ["POST", "/portal/api/reviews/t1/decision"]] as const) {
        const payload = method === "POST" ? { decision: "accept" } : undefined;
        const anon = await portal.inject({ method, url, payload });
        expect(anon.statusCode).toBe(401);
        expect(anon.json()).toEqual({ error: "not_authenticated" });
        const user = await portal.inject({ method, url, payload, headers: { authorization: "Bearer user" } });
        expect(user.statusCode).toBe(403);
        expect(user.json()).toEqual({ error: "operator_only" });
      }
      await new Promise((r) => setTimeout(r, 30));
      expect(lines.join("\n")).not.toMatch(/ALREADY_SENT|HEADERS_SENT|already sent/i);
      expect(upstreamCalls).toEqual([]);
    } finally {
      await portal.close();
    }
  });
});
