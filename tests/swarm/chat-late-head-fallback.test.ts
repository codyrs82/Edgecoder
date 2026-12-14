import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

/*
 * /portal/chat when the late keepalive has already sent the 200 head and both local Ollama and the
 * mesh fail: the empty stream ends once (the portal reads that as "try another coordinator") and
 * Fastify never tries to send a second answer. The keepalive fires after 20 s in production; here
 * it is shortened so the head goes out before the slow Ollama failure comes back. The coordinator
 * listens on a real socket: under inject, raw.end() returns undefined, which hides the bug.
 */

vi.mock("../../src/common/sse.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../src/common/sse.js")>();
  return {
    ...mod,
    startLateSseKeepalive: (raw: Parameters<typeof mod.startLateSseKeepalive>[0]) =>
      mod.startLateSseKeepalive(raw, { afterMs: 10, everyMs: 10_000 })
  };
});

const PORTAL = "portal-secret-late-head";
let slowOllama: Server;
let app: any;
const warnings: string[] = [];

beforeAll(async () => {
  // Healthy for /api/tags, then /api/chat fails only after the keepalive head has gone out.
  slowOllama = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [] }));
        return;
      }
      setTimeout(() => {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("model load failed");
      }, 150);
    });
  });
  await new Promise<void>((resolve) => slowOllama.listen(0, "127.0.0.1", resolve));
  process.env.PORTAL_SERVICE_TOKEN = PORTAL;
  process.env.MESH_AUTH_TOKEN = "mesh-secret-late-head";
  process.env.OLLAMA_HOST = `http://127.0.0.1:${(slowOllama.address() as AddressInfo).port}`;
  delete process.env.COORDINATOR_BOOTSTRAP_URLS;
  delete process.env.MESH_PEER_ALLOWLIST;
  ({ coordinatorServer: app } = await import("../../src/swarm/coordinator.js"));
  await app.listen({ port: 0, host: "127.0.0.1" });
  // Every request logger is a child of the root logger: record what each one warns or errors.
  const rootChild = app.log.child.bind(app.log);
  app.log.child = (bindings: object, opts?: object) => {
    const child = rootChild(bindings, opts);
    for (const level of ["warn", "error"] as const) {
      const orig = child[level].bind(child);
      child[level] = (...args: unknown[]) => {
        warnings.push(JSON.stringify(args, (_k, v) => (v instanceof Error ? { code: (v as any).code, message: v.message } : v)));
        return orig(...args);
      };
    }
    return child;
  };
}, 60_000);

afterAll(async () => {
  await app?.close();
  await new Promise<void>((resolve) => slowOllama.close(() => resolve()));
  delete process.env.OLLAMA_HOST;
});

describe("/portal/chat after the late keepalive head", () => {
  test("ends the empty stream once when Ollama and the mesh both fail", async () => {
    const port = (app.server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/portal/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-portal-service-token": PORTAL },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const body = await res.text();
    // Only keepalive comments: no events, no JSON error body appended to the stream.
    expect(body.replace(/: keepalive\n\n/g, "")).toBe("");
    // Fastify handles the return value in a microtask right after raw.end(), before the client sees EOF.
    await new Promise((r) => setImmediate(r));
    expect(warnings.join("\n")).not.toMatch(/ALREADY_SENT|HEADERS_SENT|already sent/i);
  });
});
