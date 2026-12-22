import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { createHealthDetailWarner, HEALTH_DETAIL_WARN_INTERVAL_MS, networkStatusFromHealth } from "../../src/portal/health-detail-warning.js";
import { httpCapacityProbe } from "../../src/portal/chat-capacity.js";

// EC-01 review: a coordinator that does not take the portal's signed call answers /health/runtime
// with { ok } only. Chat routing and the dashboard's network status keep working, so the log line
// is the only sign of it.
describe("health_runtime_detail_missing warning", () => {
  it("logs once per coordinator and caller per interval, with no body or headers", () => {
    let t = 1_000;
    const warn = vi.fn();
    const w = createHealthDetailWarner({ log: { warn } as any, now: () => t });
    expect(w("https://us.example/", "chat_capacity", "ollama")).toBe(true);
    expect(w("https://us.example", "chat_capacity", "ollama")).toBe(false);
    expect(w("https://us.example", "network_status", "coordinator")).toBe(true);
    expect(w("https://eu.example", "chat_capacity", "ollama")).toBe(true);
    t += HEALTH_DETAIL_WARN_INTERVAL_MS - 1;
    expect(w("https://us.example", "chat_capacity", "ollama")).toBe(false);
    t += 1;
    expect(w("https://us.example", "chat_capacity", "ollama")).toBe(true);
    expect(warn).toHaveBeenCalledTimes(4);
    expect(warn.mock.calls[0][0]).toEqual({ event: "health_runtime_detail_missing", coordinator: "us.example", caller: "chat_capacity", missing: "ollama" });
    expect(warn.mock.calls[0][1]).toMatch(/^health_runtime_detail_missing/);
  });
});

describe("networkStatusFromHealth", () => {
  it("adds the counts, and warns for a coordinator that answered without them", () => {
    const warn = vi.fn();
    const out = networkStatusFromHealth(
      [
        { url: "https://us.example", ok: true, value: { ok: true } },
        { url: "https://eu.example", ok: true, value: { ok: true, coordinator: { agents: 3, queued: 2 } } },
        { url: "https://down.example", ok: false, error: "HTTP 503" },
      ],
      warn
    );
    expect(out).toEqual({ coordinatorOnline: true, agents: 3, queued: 2 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("https://us.example", "network_status", "coordinator");
  });

  it("stays quiet when every answer carries the counts, and is offline when none answered", () => {
    const warn = vi.fn();
    expect(networkStatusFromHealth([{ url: "https://eu.example", ok: true, value: { ok: true, coordinator: { agents: 1, queued: 0 } } }], warn)).toEqual({ coordinatorOnline: true, agents: 1, queued: 0 });
    expect(networkStatusFromHealth([{ url: "https://eu.example", ok: false, error: "timeout" }], warn)).toEqual({ coordinatorOnline: false, agents: 0, queued: 0 });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("httpCapacityProbe warns on a bare { ok } from /health/runtime", () => {
  const servers: Array<{ close: () => Promise<unknown> }> = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close()));
  });
  async function coordinator(health: unknown) {
    const co = Fastify({ forceCloseConnections: true });
    co.get("/health/runtime", async () => health);
    await co.listen({ port: 0, host: "127.0.0.1" });
    servers.push(co);
    return `http://127.0.0.1:${(co.server.address() as { port: number }).port}`;
  }

  it("warns when the model server's state is missing, not when it is there", async () => {
    const warn = vi.fn();
    const probe = httpCapacityProbe({ timeoutMs: 500, warnDetailMissing: warn });
    const bare = await coordinator({ ok: true });
    const full = await coordinator({ ok: true, ollama: { reachable: true, modelCount: 1 } });
    expect(await probe(`${bare}/`, "chat")).toEqual({ reachable: true });
    expect(await probe(full, "chat")).toEqual({ reachable: true, ownModelCount: 1 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(bare, "chat_capacity", "ollama");
  });
});
