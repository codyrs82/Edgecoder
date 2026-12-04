// End-to-end encrypted chat sync (docs/chat-e2e.md): devices joining, approval with a safety code,
// recovery, lost devices, a portal that tries to swap keys or turn it off, and ChatCloud pushing
// only ciphertext while it is on. The portals here are in memory and keep what they're sent.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatCloud, type ChatCloudDeps, type PulledPage } from "../src/lib/chat-cloud";
import { ChatE2E, type E2EApi, type E2ELocalState, type E2EStatusView } from "../src/lib/chat-e2e";
import { certifyDeviceKem, chatKeyFromRaw, wrapForDevice, generateDeviceKeyPair, unwrapWithRecovery, type DeviceWrap, type Envelope } from "../src/lib/chat-e2e-crypto";
import type { SyncMessage, SyncRecord } from "../src/lib/chat-sync";
import type { Conversation } from "../src/lib/types";

const USER = "user-0001";

/** The portal's E2E side (as src/portal/chat-e2e.ts): stores, never opens. */
function e2ePortal() {
  const s = {
    on: false,
    current: null as string | null,
    offProof: null as string | null,
    keys: [] as E2EStatusView["keys"],
    devices: [] as E2EStatusView["devices"],
    wraps: new Map<string, DeviceWrap>(), // `${kid}|${deviceId}`
    recovery: [] as Array<{ keyId: string; wrapped: Envelope }>,
    passkeys: [] as NonNullable<E2EStatusView["passkeys"]>,
  };
  const api: E2EApi = {
    status: async (deviceId) => structuredClone({
      chatE2E: s.on, currentKeyId: s.current, offProof: s.current ? s.offProof : null, keys: s.keys, devices: s.devices,
      wraps: [...s.wraps].filter(([k]) => k.endsWith(`|${deviceId}`)).map(([k, w]) => ({ keyId: k.split("|")[0], wrapped: w })),
      passkeys: s.passkeys,
    }),
    registerDevice: async (d) => {
      const ex = s.devices.find((x) => x.deviceId === d.deviceId);
      if (ex) { if (ex.publicKey !== d.publicKey || ex.status === "revoked") throw Object.assign(new Error("409"), { status: 409 }); return; }
      s.devices.push({ ...d, status: "pending", cert: null, certKeyId: null, createdAtMs: s.devices.length });
    },
    putKey: async (k) => {
      if (s.current && k.endorsedBy !== s.current) throw Object.assign(new Error("409"), { status: 409 });
      s.keys.push({ keyId: k.keyId, commit: k.commit, endorsedBy: k.endorsedBy ?? null, endorsement: k.endorsement ?? null, createdAtMs: s.keys.length });
      for (const w of k.wraps) s.wraps.set(`${k.keyId}|${w.deviceId}`, w.wrapped);
      for (const c of k.certs) Object.assign(s.devices.find((d) => d.deviceId === c.deviceId)!, { status: "active", cert: c.cert, certKeyId: k.keyId });
      s.recovery = k.recovery;
      s.current = k.keyId;
      s.offProof = null;
    },
    approve: async (a) => {
      for (const w of a.wraps) s.wraps.set(`${w.keyId}|${a.deviceId}`, w.wrapped);
      Object.assign(s.devices.find((d) => d.deviceId === a.deviceId)!, { status: "active", cert: a.cert, certKeyId: a.certKeyId });
    },
    setEnabled: async (on, proof) => {
      if (on && !s.current) throw Object.assign(new Error("409"), { status: 409 });
      s.on = on;
      s.offProof = on ? null : (proof ?? null);
    },
    recovery: async () => structuredClone(s.recovery),
    revokeDevice: async (id) => {
      Object.assign(s.devices.find((d) => d.deviceId === id)!, { status: "revoked", cert: null });
      for (const k of [...s.wraps.keys()]) if (k.endsWith(`|${id}`)) s.wraps.delete(k);
    },
    removePasskey: async (cid) => {
      if (!s.passkeys.some((p) => p.credentialId === cid)) throw Object.assign(new Error("404"), { status: 404 });
      s.passkeys = s.passkeys.filter((p) => p.credentialId !== cid);
    },
  };
  return { api, s };
}

