import { test, expect } from "@playwright/test";

const COORDINATOR_URL = process.env.E2E_COORDINATOR_URL ?? "http://localhost:14301";
const MESH_TOKEN = process.env.E2E_MESH_TOKEN ?? "e2e-mesh-token";

test.describe("Agent Registration", () => {
  test("agent registers with the coordinator", async () => {
    // Agents register over HTTP (POST /register, validated with the portal); since the agent
    // threat-model change they no longer join the coordinator mesh as peers. /status counts them.
    let agents = 0;
    const deadline = Date.now() + 60_000;

    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${COORDINATOR_URL}/status`, {
          headers: { "x-mesh-token": MESH_TOKEN },
        });
        if (res.ok) {
          const body = (await res.json()) as { agents?: number };
          agents = body.agents ?? 0;
          if (agents >= 1) break;
        }
      } catch {
        // coordinator not ready
      }
      await new Promise((r) => setTimeout(r, 2_000));
    }

    expect(agents).toBeGreaterThanOrEqual(1);
  });
});
