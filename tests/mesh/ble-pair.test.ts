import { describe, expect, it } from "vitest";
import { BlePairing, blePairCommit } from "../../src/mesh/ble/ble-pair.js";
import { generateSealKeyPair, openBleTask, sealBleResult, type SealKeyPair } from "../../src/mesh/ble/ble-seal.js";
import { bleSealedResponder } from "../../src/mesh/ble/ble-sealed-responder.js";
import type { BLETaskRequest, BLETaskResponse } from "../../src/common/types.js";
import type { AddressInfo } from "node:net";
import { request } from "undici";
import { createLocalForwarder } from "../../src/swarm/local-forwarder.js";

/*
 * Pairing codes (ble-pair.ts): Allow on A runs commit / reveal with B over sealed requests; both
 * show the same code only when B's nonce matches its commitment.
 */
const b64 = (k: SealKeyPair) => k.publicKey.toString("base64");

function pairOf(o: { tamper?: (resp: BLETaskResponse, n: number) => BLETaskResponse; pair?: number; now?: () => number; bKey?: SealKeyPair; advertisedKey?: string } = {}) {
  const aKey = generateSealKeyPair();
  const bKey = o.bKey ?? generateSealKeyPair();
  const now = o.now ?? Date.now;
  const b = new BlePairing({ agentId: "ios-1", ownKey: bKey, now });
  const responder = bleSealedResponder({ agentId: "ios-1", ownKey: bKey, senderAllowed: () => false, run: async () => ({ ok: true, output: "ran", durationMs: 1 }), pair: b, now });
  let n = 0;
  const sent: unknown[] = [];
  const a = new BlePairing({
    agentId: "mac-self",
    ownKey: aKey,
    name: () => "Cody's Mac",
    now,
    transport: {
      discoveredPeers: () => [{ agentId: "ios-1", sealKey: o.advertisedKey ?? b64(bKey), ...(o.pair === 0 ? {} : { pair: o.pair ?? 2 }) }],
      sendTaskRequest: async (_id: string, req: BLETaskRequest) => {
        sent.push(req);
        const resp = (await responder(req)) as unknown as BLETaskResponse;
        return o.tamper ? o.tamper(resp, ++n) : resp;
      },
    },
  });
  return { a, b, aKey, bKey, sent };
}

