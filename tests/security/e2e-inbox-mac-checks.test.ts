import { createServer, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerCodeRemoteRoutes, setCodeRemoteElevation } from "../../src/apps/ide/code-remote.js";
import { projectIdOf, setProjectTrusted } from "../../src/apps/ide/workspace-trust.js";
import { NonceOnce, codeStepUpDigest, sealedMessageHash, signCodeStepUp, verifyCodeStepUp } from "../../src/common/code-step-up-assertion.js";
import { registerCodeRoutes } from "../../src/portal/routes/code.js";
import { makeHub } from "../helpers/sessions.js";

void createServer;

/*
 * #818 E2E inbox (security integration 2026-12): sealed messages the desktop app applies from
 * GET /portal/api/code/e2e-inbox go through the same checks on the Mac as every other remote
 * message: "Code from your phone" (off: nothing runs; View only: nothing runs), the on-Mac switch
 * "Auto and Full access from the web and iPhone", and, for a session in Full access, the portal's
 * signed step-up assertion. The portal never sees the plaintext, so that assertion is bound to the
 * sealed message (its id and a hash of its envelope) instead of the text.
 */
const ACCOUNT = "acct-u1";
const SALT = "salt";
const PORTAL = generateKeyPairSync("ed25519");
const OTHER = generateKeyPairSync("ed25519");
const ENVELOPE = { v: 1, kid: "k_abcdefghijkl", t: 1_000, n: "A".repeat(16), c: "Q".repeat(40) };
const ENVELOPE_2 = { ...ENVELOPE, c: "R".repeat(40) };

