// Code sessions' sealed account copies (session-e2e-sync.ts, docs/chat-e2e.md): the desktop app, which
// holds the account's chat key, sends this Mac's session transcripts sealed exactly like synced chats
// (another approved device opens them with the code it already has), never in plaintext and never
// while locked; and it applies what another device sealed for this Mac while it was away.
import { describe, expect, it } from "vitest";
import { ChatE2E, type E2EApi, type E2ELocalState, type E2EStatusView } from "../src/lib/chat-e2e";
import type { DeviceWrap, Envelope } from "../src/lib/chat-e2e-crypto";
import { accountMessage, openAccountRead, sealAwayMessage, SessionE2ESync, type InboxItem, type SessionSyncState, type SessionTranscript } from "../src/lib/session-e2e-sync";
import { accountMessage as providerAccountMessage, accountHead as providerAccountHead } from "../../src/apps/ide/session-account-sync";
import { sealTurnMessage, webTurnKeyFrom } from "../../src/portal/cloud-workspaces/e2e-turn";

const USER = "user-0001";
const ACCOUNT = `acct-${USER}`;
const SID = "11111111-2222-4333-8444-555555555555";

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


async function twoDevices() {
  const p = e2ePortal();
  const mac = device(p.api, "Mac A");
  await mac.load(USER);
  await mac.enable();
  const phone = device(p.api, "Mac B");
  await phone.load(USER);
  await phone.refresh();
  await phone.mySafetyCode();
  await mac.refresh();
  await mac.approve((await mac.pendingDevices())[0].deviceId);
  await phone.refresh();
  return { p, mac, phone };
}

const transcript = (extra: SessionTranscript["messages"] = []): SessionTranscript => ({
  session: { id: SID, title: "Add conversion tracking", model: "network/qwen3-coder:30b", mode: "auto-edits", projectName: "site", branch: "main", origin: "remote", createdAt: 500, updatedAt: 3_000 + extra.length },
  messages: [
    { id: "u-aaaaaaaa-1", role: "user", content: "Add the X pixel", at: 1_000, by: "remote" },
    { id: "a-aaaaaaaa-2", role: "assistant", content: "Added it to index.html", at: 2_000, turnId: "t1", steps: [{ tool: "edit_file", detail: "index.html", status: "ok" }], changedFiles: ["index.html"], answerAt: 6 },
    { id: "a transcript id that doesn't fit", role: "note", content: "Started from iPhone", at: 3_000 },
    ...extra,
  ],
});

function harness(crypto: ChatE2E, t: () => SessionTranscript, inbox: InboxItem[] = [], answer: (b: Record<string, unknown>) => { status?: string; error?: string; dropped?: boolean } = () => ({ status: "done" })) {
  const pushes: Array<{ id: string; body: Record<string, any> }> = [];
  const commands: Array<Record<string, unknown>> = [];
  const dones: Array<{ sessionId: string; body: unknown }> = [];
  let saved: SessionSyncState | undefined;
  let clock = 10_000;
  const sync = new SessionE2ESync({
    crypto,
    local: {
      sessions: async () => [{ id: SID, updatedAt: t().session.updatedAt }, { id: "22222222-2222-4222-8222-222222222222", updatedAt: 1, chatId: "desktop-chat-1" }],
      transcript: async (_a, id) => (id === SID ? t() : null),
      inbox: async (b) => (commands.push(b), answer(b)),
    },
    portal: {
      push: async (id, body) => void pushes.push({ id, body: structuredClone(body) }),
      inbox: async () => ({ items: structuredClone(inbox) }),
      done: async (sessionId, body) => void dones.push({ sessionId, body }),
    },
    state: { load: async () => saved && structuredClone(saved), save: async (_a, s) => void (saved = structuredClone(s)) },
    now: () => clock,
  });
  return { sync, pushes, commands, dones, tick: (ms: number) => (clock += ms), inbox };
}