function device(portal: E2EApi, label: string) {
  let saved: E2ELocalState | undefined;
  const e2e = new ChatE2E({ api: portal, store: { load: async () => saved, save: async (st) => void (saved = st) }, label: () => label });
  return e2e;
}

describe("devices and keys", () => {
  it("turning on makes a key and a recovery code; another device joins by comparing codes", async () => {
    const p = e2ePortal();
    const a = device(p.api, "Mac A");
    await a.load(USER);
    const { recoveryCode } = await a.enable();
    expect(recoveryCode).toMatch(/^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/);
    expect(a.phase).toBe("ready");
    expect(p.s.on).toBe(true);

    const b = device(p.api, "Mac B");
    await b.load(USER);
    await b.refresh();
    expect(b.phase).toBe("needs-approval");
    expect(await b.pushMode()).toBe("locked"); // never plaintext while waiting
    const bCode = await b.mySafetyCode();
    await a.refresh();
    const pending = await a.pendingDevices();
    expect(pending).toHaveLength(1);
    expect(pending[0].code).toBe(bCode);
    await a.approve(pending[0].deviceId);
    await b.refresh();
    expect(b.phase).toBe("ready");
    expect(await b.pushMode()).toEqual({ kid: p.s.current });
  });

  it("a portal that wraps its own key for the new device is ignored (commitment check)", async () => {
    const p = e2ePortal();
    const a = device(p.api, "Mac A");
    await a.load(USER);
    await a.enable();
    const b = device(p.api, "Mac B");
    await b.load(USER);
    await b.refresh();
    await b.mySafetyCode();
    // The portal makes up a key with the current id and wraps it for B's public key.
    const bDev = p.s.devices.find((d) => d.label === "Mac B")!;
    const forged = await chatKeyFromRaw(p.s.current!, new Uint8Array(32).fill(5));
    p.s.wraps.set(`${forged.kid}|${bDev.deviceId}`, await wrapForDevice(forged, bDev.deviceId, bDev.publicKey));
    await b.refresh();
    expect(b.phase).toBe("needs-approval");
    expect(b.hasKey(forged.kid)).toBe(false);
  });

  it("a portal that swaps the new device's public key shows a different code on the approving device", async () => {
    const p = e2ePortal();
    const a = device(p.api, "Mac A");
    await a.load(USER);
    await a.enable();
    const b = device(p.api, "Mac B");
    await b.load(USER);
    await b.refresh();
    const bCode = await b.mySafetyCode();
    p.s.devices.find((d) => d.label === "Mac B")!.publicKey = (await generateDeviceKeyPair()).publicKey;
    await a.refresh();
    expect((await a.pendingDevices())[0].code).not.toBe(bCode);
  });

  it("the recovery code opens the account's keys on a new device; a wrong one doesn't", async () => {
    const p = e2ePortal();
    const a = device(p.api, "Mac A");
    await a.load(USER);
    const { recoveryCode } = await a.enable();
    const c = device(p.api, "New Mac");
    await c.load(USER);
    await c.refresh();
    await expect(c.recover("0000-0000-0000-0000-0000-0000-0000-0000")).rejects.toThrow(/bad_recovery_code/);
    await c.recover(recoveryCode!);
    expect(c.phase).toBe("ready");
    expect(p.s.devices.find((d) => d.label === "New Mac")?.status).toBe("active");
  });

  it("a lost device is removed: a new key goes to the others only, with a new recovery code", async () => {
    const p = e2ePortal();
    const a = device(p.api, "Mac A");
    await a.load(USER);
    const first = await a.enable();
    const b = device(p.api, "Lost Mac");
    await b.load(USER);
    await b.refresh();
    await b.mySafetyCode();
    const c = device(p.api, "Mac C");
    await c.load(USER);
    await c.refresh();
    await c.mySafetyCode();
    await a.refresh();
    for (const d of await a.pendingDevices()) await a.approve(d.deviceId);
    await b.refresh();
    await c.refresh();
    const oldKid = p.s.current!;
    const lost = p.s.devices.find((d) => d.label === "Lost Mac")!.deviceId;

    const { recoveryCode } = await a.rotate({ revoke: lost });
    expect(recoveryCode).not.toBe(first.recoveryCode);
    expect(p.s.current).not.toBe(oldKid);
    expect([...p.s.wraps.keys()].some((k) => k.endsWith(`|${lost}`))).toBe(false);
    await c.refresh();
    expect(c.phase).toBe("ready"); // C had a certificate: it got the new key
    expect(c.hasKey(oldKid)).toBe(true); // and keeps reading old messages
    await b.refresh();
    expect(b.phase).toBe("needs-approval"); // the lost device starts over as a new, unapproved one
  });

  it("the recovery code is kept once the portal has it, even if turning the setting on fails after", async () => {
    const p = e2ePortal();
    const a = device(p.api, "Mac A");
    await a.load(USER);
    const setEnabled = p.api.setEnabled;
    p.api.setEnabled = async () => { throw new Error("network"); };
    await expect(a.enable()).rejects.toThrow("network");
    expect(p.s.on).toBe(false);
    const code = a.pendingRecoveryCode!;
    expect(code).toMatch(/^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/);
    expect((await unwrapWithRecovery(p.s.recovery[0].wrapped, code, USER)).kid).toBe(p.s.current);
    // Again: the setting only (the key exists), and the unsaved code stays until "I saved it".
    p.api.setEnabled = setEnabled;
    expect((await a.enable()).recoveryCode).toBeNull();
    expect(p.s.on).toBe(true);
    expect(p.s.keys).toHaveLength(1);
    expect(a.pendingRecoveryCode).toBe(code);
    a.recoveryCodeSaved();
    expect(a.pendingRecoveryCode).toBeNull();
  });

  it("a new recovery code (a rotation with no device removed) opens every key; the old code stops working", async () => {
    const p = e2ePortal();
    const a = device(p.api, "Mac A");
    await a.load(USER);
    const { recoveryCode: oldCode } = await a.enable();
    a.recoveryCodeSaved();
    const b = device(p.api, "Mac B");
    await b.load(USER);
    await b.refresh();
    await b.mySafetyCode();
    await a.refresh();
    for (const d of await a.pendingDevices()) await a.approve(d.deviceId);
    const k1 = p.s.current!;

    const { recoveryCode } = await a.rotate();
    expect(a.pendingRecoveryCode).toBe(recoveryCode);
    expect(p.s.current).not.toBe(k1);
    expect(p.s.devices.every((d) => d.status === "active")).toBe(true);
    expect(p.s.recovery.map((r) => r.keyId).sort()).toEqual(p.s.keys.map((k) => k.keyId).sort());
    for (const r of p.s.recovery) {
      expect((await unwrapWithRecovery(r.wrapped, recoveryCode, USER)).kid).toBe(r.keyId);
      await expect(unwrapWithRecovery(r.wrapped, oldCode!, USER)).rejects.toThrow(/bad_recovery_code/);
    }
    await b.refresh();
    expect(b.phase).toBe("ready"); // the other device follows the endorsed key
    const c = device(p.api, "New Mac");
    await c.load(USER);
    await c.refresh();
    await c.recover(recoveryCode);
    expect(c.phase).toBe("ready");
    expect(c.hasKey(k1)).toBe(true);
  });

  it("removing a lost device can also remove the recovery passkeys it could use", async () => {
    const p = e2ePortal();
    const a = device(p.api, "Mac A");
    await a.load(USER);
    await a.enable();
    const kid = p.s.current!;
    p.s.passkeys = [{ credentialId: "Q".repeat(27), keyIds: [kid], createdAtMs: 1 }, { credentialId: "R".repeat(27), keyIds: [kid], createdAtMs: 2 }];
    await a.removePasskey("Q".repeat(27));
    expect(a.status?.passkeys?.map((x) => x.credentialId)).toEqual(["R".repeat(27)]);
    await expect(a.removePasskey("Q".repeat(27))).rejects.toThrow("404");
  });

  it("the portal can't turn it off by itself: without a key holder's proof, devices keep encrypting", async () => {
    const p = e2ePortal();
    const a = device(p.api, "Mac A");
    await a.load(USER);
    await a.enable();
    p.s.on = false; // flipped on the portal, no proof
    await a.refresh();
    expect(await a.pushMode()).toEqual({ kid: p.s.current });
    p.s.offProof = "A".repeat(43); // a made-up proof
    await a.refresh();
    expect(await a.pushMode()).toEqual({ kid: p.s.current });
    await a.disable(); // the owner turns it off on a device
    expect(await a.pushMode()).toBe("plain");
    // On again: a new key, so that proof can't be replayed later.
    const kid = p.s.current;
    const again = await a.enable();
    expect(again.recoveryCode).toBeTruthy();
    expect(p.s.current).not.toBe(kid);
    expect(await a.pushMode()).toEqual({ kid: p.s.current });
  });
});