describe("pairing codes", () => {
  it("both sides show the same code, each with the other's proven key", async () => {
    const p = pairOf();
    const r = await p.a.start("ios-1");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.session).toMatchObject({ role: "outgoing", agentId: "ios-1", sealKey: b64(p.bKey) });
    expect(r.session.code).toMatch(/^\d{3} \d{3}$/);
    const incoming = p.b.sessions();
    expect(incoming).toEqual([expect.objectContaining({ role: "incoming", agentId: "mac-self", sealKey: b64(p.aKey), name: "Cody's Mac", code: r.session.code, pairId: r.session.pairId })]);
    // Nothing is in plain text on the wire.
    expect(JSON.stringify(p.sent)).not.toContain("edgecoderPair");
    p.b.close(r.session.pairId);
    expect(p.b.sessions()).toEqual([]);
  });

  it("each pairing gets fresh nonces, so a new code", async () => {
    const p = pairOf();
    const codes = new Set<string>();
    const ids = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const r = await p.a.start("ios-1");
      if (!r.ok) throw new Error(r.error);
      codes.add(r.session.code);
      ids.add(r.session.pairId);
    }
    expect(ids.size).toBe(3);
    expect(codes.size).toBeGreaterThan(1);
  });

  it("a revealed nonce that doesn't match the commitment aborts with no code", async () => {
    const bKey = generateSealKeyPair();
    // A responder that holds B's key but changes its nonce after committing (what grinding would need).
    const p = pairOf({
      bKey,
      tamper: (resp, n) => {
        if (n !== 2) return resp;
        const req = p.sent[1];
        const opened = openBleTask(req, bKey);
        return sealBleResult(opened.replyKey, opened.requestId, "ios-1", { status: "completed", output: JSON.stringify({ nb: Buffer.alloc(16, 7).toString("base64") }), cpuSeconds: 0 }) as unknown as BLETaskResponse;
      },
    });
    expect(await p.a.start("ios-1")).toEqual({ ok: false, error: "mismatch" });
    expect(p.a.sessions()).toEqual([]);
  });

  it("an impostor advertising B's key can't answer (replies don't open)", async () => {
    const real = generateSealKeyPair();
    const p = pairOf({ advertisedKey: b64(real) });
    expect(await p.a.start("ios-1")).toMatchObject({ ok: false, error: "failed" });
  });

  it("a device without the exchange is reported unsupported, and nothing is sent", async () => {
    const p = pairOf({ pair: 0 });
    expect(await p.a.start("ios-1")).toEqual({ ok: false, error: "unsupported" });
    expect(p.sent).toEqual([]);
    expect(await p.a.start("nobody")).toEqual({ ok: false, error: "not_nearby" });
  });

  it("the responder: rate limits, refuses replays, aborts a reveal from another key, and times out", () => {
    let t = 1_000_000;
    const bKey = generateSealKeyPair();
    const b = new BlePairing({ agentId: "ios-1", ownKey: bKey, now: () => t });
    const a = { requesterId: "mac-self", senderKey: generateSealKeyPair().publicKey };
    const id = (i: number) => i.toString(16).padStart(32, "0");
    for (let i = 1; i <= 3; i++) expect(b.handle(a, { step: "commit", pairId: id(i) }).status).toBe("completed");
    expect(b.handle(a, { step: "commit", pairId: id(4) })).toEqual({ status: "failed", output: "rate_limited" });
    expect(b.handle({ ...a, requesterId: "mac-2" }, { step: "commit", pairId: id(1) })).toEqual({ status: "failed", output: "pair_replayed" });
    // A reveal from another key aborts that pairing.
    const other = { requesterId: "mac-self", senderKey: generateSealKeyPair().publicKey };
    expect(b.handle(other, { step: "reveal", pairId: id(1), na: Buffer.alloc(16) })).toEqual({ status: "failed", output: "pair_aborted" });
    expect(b.handle(a, { step: "reveal", pairId: id(1), na: Buffer.alloc(16) })).toEqual({ status: "failed", output: "pair_unknown" });
    // The commitment opens with the revealed nonce; a second reveal aborts.
    const c = JSON.parse(b.handle({ ...a, requesterId: "mac-3" }, { step: "commit", pairId: id(9) }).output) as { cb: string };
    const rev = b.handle({ ...a, requesterId: "mac-3" }, { step: "reveal", pairId: id(9), na: Buffer.alloc(16, 1) });
    const nb = Buffer.from((JSON.parse(rev.output) as { nb: string }).nb, "base64");
    expect(blePairCommit(bKey.publicKey, a.senderKey, nb).toString("base64")).toBe(c.cb);
    expect(b.handle({ ...a, requesterId: "mac-3" }, { step: "reveal", pairId: id(9), na: Buffer.alloc(16, 1) })).toEqual({ status: "failed", output: "pair_aborted" });
    // After 60 s an open pairing is gone.
    expect(b.handle(a, { step: "reveal", pairId: id(2), na: Buffer.alloc(16) }).status).toBe("completed");
    expect(b.sessions().map((s) => s.pairId)).toEqual([id(2)]);
    t += 61_000;
    expect(b.sessions()).toEqual([]);
    expect(b.handle(a, { step: "reveal", pairId: id(3), na: Buffer.alloc(16) })).toEqual({ status: "failed", output: "pair_unknown" });
  });

  it("at most 4 pairings open at once on the responder", () => {
    const b = new BlePairing({ agentId: "ios-1", ownKey: generateSealKeyPair() });
    const id = (i: number) => (i + 100).toString(16).padStart(32, "0");
    for (let i = 0; i < 4; i++) expect(b.handle({ requesterId: `mac-${i}`, senderKey: generateSealKeyPair().publicKey }, { step: "commit", pairId: id(i) }).status).toBe("completed");
    expect(b.handle({ requesterId: "mac-9", senderKey: generateSealKeyPair().publicKey }, { step: "commit", pairId: id(9) })).toEqual({ status: "failed", output: "pair_busy" });
  });
});

describe("the forwarder's /forward/ble/pair routes", () => {
  it("starts a pairing, lists it with its code, and closes it", async () => {
    const p = pairOf();
    const link = { nearby: () => [], run: async () => ({ ok: false as const, error: "failed" as const }), pair: (id: string) => p.a.start(id), pairSessions: () => p.a.sessions(), closePair: (id: string) => p.a.close(id) };
    const fwd = createLocalForwarder({ token: () => "t", coordinatorUrl: () => null, meshHeaders: () => ({}), signedHeaders: () => ({}), agentId: "mac-self", registrationWaitMs: 1, ble: () => link });
    await new Promise<void>((r) => fwd.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(fwd.address() as AddressInfo).port}`;
    const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
      const res = await request(`${url}${path}`, { method, headers: { authorization: "Bearer t", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return (await res.body.json()) as Record<string, unknown>;
    };
    try {
      const started = (await call("POST", "/forward/ble/pair", { agentId: "ios-1" })) as { ok: boolean; session: { pairId: string; code: string } };
      expect(started.ok).toBe(true);
      expect(((await call("GET", "/forward/ble/pair")) as { sessions: unknown[] }).sessions).toEqual([expect.objectContaining({ pairId: started.session.pairId, code: started.session.code })]);
      await call("POST", "/forward/ble/pair/close", { pairId: started.session.pairId });
      expect(((await call("GET", "/forward/ble/pair")) as { sessions: unknown[] }).sessions).toEqual([]);
    } finally {
      fwd.close();
    }
  });
});
