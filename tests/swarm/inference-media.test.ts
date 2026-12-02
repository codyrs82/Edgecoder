import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPeerKeys, type PeerKeys } from "../../src/mesh/peer.js";
import { hashRequestBody, signRequest } from "../../src/security/request-signing.js";
import { grantCredits } from "../../src/credits/store.js";
import { MEDIA_TOKEN_ESTIMATE } from "../../src/inference-api/media.js";

/*
 * Images on network calls (src/inference-api/media.ts): the coordinator takes them only for a named
 * cloud vision model (served only by cloud hosts), refuses them anywhere else, sizes them at their
 * token estimate (never their base64), and hands them to the cloud host in the subtask's input.
 * The vision model (glm-5.3-flash) is hidden from the model list.
 */

const MESH = "mesh-secret-media";
const REMOTE = "203.0.113.131";
const OWNER = "ops@edgecoder.io";
const TOKENS: Record<string, { ownerEmail: string; hostApproved: boolean }> = {
  "token-host": { ownerEmail: "host@example.com", hostApproved: true },
  "token-cloud": { ownerEmail: OWNER, hostApproved: true },
};
const IMG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(3_000_000, 5)]).toString("base64");
let portal: Server;
let app: any;
let dispatch: any;
let inference: any;
const requester = createPeerKeys("agent-media-requester");
const cloud = createPeerKeys("agent-media-cloud");
const local = createPeerKeys("agent-media-local");

beforeAll(async () => {
  portal = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const t = TOKENS[body.registrationToken as string];
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/internal/nodes/validate" && t) res.end(JSON.stringify({ allowed: true, reason: "ok", node: { nodeId: body.nodeId, ...t } }));
      else res.end(JSON.stringify({ allowed: false, reason: "invalid_token" }));
    });
  });
  await new Promise<void>((resolve) => portal.listen(0, "127.0.0.1", resolve));
  process.env.PORTAL_SERVICE_URL = `http://127.0.0.1:${(portal.address() as AddressInfo).port}`;
  process.env.MESH_AUTH_TOKEN = MESH;
  process.env.CLOUD_HOST_OWNER_EMAILS = OWNER;
  process.env.INFERENCE_COMPLETION_PRIOR_SPEED = "off";
  process.env.COORDINATOR_STARTUP_GRACE_MS = "0";
  delete process.env.COORDINATOR_TRUST_PROXY;
  delete process.env.FLY_APP_NAME;
  delete process.env.MESH_PEER_ALLOWLIST;
  delete process.env.DATABASE_URL;
  ({ coordinatorServer: app } = await import("../../src/swarm/coordinator.js"));
  dispatch = await import("../../src/swarm/coordinator/dispatch.js");
  inference = await import("../../src/swarm/coordinator/routes/inference.js");
  await app.ready();
  dispatch.setNudgeTransport({ connected: () => true, send: () => true });
  await register(requester, "token-host", { installedModels: [] });
  await register(local, "token-host", { installedModels: ["qwen2.5-coder:1.5b"] });
  await register(cloud, "token-cloud", { installedModels: ["glm-5.3-flash", "glm-5.3"], hardwareProfile: { platform: "linux", arch: "x64", cpuCores: 2, ramGb: 2, cloud: { provider: "fireworks" } } });
  await grantCredits(requester.peerId, 1_000_000, "test_funding");
}, 60_000);

afterAll(async () => {
  dispatch?.setNudgeTransport(undefined);
  for (const k of ["COORDINATOR_STARTUP_GRACE_MS", "CLOUD_HOST_OWNER_EMAILS", "INFERENCE_COMPLETION_PRIOR_SPEED"]) delete process.env[k];
  await app?.close();
  await new Promise<void>((resolve) => portal.close(() => resolve()));
});

async function register(keys: PeerKeys, token: string, extra: Record<string, unknown>) {
  const payload = JSON.stringify({ os: "linux", version: "1", mode: "swarm-only", agentId: keys.peerId, registrationToken: token, publicKeyPem: keys.publicKeyPem, sandboxMode: "docker", ...extra });
  const signed = signRequest({ method: "POST", path: "/register", bodyHash: hashRequestBody(payload), privateKeyPem: keys.privateKeyPem, agentId: keys.peerId }) as unknown as Record<string, string>;
  const res = await app.inject({ method: "POST", url: "/register", remoteAddress: REMOTE, headers: { "content-type": "application/json", ...signed }, payload });
  expect(res.statusCode, res.body).toBe(200);
}