// ── ChatCloud with E2E ──

type ServerChat = { title: string; e2eTitle: Envelope | null; meta: Record<string, unknown> | null; e2eMeta: Envelope | null; source: "chat" | "editor"; updatedAtMs: number; messages: Map<string, SyncMessage> };

function syncPortal() {
  const chats = new Map<string, ServerChat>();
  const bodies: unknown[] = [];
  let clock = 1_000;
  const api: ChatCloudDeps["api"] = {
    push: vi.fn(async (id, body) => {
      bodies.push(structuredClone(body));
      let c = chats.get(id);
      if (!c) { c = { title: body.title ?? "New chat", e2eTitle: null, meta: null, e2eMeta: null, source: body.source, updatedAtMs: 0, messages: new Map() }; chats.set(id, c); }
      const applied: string[] = [];
      const skipped: string[] = [];
      for (const m of body.messages) {
        const old = c.messages.get(m.messageId);
        if (old && old.updatedAtMs >= m.updatedAtMs) skipped.push(m.messageId);
        else { c.messages.set(m.messageId, structuredClone(m)); applied.push(m.messageId); }
      }
      if (body.e2eTitle) { c.e2eTitle = body.e2eTitle; c.title = "Encrypted chat"; } else if (body.title !== undefined) { c.title = body.title; c.e2eTitle = null; }
      if (body.e2eMeta !== undefined) { c.e2eMeta = body.e2eMeta; c.meta = null; } else if (body.meta !== undefined) { c.meta = body.meta; c.e2eMeta = null; }
      c.updatedAtMs = ++clock;
      return { applied, skipped, updatedAtMs: c.updatedAtMs };
    }),
    index: vi.fn(async () => ({ complete: true, conversations: [...chats].map(([id, c]) => ({ conversationId: id, title: c.title, source: c.source, createdAtMs: 1, updatedAtMs: c.updatedAtMs })) })),
    pull: vi.fn(async (id): Promise<PulledPage> => {
      const c = chats.get(id);
      if (!c) throw Object.assign(new Error("404"), { status: 404 });
      return {
        conversation: { conversationId: id, title: c.title, source: c.source, createdAtMs: 1, updatedAtMs: c.updatedAtMs, meta: c.meta, e2eTitle: c.e2eTitle, e2eMeta: c.e2eMeta },
        messages: [...c.messages.values()].map((m) => structuredClone(m)), next: null,
      };
    }),
    remove: vi.fn(async (id) => void chats.delete(id)),
  };
  return { api, chats, bodies };
}