describe("a Code session's sealed account copy", () => {
  it("is the provider's copy, sealed like a chat: nothing in the clear, and another approved device opens every message, the title and meta", async () => {
    const { mac, phone } = await twoDevices();
    const h = harness(mac, () => transcript());
    await h.sync.run(ACCOUNT);
    expect(h.pushes).toHaveLength(1);
    const { id, body } = h.pushes[0];
    expect(id).toBe(SID);
    expect(body).toMatchObject({ source: "editor", codeSession: true, createdAtMs: 500 });
    expect(body.title).toBeUndefined();
    expect(body.meta).toBeUndefined();
    const wire = JSON.stringify(h.pushes);
    for (const secret of ["pixel", "index.html", "conversion", "Started from iPhone", "qwen3", "site"]) expect(wire).not.toContain(secret);
    for (const m of body.messages) expect(m).toMatchObject({ content: "", e2e: { v: 1 } });
    expect(body.messages.some((m: any) => m.extra)).toBe(false);

    // Another device opens it with the chat code (ChatE2E.openMessage / openField): the provider's plain copy, exactly.
    const plain = transcript().messages.map((m) => providerAccountMessage(m as never, 0));
    const opened = await Promise.all(body.messages.map((m: any) => phone.openMessage(SID, m)));
    expect(opened.map((m) => ({ ...m, updatedAtMs: 0 }))).toEqual(plain.map((m) => ({ ...m, updatedAtMs: 0 })));
    // Newer than anything the provider sent in plaintext before E2E was on (last writer wins).
    for (const m of body.messages) expect(m.updatedAtMs).toBeGreaterThanOrEqual(10_000);
    const head = providerAccountHead(transcript() as never);
    expect(await phone.openField(SID, "title", body.e2eTitle)).toBe(head.title);
    expect(await phone.openField(SID, "meta", body.e2eMeta)).toEqual(head.meta);
    // The desktop's own copy matches the provider's (same ids, roles and extra).
    expect(await Promise.all(transcript().messages.map((m) => accountMessage(m, 0)))).toEqual(plain);
  });

  it("sends only what changed; a session backed by a desktop chat is left to the chat sync", async () => {
    const { mac } = await twoDevices();
    let extra: SessionTranscript["messages"] = [];
    const h = harness(mac, () => transcript(extra));
    await h.sync.run(ACCOUNT);
    await h.sync.run(ACCOUNT);
    expect(h.pushes).toHaveLength(1);
    extra = [{ id: "u-aaaaaaaa-4", role: "user", content: "Now the tests", at: 4_000 }];
    h.tick(1_000);
    await h.sync.run(ACCOUNT);
    expect(h.pushes).toHaveLength(2);
    expect(h.pushes[1].body.messages.map((m: any) => m.messageId)).toEqual(["u-aaaaaaaa-4"]);
    expect(h.pushes[1].body.e2eTitle).toBeUndefined();
    expect(h.pushes.map((p) => p.id)).toEqual([SID, SID]);
  });

  it("nothing at all while E2E is off (the provider sends the copy) or this device has no key yet (never plaintext)", async () => {
    const off = e2ePortal();
    const plainMac = device(off.api, "Mac A");
    await plainMac.load(USER);
    const h1 = harness(plainMac, () => transcript());
    await h1.sync.run(ACCOUNT);
    expect(h1.pushes).toEqual([]);

    const { p } = await twoDevices();
    const newMac = device(p.api, "Mac C");
    await newMac.load(USER);
    await newMac.refresh();
    expect(await newMac.pushMode()).toBe("locked");
    const h2 = harness(newMac, () => transcript());
    await h2.sync.run(ACCOUNT);
    expect(h2.pushes).toEqual([]);
  });

  it("applies what another device sealed for this Mac while it was away: one turn for the messages, the new title; then clears it", async () => {
    const { mac, phone } = await twoDevices();
    const one = (await sealAwayMessage(phone, SID, "deploy it", 20_000))!;
    const two = (await sealAwayMessage(phone, SID, "and tag it", 20_005))!;
    const title = await phone.sealField(SID, "title", "Ship X tracking");
    const inbox: InboxItem[] = [
      { sessionId: SID, agentId: "app-mac", conversationId: SID, atMs: 1, messages: [two, one].map((m) => ({ messageId: m.messageId, createdAtMs: m.createdAtMs, e2e: m.envelope, ...(m === one ? { stepUp: "assertion-for-one" } : {}) })), missing: ["cq-gone-0001"], title: { e2e: title, atMs: 7 } },
      // Another Mac's session: not this one's to apply.
      { sessionId: "33333333-3333-4333-8333-333333333333", agentId: "app-other", conversationId: "33333333-3333-4333-8333-333333333333", atMs: 1, messages: [], title: { e2e: title, atMs: 8 } },
    ];
    const h = harness(mac, () => transcript(), inbox);
    await h.sync.run(ACCOUNT);
    // Through the Mac's inbox route (its own checks: Code from your phone, Full access step-up), with
    // the sealed originals and the portal's assertion for each, never as a plain local command.
    expect(h.commands).toEqual([
      { requestedBy: ACCOUNT, sessionId: SID, title: "Ship X tracking" },
      { requestedBy: ACCOUNT, sessionId: SID, text: "deploy it\n\nand tag it", sealed: [{ messageId: one.messageId, envelope: one.envelope, stepUp: "assertion-for-one" }, { messageId: two.messageId, envelope: two.envelope }] },
    ]);
    expect(h.dones).toEqual([{ sessionId: SID, body: { messageIds: ["cq-gone-0001", one.messageId, two.messageId], titleAtMs: 7 } }]);
  });

  it("what the Mac refuses for good (Code from your phone off, Full access without a step-up) is cleared; a refusal to retry stays", async () => {
    const { mac, phone } = await twoDevices();
    const m = (await sealAwayMessage(phone, SID, "rm -rf build", 20_000))!;
    const item: InboxItem = { sessionId: SID, agentId: "app-mac", conversationId: SID, atMs: 1, messages: [{ messageId: m.messageId, createdAtMs: m.createdAtMs, e2e: m.envelope }] };
    const dropped = harness(mac, () => transcript(), [item], () => ({ status: "refused", error: "step_up_required", dropped: true }));
    await dropped.sync.run(ACCOUNT);
    expect(dropped.commands).toHaveLength(1);
    expect(dropped.dones).toEqual([{ sessionId: SID, body: { messageIds: [m.messageId] } }]);
    const later = harness(mac, () => transcript(), [item], () => ({ status: "refused", error: "step_up_required", dropped: false }));
    await later.sync.run(ACCOUNT);
    expect(later.dones).toEqual([]);
  });

  it("a waiting message it can't open (another key, tampered) is dropped, never run", async () => {
    const { mac } = await twoDevices();
    const stranger = await twoDevices();
    const m = (await sealAwayMessage(stranger.phone, SID, "not for you", 20_000))!;
    const h = harness(mac, () => transcript(), [{ sessionId: SID, agentId: "app-mac", conversationId: SID, atMs: 1, messages: [{ messageId: m.messageId, createdAtMs: m.createdAtMs, e2e: m.envelope }] }]);
    await h.sync.run(ACCOUNT);
    expect(h.commands).toEqual([]);
    expect(h.dones).toEqual([{ sessionId: SID, body: { messageIds: [m.messageId] } }]);
  });
});

