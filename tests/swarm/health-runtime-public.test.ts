import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { parseSigningKey, publicKeyBase64 } from "../../src/security/portal-action.js";
import { signPortalRequest } from "../../src/security/service-request-signing.js";

/*
 * EC-01 (2026-12-22 audit): GET /health/runtime stays 200 for anyone (Fly's health check, the deploy
 * smoke, the portal's reachability pickers), but an anonymous caller learns only that the
 * coordinator is up. Queue and agent counts and the model server's state go to this machine
 * (loopback), a peer (mesh token) or the portal (its signature, or its token while accepted).
 */

const PORTAL = "portal-service-secret-health";
const MESH = "mesh-secret-health";
const REMOTE = "203.0.113.41";
const ORIGIN = "http://coordinator.test";
const key = parseSigningKey(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
const other = parseSigningKey(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
let app: any;

beforeAll(async () => {
  Object.assign(process.env, {
    PORTAL_SERVICE_TOKEN: PORTAL,
    MESH_AUTH_TOKEN: MESH,
    ADMIN_API_TOKEN: "admin-secret-health",
    PORTAL_ACTION_VERIFY_KEYS: publicKeyBase64(key),
    COORDINATOR_PUBLIC_URL: ORIGIN,
    // Nothing listens here: the model-server probe fails fast instead of reaching a real Ollama.
    OLLAMA_HOST: "http://127.0.0.1:9"
  });
  delete process.env.DATABASE_URL;
  delete process.env.COORDINATOR_TRUST_PROXY;
  delete process.env.FLY_APP_NAME;
  app = (await import("../../src/swarm/coordinator.js")).coordinatorServer;
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app?.close();
  for (const k of ["PORTAL_ACTION_VERIFY_KEYS", "PORTAL_SERVICE_TOKEN", "COORDINATOR_PUBLIC_URL", "OLLAMA_HOST"]) delete process.env[k];
});

/** remoteAddress null: light-my-request's default socket address, 127.0.0.1 (loopback). */
const get = (headers: Record<string, string> = {}, remoteAddress: string | null = REMOTE) =>
  app.inject({ method: "GET", url: "/health/runtime", headers, ...(remoteAddress ? { remoteAddress } : {}) });

const signedBy = (k: typeof key) => signPortalRequest({ key: k, url: `${ORIGIN}/health/runtime`, method: "GET" });

function expectDetail(res: any): void {
  expect(res.statusCode).toBe(200);
  const body = res.json();
  expect(body).toMatchObject({
    ok: true,
    coordinator: { queued: expect.any(Number), agents: expect.any(Number), results: expect.any(Number) },
    ollama: { reachable: expect.any(Boolean), modelCount: expect.any(Number), host: "http://127.0.0.1:9" }
  });
}

describe("GET /health/runtime: public minimal, detail for loopback, peers and the portal", () => {
  test("an anonymous remote caller gets 200 and only { ok: true }", async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    for (const leaked of ["queued", "agents", "ollama", "modelCount", "provider", "127.0.0.1:9"]) expect(res.body).not.toContain(leaked);
  });

  test("a wrong mesh token, a wrong portal token or another key's signature gets no detail", async () => {
    for (const headers of [{ "x-mesh-token": "nope" }, { "x-portal-service-token": "nope" }]) {
      const res = await get(headers);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
    }
    const forged = await get(signedBy(other));
    expect(forged.body).not.toContain("queued");
    expect(forged.body).not.toContain("ollama");
  });

  test("a peer coordinator (mesh token) gets the counts and the model server's state", async () => {
    expectDetail(await get({ "x-mesh-token": MESH }));
  });

  test("the portal gets the detail with its signature alone (no token)", async () => {
    expectDetail(await get(signedBy(key)));
  });

  test("the portal's service token still works while PORTAL_SERVICE_TOKEN_INBOUND accepts it", async () => {
    expectDetail(await get({ "x-portal-service-token": PORTAL }));
  });

  test("this machine (loopback, e.g. the desktop app on :4301) gets the detail with no credential", async () => {
    expectDetail(await get({}, null));
  });

  test("a forwarded loopback address from a remote socket is not loopback", async () => {
    const res = await get({ "x-forwarded-for": "127.0.0.1", "fly-client-ip": "127.0.0.1" });
    expect(res.json()).toEqual({ ok: true });
  });
});