function localDb() {
  const convs = new Map<string, Conversation>();
  const records = new Map<string, SyncRecord>();
  const local: ChatCloudDeps["local"] = {
    load: async (id) => structuredClone(convs.get(id)),
    list: async () => [...convs.values()].map((c) => structuredClone(c)),
    write: async (c) => void convs.set(c.id, structuredClone(c)),
    remove: async (id) => void convs.delete(id),
    getRecord: async (id) => structuredClone(records.get(id)),
    putRecord: async (r) => void records.set(r.id, JSON.parse(JSON.stringify(r))),
    removeRecord: async (id) => void records.delete(id),
  };
  return { local, convs, records };
}

const SECRET = "the payroll spreadsheet is in /Users/me/secret-project";
const chat = (id: string): Conversation => ({
  id, title: "Secret plans", createdAt: 50, updatedAt: 60, source: "editor", projectRoot: "/Users/me/secret-project",
  messages: [
    { id: "u-0000001", role: "user", content: SECRET, timestamp: 100 },
    { id: "a-0000001", role: "assistant", content: "Opened it.", timestamp: 200, toolEvents: [{ type: "tool_call", tool: "read_file", args: { path: "/Users/me/secret-project/payroll.xlsx" } } as never] },
  ],
});

const clouds: ChatCloud[] = [];
function cloudFor(api: ChatCloudDeps["api"], db: ReturnType<typeof localDb>, crypto?: ChatE2E, onUndecryptable?: (id: string, n: number) => void) {
  const c = new ChatCloud({ api, local: db.local, queue: { load: () => ({ push: [], remove: [] }), save: () => {} }, ...(crypto ? { crypto } : {}), ...(onUndecryptable ? { onUndecryptable } : {}) });
  clouds.push(c);
  return c;
}
afterEach(() => { for (const c of clouds.splice(0)) c.stop(); });