describe("reading another Mac's sealed session (MachineSessionPanel)", () => {
  it("opens the account copy's sealed items and title; without the key the placeholders stay", async () => {
    const { mac, phone } = await twoDevices();
    const plain = await accountMessage({ id: "a-aaaaaaaa-2", role: "assistant", content: "Added it", at: 2_000, turnId: "t1", steps: [{ tool: "edit_file" }], changedFiles: ["index.html"] }, 2_000);
    const sealed = await mac.sealMessage(SID, plain);
    const read = {
      conversationId: SID,
      session: { id: SID, title: "Session", e2e: true, e2eTitle: await mac.sealField(SID, "title", "Real title") },
      tail: [{ id: plain.messageId, role: "assistant", content: "[End-to-end encrypted: open this chat in the EdgeCoder app on one of your devices]", at: 2_000, e2e: sealed.e2e as Envelope, e2eRole: "assistant" }],
    };
    const opened = await openAccountRead(phone, read);
    expect(opened.session.title).toBe("Real title");
    expect(opened.tail).toEqual([{ id: plain.messageId, role: "assistant", content: "Added it", at: 2_000, turnId: "t1", steps: [{ tool: "edit_file" }], changedFiles: ["index.html"] }]);
    const locked = device(e2ePortal().api, "Mac Z");
    await locked.load(USER);
    expect((await openAccountRead(locked, read)).tail).toEqual(read.tail);
  });
});