function post(url: string, body: unknown, signer: PeerKeys) {
  const payload = JSON.stringify(body);
  const signed = signRequest({ method: "POST", path: url, bodyHash: hashRequestBody(payload), privateKeyPem: signer.privateKeyPem, agentId: signer.peerId }) as unknown as Record<string, string>;
  return app.inject({ method: "POST", url, remoteAddress: REMOTE, headers: { "content-type": "application/json", "x-mesh-token": MESH, ...signed }, payload });
}

const withImage = (extra: Record<string, unknown> = {}) => ({
  taskId: `inf-${randomUUID()}`,
  submitterAccountId: requester.peerId,
  timeoutMs: 120_000,
  maxTokens: 1500,
  messages: [{ role: "system", content: "Describe." }, { role: "user", content: "Describe the attached image.", media: [{ kind: "image", mediaType: "image/png", data: IMG }] }],
  ...extra,
});

describe("images on /inference/submit", () => {
  test("refused for a model that can't see images, for Auto, and on any message but the user's: nothing charged", async () => {
    for (const body of [
      withImage({ model: "glm-5.3" }),
      withImage({ model: "qwen2.5-coder:1.5b" }),
      withImage({ model: "auto" }),
      withImage({ model: "glm-5.3-flash", target: "mine" }),
      { ...withImage({ model: "glm-5.3-flash" }), messages: [{ role: "assistant", content: "x", media: [{ kind: "image", mediaType: "image/png", data: "AAAA" }] }, { role: "user", content: "hi" }] },
    ]) {
      const r = await post("/inference/submit", body, requester);
      expect(r.statusCode, r.body).toBe(400);
      expect(r.json().error).toBe("media_not_supported");
    }
    const svg = await post("/inference/submit", { ...withImage({ model: "glm-5.3-flash" }), messages: [{ role: "user", content: "x", media: [{ kind: "image", mediaType: "image/svg+xml", data: "AAAA" }] }] }, requester);
    expect(svg.statusCode).toBe(400);
  });

  test("taken for the cloud vision model: sized at the token estimate, and the cloud host gets the image", async () => {
    const body = withImage({ model: "glm-5.3-flash", routing: { maxCSats: 10 } });
    const r = await post("/inference/submit", body, requester);
    expect(r.statusCode, r.body).toBe(200);
    const pulled = (await post("/pull", { agentId: cloud.peerId, inferenceSlots: 16, freeInferenceSlots: 16, wake: true }, cloud)).json();
    const st = pulled.subtask ?? null;
    expect(st?.taskId).toBe(body.taskId);
    const input = JSON.parse(st.input);
    expect(input.messages[1].media).toEqual([{ kind: "image", mediaType: "image/png", data: IMG }]);
  });

  test("the vision model isn't in the model list (called by name only)", async () => {
    const r = await app.inject({ method: "GET", url: "/inference/models", remoteAddress: REMOTE, headers: { "x-mesh-token": MESH } });
    const models = (r.json().models as Array<{ model: string }>).map((m) => m.model);
    expect(models).toContain("glm-5.3");
    expect(models).not.toContain("glm-5.3-flash");
  });

  test("sizing: an image is MEDIA_TOKEN_ESTIMATE tokens, never its base64", () => {
    const messages = [{ role: "user", content: "hi", media: [{ kind: "image", mediaType: "image/png", data: IMG }] }];
    const plain = inference.completionWork([{ role: "user", content: "hi" }], undefined, 100).promptTokens;
    expect(inference.completionWork(messages, undefined, 100).promptTokens).toBe(plain + MEDIA_TOKEN_ESTIMATE);
    const sized = inference.sizedInput({ messages, maxTokens: 100 });
    expect(sized.promptTokens).toBeLessThan(MEDIA_TOKEN_ESTIMATE + 100);
    expect(sized.bytes).toBeLessThan(MEDIA_TOKEN_ESTIMATE * 3 + 200);
  });
});