async function pushChat(cloud: ChatCloud, db: ReturnType<typeof localDb>, c: Conversation) {
  db.convs.set(c.id, structuredClone(c));
  await cloud.noteSaved(structuredClone(c));
  await cloud.push(c.id);
}

describe("ChatCloud with E2E on", () => {
  it("the portal never receives the plaintext, and another approved device reads it back", async () => {
    const keys = e2ePortal();
    const sync = syncPortal();
    const a = device(keys.api, "Mac A");
    await a.load(USER);
    await a.enable();
    const dbA = localDb();
    const cloudA = cloudFor(sync.api, dbA, a);
    await cloudA.start(USER);
    await pushChat(cloudA, dbA, chat("c-0000001"));

    const wire = JSON.stringify(sync.bodies);
    expect(wire).not.toContain("payroll");
    expect(wire).not.toContain("secret-project");
    expect(wire).not.toContain("Secret plans");
    expect(wire).not.toContain("Opened it");
    const stored = sync.chats.get("c-0000001")!;
    expect([...stored.messages.values()].every((m) => m.content === "" && !m.extra && m.e2e)).toBe(true);
    expect(stored.e2eTitle).toBeTruthy();

    // Mac B joins and pulls.
    const b = device(keys.api, "Mac B");
    await b.load(USER);
    await b.refresh();
    await b.mySafetyCode();
    await a.refresh();
    await a.approve((await a.pendingDevices())[0].deviceId);
    await b.refresh();
    const dbB = localDb();
    const cloudB = cloudFor(sync.api, dbB, b);
    await cloudB.start(USER);
    const got = dbB.convs.get("c-0000001")!;
    expect(got.title).toBe("Secret plans");
    expect(got.projectRoot).toBe("/Users/me/secret-project");
    expect(got.messages.map((m) => m.content)).toEqual([SECRET, "Opened it."]);
    expect(got.messages[1].toolEvents?.[0]).toMatchObject({ tool: "read_file" });
    // Nothing to push back: what it pulled matches.
    sync.bodies.length = 0;
    await cloudB.push("c-0000001");
    expect(sync.bodies).toHaveLength(0);
  });

  it("migration: a chat synced before E2E is sent again encrypted on the next push", async () => {
    const keys = e2ePortal();
    const sync = syncPortal();
    const a = device(keys.api, "Mac A");
    await a.load(USER);
    await a.refresh();
    const db = localDb();
    const cloud = cloudFor(sync.api, db, a);
    await cloud.start(USER);
    await pushChat(cloud, db, chat("c-0000002"));
    expect(JSON.stringify(sync.bodies)).toContain("payroll"); // off: plain (sealed at rest on the real portal)

    await a.enable();
    sync.bodies.length = 0;
    await cloud.push("c-0000002");
    expect(JSON.stringify(sync.bodies)).not.toContain("payroll");
    const stored = sync.chats.get("c-0000002")!;
    expect([...stored.messages.values()].every((m) => m.e2e && m.content === "")).toBe(true);
    expect(stored.title).toBe("Encrypted chat");
    expect(stored.meta).toBeNull();
  });

  it("waiting for approval: nothing is pushed, plain or otherwise", async () => {
    const keys = e2ePortal();
    const sync = syncPortal();
    const a = device(keys.api, "Mac A");
    await a.load(USER);
    await a.enable();
    const b = device(keys.api, "Mac B");
    await b.load(USER);
    await b.refresh();
    const db = localDb();
    const cloud = cloudFor(sync.api, db, b);
    await cloud.start(USER);
    await pushChat(cloud, db, chat("c-0000003"));
    expect(sync.api.push).not.toHaveBeenCalled();
  });

  it("tampered or unknown-key messages are left out (reported), never shown empty; without E2E they're left out too", async () => {
    const keys = e2ePortal();
    const sync = syncPortal();
    const a = device(keys.api, "Mac A");
    await a.load(USER);
    await a.enable();
    const db = localDb();
    const cloud = cloudFor(sync.api, db, a);
    await cloud.start(USER);
    await pushChat(cloud, db, chat("c-0000004"));
    // The portal moves one message's envelope onto the other.
    const s = sync.chats.get("c-0000004")!;
    const [u, asst] = [s.messages.get("u-0000001")!, s.messages.get("a-0000001")!];
    asst.e2e = u.e2e;
    asst.updatedAtMs += 10_000;
    s.updatedAtMs += 1;

    const bad: Array<[string, number]> = [];
    const fresh = localDb();
    const reader = cloudFor(sync.api, fresh, a, (id, n) => bad.push([id, n]));
    await reader.start(USER);
    expect(fresh.convs.get("c-0000004")!.messages.map((m) => m.id)).toEqual(["u-0000001"]);
    expect(bad).toEqual([["c-0000004", 1]]);

    const noE2E = localDb();
    const plain = cloudFor(sync.api, noE2E);
    await plain.start(USER);
    expect(noE2E.convs.get("c-0000004")?.messages ?? []).toEqual([]);
  });
});

