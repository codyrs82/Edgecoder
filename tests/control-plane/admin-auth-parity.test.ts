import { describe, expect, test, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";

/*
 * The control plane's authorizeAdmin follows the coordinator's (src/swarm/coordinator/auth.ts):
 * the previous admin token is accepted during a rotation window, and on Fly only loopback and the
 * private network (6PN) may use admin routes.
 */

vi.mock("undici", () => ({ request: vi.fn() }));
vi.mock("../../src/db/store.js", () => ({ pgStore: null }));
vi.mock("../../src/credits/store.js", () => ({
  creditEngine: { balance: () => 0, history: () => [] },
  adjustCredits: vi.fn(async () => ({}))
}));
vi.mock("../../src/model/ollama-installer.js", () => ({ ensureOllamaModelInstalled: vi.fn(async () => {}) }));

const ADMIN_TOKEN = "parity-admin-token-current";
const PREVIOUS_TOKEN = "parity-admin-token-previous";
const EXPIRED_UNTIL = String(Date.now() - 60_000);

const saved: Record<string, string | undefined> = {};
const ENV: Record<string, string | undefined> = {
  ADMIN_API_TOKEN: ADMIN_TOKEN,
  ADMIN_API_TOKEN_PREVIOUS: PREVIOUS_TOKEN,
  TOKEN_PREVIOUS_UNTIL: new Date(Date.now() + 60 * 60_000).toISOString(),
  FLY_APP_NAME: "edgecoder-test",
  COORDINATOR_URL: "http://127.0.0.1:4301",
  PORTAL_SERVICE_TOKEN: "parity-portal-token",
  ALLOWED_ADMIN_IPS: undefined,
  ALLOWED_UI_IPS: undefined,
  PORTAL_SERVICE_URL: undefined,
  ADMIN_ALLOWED_CIDRS: undefined
};
for (const [k, v] of Object.entries(ENV)) {
  saved[k] = process.env[k];
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

let app: FastifyInstance;

beforeAll(async () => {
  const mod = await import("../../src/control-plane/server.js");
  app = mod.controlPlaneServer;
  await app.ready();
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const get = (token: string | undefined, remoteAddress = "127.0.0.1") =>
  app.inject({ method: "GET", url: "/agents", remoteAddress, headers: token === undefined ? {} : { "x-admin-token": token } });

describe("control-plane authorizeAdmin: token rotation", () => {
  test("the current and the previous admin token are both accepted inside the window", async () => {
    expect((await get(ADMIN_TOKEN)).statusCode).toBe(200);
    expect((await get(PREVIOUS_TOKEN)).statusCode).toBe(200);
  });

  test("a wrong, empty or missing token is refused", async () => {
    for (const t of ["nope", "", undefined]) {
      const res = await get(t);
      expect(res.statusCode).toBe(401);
    }
  });

  test("a token that only shares a prefix with the admin token is refused", async () => {
    expect((await get(ADMIN_TOKEN.slice(0, -1))).statusCode).toBe(401);
    expect((await get(`${ADMIN_TOKEN}x`)).statusCode).toBe(401);
  });

  test("the previous token stops working once its window has passed (tokenSet)", async () => {
    const { tokenSet, matchesTokenSet } = await import("../../src/common/token-rotation.js");
    const set = tokenSet(ADMIN_TOKEN, PREVIOUS_TOKEN, EXPIRED_UNTIL);
    expect(matchesTokenSet(PREVIOUS_TOKEN, set)).toBe(false);
    expect(matchesTokenSet(ADMIN_TOKEN, set)).toBe(true);
  });
});

describe("control-plane authorizeAdmin: origin on Fly", () => {
  test("loopback and Fly's private network (6PN) are internal", async () => {
    expect((await get(ADMIN_TOKEN, "127.0.0.1")).statusCode).toBe(200);
    expect((await get(ADMIN_TOKEN, "fdaa:0:1:a7b:1::2")).statusCode).toBe(200);
  });

  test("LAN ranges are not internal on Fly, and public addresses never are", async () => {
    for (const ip of ["10.0.0.5", "203.0.113.7"]) {
      const res = await get(ADMIN_TOKEN, ip);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: "admin_internal_only", reason: "not_internal" });
    }
  });
});