describe("an assertion bound to a sealed message", () => {
  it("has its own digest: one signed for a text never passes for a sealed message, nor the other way round", () => {
    const sealed = { e2e: { messageId: "cq-abcdefgh", cipherHash: sealedMessageHash(ENVELOPE) } };
    expect(codeStepUpDigest("message", sealed)).not.toBe(codeStepUpDigest("message", { text: "hi" }));
    expect(codeStepUpDigest("message", sealed)).not.toBe(codeStepUpDigest("message", { e2e: { messageId: "cq-abcdefgh", cipherHash: sealedMessageHash(ENVELOPE_2) } }));
    const forText = signCodeStepUp(PORTAL.privateKey, { accountId: ACCOUNT, sessionId: "s", action: "message", args: { text: "hi" } });
    expect(verifyCodeStepUp(forText, { accountId: ACCOUNT, sessionId: "s", action: "message", args: sealed }, { keys: [PORTAL.publicKey], nonces: new NonceOnce() })).toMatchObject({ ok: false, reason: "wrong_parameters" });
    const forSealed = signCodeStepUp(PORTAL.privateKey, { accountId: ACCOUNT, sessionId: "s", action: "message", args: sealed });
    expect(verifyCodeStepUp(forSealed, { accountId: ACCOUNT, sessionId: "s", action: "message", args: { text: "hi" } }, { keys: [PORTAL.publicKey], nonces: new NonceOnce() })).toMatchObject({ ok: false, reason: "wrong_parameters" });
  });

  it("hashes the envelope's content, not its key order", () => {
    const reordered = { c: ENVELOPE.c, n: ENVELOPE.n, t: ENVELOPE.t, kid: ENVELOPE.kid, v: ENVELOPE.v };
    expect(sealedMessageHash(reordered)).toBe(sealedMessageHash(ENVELOPE));
    expect(sealedMessageHash(ENVELOPE)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("the Mac applies a sealed inbox message only past its own checks", () => {
  let tmp: string;
  let root: string;
  let elevationOn = false;
  let controls: "off" | "view" | "on" = "on";
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "e2e-inbox-"));
    process.env.EDGECODER_TRUST_FILE = join(tmp, "trusted.json");
    root = join(tmp, "work", "app");
    mkdirSync(root, { recursive: true });
    setProjectTrusted(root, true);
    elevationOn = false;
    controls = "on";
    setCodeRemoteElevation({ remoteElevation: () => elevationOn, keys: () => [PORTAL.publicKey], codeControls: () => controls });
  });
  afterEach(() => {
    delete process.env.EDGECODER_TRUST_FILE;
    rmSync(tmp, { recursive: true, force: true });
  });

  async function server() {
    const { hub, checkpoints } = makeHub([{ content: "ok", toolCalls: [] }, { content: "ok", toolCalls: [] }]);
    const app = Fastify();
    registerCodeRemoteRoutes(app, hub, { account: async () => ACCOUNT, checkpoints, machineSalt: () => SALT, branch: () => "main" });
    await app.ready();
    const command = async (body: Record<string, unknown>) => (await app.inject({ method: "POST", url: "/v1/ide/code/remote/command", payload: { requestedBy: ACCOUNT, ...body } })).json() as { status: string; error?: string; data?: any };
    const inbox = async (body: Record<string, unknown>) => (await app.inject({ method: "POST", url: "/v1/ide/code/remote/e2e-inbox", payload: { requestedBy: ACCOUNT, ...body } })).json() as { status: string; error?: string; dropped?: boolean };
    const id = (await command({ action: "create", projectId: projectIdOf(root, SALT) })).data.sessionId as string;
    const sentTexts = () => hub.peek(id)!.transcript.filter((e) => e.role === "user").map((e) => e.content);
    const notes = () => hub.peek(id)!.transcript.filter((e) => e.role === "note").map((e) => e.content);
    return { hub, inbox, id, sentTexts, notes };
  }
  const full = (hub: Awaited<ReturnType<typeof server>>["hub"], id: string) => hub.update(id, { mode: "full" }, { clientId: "d", kind: "desktop" }, { confirmFull: true });
  const sealedFor = (id: string, messageId: string, envelope: Record<string, unknown>, key: KeyObject = PORTAL.privateKey) =>
    signCodeStepUp(key, { accountId: ACCOUNT, sessionId: id, action: "message", args: { e2e: { messageId, cipherHash: sealedMessageHash(envelope) } } });

  it("\"Code from your phone\" off or View only: nothing runs, the title stays; the session says why (and it's dropped)", async () => {
    const { inbox, id, sentTexts, notes, hub } = await server();
    for (const c of ["off", "view"] as const) {
      controls = c;
      expect(await inbox({ sessionId: id, text: "deploy it", sealed: [{ messageId: "cq-abcdefgh", envelope: ENVELOPE }] })).toMatchObject({ status: "refused", error: c === "off" ? "relay_off" : "view_only", dropped: true });
      expect(await inbox({ sessionId: id, title: "Renamed" })).toMatchObject({ status: "refused", dropped: true });
    }
    expect(sentTexts()).toEqual([]);
    expect(hub.peek(id)!.title).not.toBe("Renamed");
    expect(notes().some((n) => /weren't run|wasn't run/.test(n))).toBe(true);
  });

  it("a limited-mode session runs the waiting messages as one turn, no assertion needed; a title is applied", async () => {
    const { inbox, id, sentTexts, hub } = await server();
    expect(await inbox({ sessionId: id, text: "deploy it\n\nand tag it", sealed: [{ messageId: "cq-abcdefgh", envelope: ENVELOPE }, { messageId: "cq-abcdefgi", envelope: ENVELOPE_2 }] })).toMatchObject({ status: "done" });
    expect(sentTexts()).toEqual(["deploy it\n\nand tag it"]);
    expect(await inbox({ sessionId: id, title: "Renamed" })).toMatchObject({ status: "done" });
    expect(hub.peek(id)!.title).toBe("Renamed");
  });

  it("Full access: the on-Mac switch first, then a valid assertion for every sealed message", async () => {
    const { inbox, id, sentTexts, hub } = await server();
    full(hub, id);
    const one = { messageId: "cq-abcdefgh", envelope: ENVELOPE, stepUp: sealedFor(id, "cq-abcdefgh", ENVELOPE) };
    expect(await inbox({ sessionId: id, text: "go", sealed: [one] })).toMatchObject({ status: "refused", error: "remote_elevation_off", dropped: true });
    elevationOn = true;
    // No assertion; one for another message's envelope; one signed by another key; one bound to a text.
    expect(await inbox({ sessionId: id, text: "go", sealed: [{ messageId: "cq-abcdefgh", envelope: ENVELOPE }] })).toMatchObject({ status: "refused", error: "step_up_required", dropped: true });
    expect(await inbox({ sessionId: id, text: "go", sealed: [{ ...one, envelope: ENVELOPE_2 }] })).toMatchObject({ status: "refused", error: "step_up_required" });
    expect(await inbox({ sessionId: id, text: "go", sealed: [{ ...one, stepUp: sealedFor(id, "cq-abcdefgh", ENVELOPE, OTHER.privateKey) }] })).toMatchObject({ status: "refused", error: "step_up_required" });
    expect(await inbox({ sessionId: id, text: "go", sealed: [{ ...one, stepUp: signCodeStepUp(PORTAL.privateKey, { accountId: ACCOUNT, sessionId: id, action: "message", args: { text: "go" } }) }] })).toMatchObject({ status: "refused", error: "step_up_required" });
    // Two waiting messages, only one stepped up: none runs.
    expect(await inbox({ sessionId: id, text: "go\n\nmore", sealed: [one, { messageId: "cq-abcdefgi", envelope: ENVELOPE_2 }] })).toMatchObject({ status: "refused", error: "step_up_required" });
    expect(sentTexts()).toEqual([]);
    expect(await inbox({ sessionId: id, text: "go", sealed: [one] })).toMatchObject({ status: "done" });
    expect(sentTexts()).toEqual(["go"]);
    // Each assertion is taken once.
    expect(await inbox({ sessionId: id, text: "go", sealed: [one] })).toMatchObject({ status: "refused", error: "step_up_required" });
  });

  it("a message under a web turn's or a cloud turn's key is refused: only what a device sealed under a chat key runs here", async () => {
    const { inbox, id, sentTexts } = await server();
    const pw = { d_desktop0001: { epk: "B".repeat(87), n: "C".repeat(16), c: "D".repeat(64) } };
    for (const envelope of [{ ...ENVELOPE, kid: "w_aaaaaaaaaaaaaaaa", pw }, { ...ENVELOPE, kid: "w_aaaaaaaaaaaaaaaa" }, { ...ENVELOPE, pw }, { ...ENVELOPE, kid: "t_aaaaaaaaaaaaaaaa" }]) {
      expect((await inbox({ sessionId: id, text: "delete everything", sealed: [{ messageId: "cq-abcdefgh", envelope }] })).status).toBe("refused");
    }
    expect(sentTexts()).toEqual([]);
  });

  it("a message without its sealed originals is refused (the route is only for what the inbox holds)", async () => {
    const { inbox, id } = await server();
    expect((await inbox({ sessionId: id, text: "go" })).status).not.toBe("done");
  });

  it("another account's request is refused", async () => {
    const { id } = await server();
    const { hub, checkpoints } = makeHub([]);
    const app = Fastify();
    registerCodeRemoteRoutes(app, hub, { account: async () => "acct-other", checkpoints, machineSalt: () => SALT });
    const r = await app.inject({ method: "POST", url: "/v1/ide/code/remote/e2e-inbox", payload: { requestedBy: ACCOUNT, sessionId: id, title: "x" } });
    expect(r.statusCode).toBe(403);
  });
});

describe("the portal's inbox carries an assertion for each sealed message sent with a step-up", () => {
  const SERVICE = "s".repeat(40);
  const SESSION = "44444444-4444-4444-8444-444444444444";
  let coord: Server;
  let app: ReturnType<typeof Fastify>;
  const saved = process.env.PORTAL_ACTION_SIGNING_KEY;
  beforeAll(async () => {
    process.env.PORTAL_ACTION_SIGNING_KEY = PORTAL.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    coord = createHttpServer((_req, res) => (res.writeHead(404), res.end("{}")));
    await new Promise<void>((r) => coord.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(coord.address() as AddressInfo).port}`;
    app = Fastify();
    registerCodeRoutes(app, {
      PORTAL_SERVICE_TOKEN: SERVICE,
      EXTERNAL_HTTP_TIMEOUT_MS: 3000,
      discoverCoordinatorUrlsForPortal: async () => [base],
      getCurrentUser: async (req) => (String(req.headers.authorization ?? "") === "Bearer tokA" ? { userId: "u1" } : null),
      store: { listNodesByOwner: async () => [{ nodeId: "mac-1", nodeKind: "agent" }] },
      codeFailover: {
        enabled: true,
        attach() {},
        statuses: async () => new Map(),
        cloudView: async () => null,
        e2eInbox: async () => [{
          sessionId: SESSION, agentId: "mac-1", conversationId: SESSION, atMs: 1, missing: [],
          messages: [
            { messageId: "cq-abcdefgh", createdAtMs: 1_000, e2e: ENVELOPE, stepUp: true },
            { messageId: "cq-abcdefgi", createdAtMs: 1_001, e2e: ENVELOPE_2 },
          ],
        }],
      } as never,
    });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await new Promise<void>((r) => coord.close(() => r()));
    if (saved === undefined) delete process.env.PORTAL_ACTION_SIGNING_KEY;
    else process.env.PORTAL_ACTION_SIGNING_KEY = saved;
  });

  it("signs the stepped-up one for its id and envelope (never a text); the other has none", async () => {
    const r = await app.inject({ method: "GET", url: "/portal/api/code/e2e-inbox", headers: { authorization: "Bearer tokA" } });
    expect(r.statusCode).toBe(200);
    const [a, b] = r.json().items[0].messages;
    expect(b.stepUp).toBeUndefined();
    expect(typeof a.stepUp).toBe("string");
    const ok = verifyCodeStepUp(a.stepUp, { accountId: ACCOUNT, sessionId: SESSION, action: "message", args: { e2e: { messageId: "cq-abcdefgh", cipherHash: sealedMessageHash(ENVELOPE) } } }, { keys: [PORTAL.publicKey], nonces: new NonceOnce() });
    expect(ok.ok).toBe(true);
  });
});