describe("post-quantum devices (docs/chat-e2e.md, v2 wraps)", () => {
  it("a device counts as post-quantum only with an ML-KEM key certified under a key this device holds", async () => {
    const p = e2ePortal();
    const a = device(p.api, "Mac A");
    await a.load(USER);
    await a.enable();
    const b = device(p.api, "EdgeCoder iPhone");
    await b.load(USER);
    await b.refresh();
    await b.mySafetyCode();
    await a.refresh();
    await a.approve((await a.pendingDevices())[0].deviceId);
    const phone = p.s.devices.find((d) => d.label === "EdgeCoder iPhone")!;
    const kem = "A".repeat(1579);
    await a.refresh();
    expect(await a.isPostQuantum(phone.deviceId)).toBe(false);
    // The portal (or anyone) can't make one up: a certificate under a key nobody holds doesn't verify.
    const forged = await chatKeyFromRaw(p.s.current!, new Uint8Array(32).fill(7));
    Object.assign(phone, { kemPublicKey: kem, kemCert: await certifyDeviceKem(forged, phone.deviceId, phone.publicKey, kem), kemCertKeyId: p.s.current });
    await a.refresh();
    expect(await a.isPostQuantum(phone.deviceId)).toBe(false);
    // The phone, holding the key, certifies its own ML-KEM key.
    await b.refresh();
    const real = await chatKeyFromRaw(p.s.current!, (b as unknown as { keys: Map<string, { raw: Uint8Array }> }).keys.get(p.s.current!)!.raw);
    phone.kemCert = await certifyDeviceKem(real, phone.deviceId, phone.publicKey, kem);
    await a.refresh();
    expect(await a.isPostQuantum(phone.deviceId)).toBe(true);
    // Another KEM key under the same certificate: not post-quantum (the portal swapped it).
    phone.kemPublicKey = "B".repeat(1579);
    await a.refresh();
    expect(await a.isPostQuantum(phone.deviceId)).toBe(false);
    // This app is always classic.
    expect(await a.isPostQuantum(a.deviceId!)).toBe(false);
  });

  it("a v2 wrap addressed to this app is ignored, not an error (it has no ML-KEM key)", async () => {
    const p = e2ePortal();
    const a = device(p.api, "Mac A");
    await a.load(USER);
    await a.enable();
    const kid = p.s.current!;
    const v1 = p.s.wraps.get(`${kid}|${a.deviceId}`)!;
    p.s.wraps.set(`${kid}|${a.deviceId}`, { ...v1, v: 2, kct: "A".repeat(1451) } as unknown as DeviceWrap);
    // A fresh process for the same device: it can't open a v2 wrap, so it waits (locked), never plaintext.
    const again = new ChatE2E({ api: p.api, store: { load: async () => (a as unknown as { state: E2ELocalState }).state, save: async () => {} }, label: () => "Mac A" });
    await again.load(USER);
    await again.refresh();
    expect(again.phase).toBe("needs-approval");
    expect(await again.pushMode()).toBe("locked");
  });
});
