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
});
