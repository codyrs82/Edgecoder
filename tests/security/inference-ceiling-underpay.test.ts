import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPeerKeys, type PeerKeys } from "../../src/mesh/peer.js";
import { hashRequestBody, signRequest } from "../../src/security/request-signing.js";
import { creditEngine, grantCredits } from "../../src/credits/store.js";
import { maxTokensOf } from "../../src/swarm/inference-streams.js";
import { cSatsToMsat } from "../../src/economy/job-pricing.js";

/*
 * A named model call's price ceiling (routing.maxCSats; the API's x-edgecoder-max-csats) caps what
 * the buyer sets aside and is charged. It did not cap the work: a call sent with maxCSats 0.001 ran
 * in full on a host that was then paid the ceiling (about nothing), from any funded account. The
 * ceiling now also caps the reply at what it pays for, and a ceiling under the prompt plus a short
 * reply (16 tokens, or maxTokens if fewer) is refused (409 price_ceiling_too_low) before anything is reserved. Real coordinator app, in-memory credit store.
 */

const MESH = "mesh-secret-ceiling-underpay";
const VALID_TOKEN = "valid-registration-token";
const REMOTE = "203.0.113.61";
const BIG = "qwen3-coder:30b";
const ESSAY = "Write a long essay about the sea. ".repeat(40);
let portal: Server;
let app: any;
let ctx: typeof import("../../src/swarm/coordinator/context.js");
const buyer = createPeerKeys("agent-ceiling-buyer");
const worker = createPeerKeys("agent-ceiling-worker");

beforeAll(async () => {
  portal = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const allowed = req.url === "/internal/nodes/validate" && body.registrationToken === VALID_TOKEN;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(allowed ? { allowed: true, reason: "portal_validated", node: {} } : { allowed: false, reason: "invalid_token" }));
    });
  });
  await new Promise<void>((resolve) => portal.listen(0, "127.0.0.1", resolve));
  process.env.PORTAL_SERVICE_URL = `http://127.0.0.1:${(portal.address() as AddressInfo).port}`;
  process.env.MESH_AUTH_TOKEN = MESH;
  process.env.INFERENCE_COMPLETION_PRIOR_SPEED = "off";
  delete process.env.COORDINATOR_TRUST_PROXY;
  delete process.env.FLY_APP_NAME;
  delete process.env.MESH_PEER_ALLOWLIST;
  delete process.env.DATABASE_URL;
  ({ coordinatorServer: app } = await import("../../src/swarm/coordinator.js"));
  ctx = await import("../../src/swarm/coordinator/context.js");
  await app.ready();
  for (const keys of [buyer, worker]) {
    const payload = JSON.stringify({ os: "linux", version: "1", mode: "swarm-only", agentId: keys.peerId, registrationToken: VALID_TOKEN, publicKeyPem: keys.publicKeyPem, sandboxMode: "docker", installedModels: keys === worker ? [BIG] : [] });
    const signed = signRequest({ method: "POST", path: "/register", bodyHash: hashRequestBody(payload), privateKeyPem: keys.privateKeyPem, agentId: keys.peerId }) as unknown as Record<string, string>;
    const res = await app.inject({ method: "POST", url: "/register", remoteAddress: REMOTE, headers: { "content-type": "application/json", ...signed }, payload });
    expect(res.statusCode).toBe(200);
  }
  await grantCredits(buyer.peerId, 100_000, "test_funding");
}, 60_000);

afterAll(async () => {
  await app?.close();
  await new Promise<void>((resolve) => portal.close(() => resolve()));
});

function post(url: string, body: unknown, signer: PeerKeys) {
  const payload = JSON.stringify(body);
  const signed = signRequest({ method: "POST", path: url, bodyHash: hashRequestBody(payload), privateKeyPem: signer.privateKeyPem, agentId: signer.peerId }) as unknown as Record<string, string>;
  return app.inject({ method: "POST", url, remoteAddress: REMOTE, headers: { "content-type": "application/json", ...signed }, payload });
}

const submit = (taskId: string, maxTokens: number | undefined, maxCSats?: number) =>
  post("/inference/submit", { taskId, submitterAccountId: buyer.peerId, model: BIG, computeClass: "cpu", timeoutMs: 60_000, messages: [{ role: "user", content: ESSAY }], ...(maxTokens !== undefined ? { maxTokens } : {}), ...(maxCSats !== undefined ? { routing: { maxCSats } } : {}) }, buyer);

describe("a price ceiling far under a call's cost", () => {
  test("maxCSats 0.001 on a 4,096-token call is refused before anything is reserved", async () => {
    const before = creditEngine.balance(buyer.peerId);
    const taskId = `inf-${randomUUID()}`;
    const res = await submit(taskId, 4096, 0.001);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ error: "price_ceiling_too_low", reason: "price", model: BIG, maxCSats: 0.001 });
    expect(res.json().neededCSats).toBeGreaterThan(0.001);
    expect(creditEngine.balance(buyer.peerId)).toBe(before);
    expect(ctx.taskBilling.has(taskId)).toBe(false);
    expect(ctx.queue.waitingInference(BIG)).toBe(0);
  });

  test("a ceiling that pays for part of the reply caps the reply the host is asked for at that part", async () => {
    // The whole call without a ceiling, to size a ceiling well under it.
    const probe = `inf-${randomUUID()}`;
    const p = await submit(probe, 4096);
    expect(p.statusCode, p.body).toBe(200);
    const hold = p.json().reservedCSats as number;
    const { cancelUnclaimedInference } = await import("../../src/swarm/coordinator/routes/inference.js");
    await cancelUnclaimedInference(probe, p.json().subtaskId);

    const taskId = `inf-${randomUUID()}`;
    const ceiling = Number((hold / 6).toFixed(3));
    const res = await submit(taskId, 4096, ceiling);
    expect(res.statusCode, res.body).toBe(200);
    const cap = maxTokensOf(ctx.queue.getSubtask(res.json().subtaskId)!.input)!;
    // The host is asked for (and billed on at most) what the ceiling pays for, not the 4,096 asked.
    expect(cap).toBeLessThan(4096);
    expect(cap).toBeGreaterThanOrEqual(16);
    // The capped reply's expected cost fits the ceiling; one more token would not.
    const { completionWork } = await import("../../src/swarm/coordinator/routes/inference.js");
    const { inferenceCallExpectedMsat } = await import("../../src/swarm/coordinator/economy.js");
    const { promptTokens } = completionWork([{ role: "user", content: ESSAY }], undefined, 4096);
    const cost = (n: number) => inferenceCallExpectedMsat({ model: BIG, taskClass: "cpu", timeoutMs: 60_000, promptTokens, outputTokens: n });
    expect(cost(cap)).toBeLessThanOrEqual(cSatsToMsat(ceiling));
    expect(cost(cap + 1)).toBeGreaterThan(cSatsToMsat(ceiling));
    expect(res.json().reservedCSats).toBeLessThanOrEqual(ceiling);
    await cancelUnclaimedInference(taskId, res.json().subtaskId);
  });

  test("a ceiling that covers the call leaves it as it was", async () => {
    const taskId = `inf-${randomUUID()}`;
    const res = await submit(taskId, 512, 10_000);
    expect(res.statusCode, res.body).toBe(200);
    expect(maxTokensOf(ctx.queue.getSubtask(res.json().subtaskId)!.input)).toBe(512);
    const { cancelUnclaimedInference } = await import("../../src/swarm/coordinator/routes/inference.js");
    await cancelUnclaimedInference(taskId, res.json().subtaskId);
  });
});
