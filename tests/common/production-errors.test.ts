import { Writable } from "node:stream";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { API_SECURITY_HEADERS, sendSafeError } from "../../src/common/production-errors.js";

function build(production: boolean) {
  const app = Fastify();
  app.setErrorHandler((error, req, reply) => {
    if (!(error instanceof Error)) throw error;
    return sendSafeError(error, req, reply, { production });
  });
  app.addHook("onSend", async (_req, reply, payload) => { reply.headers(API_SECURITY_HEADERS); return payload; });
  app.post("/zod", async (req) => z.object({ n: z.number() }).parse(req.body));
  app.get("/boom", async () => { throw new Error("db password=hunter2 at 10.0.0.5"); });
  app.get("/teapot", async () => { const e = new Error("short and stout") as Error & { statusCode: number }; e.statusCode = 418; throw e; });
  return app;
}

describe("shared production error answer (Low hardening)", () => {
  it("a ZodError is a 400 with field paths, never the submitted value", async () => {
    const res = await build(true).inject({ method: "POST", url: "/zod", payload: { n: "secret-value" } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "invalid_request", issues: [{ path: "n", code: "invalid_type" }] });
    expect(res.body).not.toContain("secret-value");
  });

  it("a 5xx in production is masked with a request id; outside production the message stays", async () => {
    const prod = await build(true).inject({ url: "/boom" });
    expect(prod.statusCode).toBe(500);
    expect(prod.json()).toEqual({ error: "internal_error", requestId: expect.any(String) });
    expect(prod.body).not.toContain("hunter2");
    const dev = await build(false).inject({ url: "/boom" });
    expect(dev.statusCode).toBe(500);
    expect(dev.body).toContain("hunter2");
  });

  it("4xx keep Fastify's answer; every answer carries HSTS and nosniff", async () => {
    const res = await build(true).inject({ url: "/teapot" });
    expect(res.statusCode).toBe(418);
    expect(res.json().message).toBe("short and stout");
    expect(res.headers["strict-transport-security"]).toContain("max-age=");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  // A guard that sends inside an async handler and then returns nothing lets Fastify send a second
  // time once the async onSend hook resolves; the second write failed, reached the error handler and
  // was logged as a 500 request_failed plus FST_ERR_REP_ALREADY_SENT (control-plane 401s in CI).
  let onSendCalls = 0;
  function buildWithLogs(): { app: ReturnType<typeof Fastify>; lines: Array<Record<string, unknown>> } {
    onSendCalls = 0;
    const lines: Array<Record<string, unknown>> = [];
    const stream = new Writable({ write(chunk, _enc, cb) { lines.push(JSON.parse(String(chunk))); cb(); } });
    const app = Fastify({ logger: { level: "warn", stream } });
    app.setErrorHandler((error, req, reply) => {
      if (!(error instanceof Error)) throw error;
      return sendSafeError(error, req, reply, { production: true });
    });
    // Two async onSend hooks, as the services have (request id + security headers): the first
    // answer is still in flight when the handler's promise resolves.
    app.addHook("onSend", async (req, reply) => { reply.header("x-request-id", req.id); });
    app.addHook("onSend", async (_req, reply, payload) => { onSendCalls++; reply.headers(API_SECURITY_HEADERS); return payload; });
    const deny = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => { reply.code(401).send({ error: "denied" }); return false; };
    app.get("/bare-return", async (_req, reply) => { if (!deny(reply)) return; return { ok: true }; });
    app.get("/return-reply", async (_req, reply) => { if (!deny(reply)) return reply; return { ok: true }; });
    return { app, lines };
  }

  it("a guard that returns reply answers once: no second send, nothing logged", async () => {
    const { app, lines } = buildWithLogs();
    const res = await app.inject({ url: "/return-reply" });
    await new Promise((r) => setImmediate(r));
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "denied" });
    expect(onSendCalls).toBe(1);
    expect(lines).toEqual([]);
  });

  it("an error after the answer went out is a warning, never a 500 request_failed or a second send", async () => {
    const { app, lines } = buildWithLogs();
    const res = await app.inject({ url: "/bare-return" });
    await new Promise((r) => setImmediate(r));
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "denied" });
    expect(lines.some((l) => l.msg === "request_failed")).toBe(false);
    expect(lines.some((l) => l.msg === "error_after_reply_sent")).toBe(true);
    expect(lines.some((l) => (l.err as { code?: string } | undefined)?.code === "FST_ERR_REP_ALREADY_SENT")).toBe(false);
  });
});