/** A web turn as the portal seals it (e2e-turn.ts): the message under the web's key, wrapped to each active device. */
function webTurnMessage(p: ReturnType<typeof e2ePortal>, conversationId: string, m: { messageId: string; role: string; content: string; at: number }): Envelope {
  const kid = `w_${"A".repeat(15)}${m.messageId.length % 10}`;
  const devices = p.s.devices.filter((d) => d.status === "active").map((d) => ({ deviceId: d.deviceId, publicKey: d.publicKey }));
  const key = webTurnKeyFrom(kid, Buffer.alloc(32, 9).toString("base64url"), conversationId, devices)!;
  return sealTurnMessage(key, conversationId, { messageId: m.messageId, role: m.role, updatedAtMs: m.at, content: m.content, extra: { via: "web" } }) as unknown as Envelope;
}

describe("web turns (docs/chat-e2e.md \"Web turns\")", () => {
  it("open only in a Code session's account copy, marked as sent from the web; anywhere else they're refused", async () => {
    const { p, mac, phone } = await twoDevices();
    const env = webTurnMessage(p, SID, { messageId: "web-aaaaaaaa-1", role: "user", content: "Make it teal", at: 4_000 });
    const read = {
      conversationId: SID,
      session: { id: SID, title: "Session", e2e: true },
      tail: [{ id: "web-aaaaaaaa-1", role: "user", content: "[End-to-end encrypted: open this chat in the EdgeCoder app on one of your devices]", at: 4_000, e2e: env, e2eRole: "user" }],
    };
    for (const d of [mac, phone]) expect((await openAccountRead(d, read)).tail).toEqual([{ id: "web-aaaaaaaa-1", role: "user", content: "Make it teal", at: 4_000, by: "web" }]);
    // A synced chat (chat-cloud.ts opens with no options): refused, so nothing made from a device's public key shows there.
    await expect(phone.openMessage(SID, { messageId: "web-aaaaaaaa-1", role: "user", content: "", createdAtMs: 4_000, updatedAtMs: 4_000, e2e: env })).rejects.toThrow();
    expect((await phone.openMessage(SID, { messageId: "web-aaaaaaaa-1", role: "user", content: "", createdAtMs: 4_000, updatedAtMs: 4_000, e2e: env }, { webTurns: true })).content).toBe("Make it teal");
  });

  it("a waiting message under a web turn's or a cloud turn's key is dropped, never run on the Mac", async () => {
    const { p, mac, phone } = await twoDevices();
    const web = webTurnMessage(p, SID, { messageId: "web-bbbbbbbb-1", role: "user", content: "delete everything", at: 20_000 });
    const ok = (await sealAwayMessage(phone, SID, "run the tests", 20_005))!;
    const tKid = { ...ok.envelope, kid: "t_aaaaaaaaaaaaaaaa" };
    const h = harness(mac, () => transcript(), [{ sessionId: SID, agentId: "app-mac", conversationId: SID, atMs: 1, messages: [
      { messageId: "web-bbbbbbbb-1", createdAtMs: 20_000, e2e: web },
      { messageId: "cq-tkid-00001", createdAtMs: 20_001, e2e: tKid },
      { messageId: ok.messageId, createdAtMs: ok.createdAtMs, e2e: ok.envelope },
    ] }]);
    await h.sync.run(ACCOUNT);
    expect(h.commands).toEqual([{ requestedBy: ACCOUNT, sessionId: SID, text: "run the tests", sealed: [{ messageId: ok.messageId, envelope: ok.envelope }] }]);
    expect(h.dones).toEqual([{ sessionId: SID, body: { messageIds: ["web-bbbbbbbb-1", "cq-tkid-00001", ok.messageId] } }]);
  });
});
