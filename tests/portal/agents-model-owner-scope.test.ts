import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Owners may switch the model only on their own agents; the check is one owner query.
const calls: Array<{ url: string; body: any }> = [];
vi.mock("undici", () => ({
  request: vi.fn(async (url: string, opts: { body?: string }) => {
    calls.push({ url, body: opts.body ? JSON.parse(opts.body) : undefined });
    return { statusCode: 200, body: { dump: async () => {}, json: async () => ({ rolloutId: "r1" }), text: async () => "" } };
  })
}));
const { registerCoordinatorOpsRoutes } = await import("../../src/portal/routes/coordinator-ops.js");

function build() {
  const ownerQueries: string[] = [];
  const app = Fastify();
  registerCoordinatorOpsRoutes(app, {
    COORDINATOR_ADMIN_TOKEN: "",
    autoRequestHost: async () => {},
    CONTROL_PLANE_URL: "https://cp.test",
    CONTROL_PLANE_ADMIN_TOKEN: "cp-admin",
    EXTERNAL_HTTP_TIMEOUT_MS: 1000,
    controlPlaneHeaders: () => ({}),
    discoverCoordinatorUrlsForPortal: async () => [],
    requireCoordinatorOperationsUser: async () => ({
      user: { userId: "u1", email: "u1@x.io" },
      access: { isSystemAdmin: false, canManageCoordinatorOps: true }
    }),
    store: {
      getNodeEnrollment: async () => { throw new Error("one owner query, not one per agent"); },
      listNodesByOwner: async (userId: string) => {
        ownerQueries.push(userId);
        return [
          { nodeId: "agent-a", nodeKind: "agent", ownerUserId: userId },
          { nodeId: "agent-b", nodeKind: "agent", ownerUserId: userId },
          { nodeId: "coord-c", nodeKind: "coordinator", ownerUserId: userId }
        ];
      }
    }
  } as never);
  return { app, ownerQueries };
}

describe("POST /coordinator/ops/agents-model for an owner", () => {
  beforeEach(() => { calls.length = 0; });

  it("switches the owner's own agents", async () => {
    const { app, ownerQueries } = build();
    const res = await app.inject({ method: "POST", url: "/coordinator/ops/agents-model", payload: { agentIds: ["agent-a", "agent-b", "agent-a"] } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ ok: true });
    expect(ownerQueries).toEqual(["u1"]);
    expect(calls.map((c) => c.body.agentId)).toEqual(["agent-a", "agent-b"]);
    await app.close();
  });

  it("refuses when any ID is not one of the owner's agents", async () => {
    const { app } = build();
    for (const ids of [["agent-a", "someone-elses"], ["coord-c"]]) {
      const res = await app.inject({ method: "POST", url: "/coordinator/ops/agents-model", payload: { agentIds: ids } });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe("agent_model_switch_forbidden_for_owner_scope");
    }
    expect(calls).toEqual([]);
    await app.close();
  });
});
