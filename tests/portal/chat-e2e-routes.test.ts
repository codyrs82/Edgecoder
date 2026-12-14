import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerChatE2ERoutes } from "../../src/portal/routes/chat-e2e.js";
import { registerConversationRoutes } from "../../src/portal/routes/conversations.js";
import { CHAT_E2E_MESSAGE_MAX_CHARS } from "../../src/portal/chat-e2e.js";

// End-to-end encrypted chat sync (docs/chat-e2e.md), the portal's routes: shapes are checked, the
// setting is enforced on sync, and envelopes reach the store exactly as sent (never opened).

const CONV = "0b6f6c2e-6a1e-4d55-9b1e-1f7f0f9c0a11";
const b64 = (n: number, ch = "A") => ch.repeat(n);
const env = (extra: Record<string, unknown> = {}) => ({ v: 1, kid: "k_abcdefghijkl", t: 2, n: b64(16), c: b64(40, "Q"), ...extra });
const field = () => ({ v: 1, kid: "k_abcdefghijkl", n: b64(16), c: b64(40, "Q") });
const encMsg = (id: string) => ({ messageId: id, role: "assistant" as const, content: "", createdAtMs: 1, updatedAtMs: 2, e2e: env() });
const plainMsg = (id: string) => ({ messageId: id, role: "assistant" as const, content: "hi", createdAtMs: 1, updatedAtMs: 2 });

function app(opts: { e2eOn?: boolean; userId?: string | null } = {}) {
  const userId = opts.userId === undefined ? "u1" : opts.userId;
  const conversationSync = {
    sync: vi.fn(async (input: { messages: Array<{ messageId: string }> }) => ({ ok: true as const, created: true, applied: input.messages.map((m) => m.messageId), skipped: [], updatedAtMs: 9 })),
    index: vi.fn(), pull: vi.fn(),
  };
  const chatE2E = {
    isEnabled: vi.fn(async () => opts.e2eOn === true),
    status: vi.fn(async () => ({ chatE2E: true })),
    setEnabled: vi.fn(async (_u: string, on: boolean) => (on && !opts.e2eOn ? { ok: false as const, error: "no_key" as const } : { ok: true as const })),
    registerDevice: vi.fn(async () => ({ ok: true as const })),
    putKey: vi.fn(async () => ({ ok: true as const })),
    approve: vi.fn(async () => ({ ok: false as const, error: "unknown_device" as const })),
    recovery: vi.fn(async () => []),
    revokeDevice: vi.fn(async () => true),
    putKem: vi.fn(async () => ({ ok: true as const })),
  };
  const isE2EConversation = vi.fn(async () => true);
  const store = { conversationSync, chatE2E, isE2EConversation, getConversationOwner: vi.fn(async () => "u1"), renameConversation: vi.fn() };
  const a = Fastify();
  const getCurrentUser = async () => (userId ? { userId } : null);
  registerConversationRoutes(a, { store: store as never, getCurrentUser });
  registerChatE2ERoutes(a, { store: store as never, getCurrentUser });
  return { a, conversationSync, chatE2E, store };
}

describe("sync with E2E envelopes", () => {
  it("stores envelopes exactly as sent (the portal never needs the plaintext)", async () => {
    const { a, conversationSync } = app({ e2eOn: true });
    const body = { source: "editor", e2eTitle: field(), e2eMeta: field(), messages: [encMsg("m1aaaaaa")] };
    const res = await a.inject({ method: "PUT", url: `/portal/api/conversations/${CONV}/sync`, payload: body });
    expect(res.statusCode).toBe(200);
    const got = conversationSync.sync.mock.calls[0][0] as Record<string, unknown>;
    expect(got).toMatchObject({ e2eTitle: field(), e2eMeta: field(), messages: [encMsg("m1aaaaaa")] });
    expect(got.title).toBeUndefined();
    expect(got.meta).toBeUndefined();
  });

  it("with the setting on, plaintext content, title or meta is refused (409 e2e_required)", async () => {
    const { a, conversationSync } = app({ e2eOn: true });
    const put = (payload: unknown) => a.inject({ method: "PUT", url: `/portal/api/conversations/${CONV}/sync`, payload: payload as object });
    expect((await put({ source: "chat", messages: [plainMsg("m1aaaaaa")] })).json()).toEqual({ error: "e2e_required" });
    expect((await put({ source: "chat", title: "Plain title", messages: [encMsg("m1aaaaaa")] })).statusCode).toBe(409);
    expect((await put({ source: "chat", meta: { projectRoot: "/p" }, messages: [] })).statusCode).toBe(409);
    expect(conversationSync.sync).not.toHaveBeenCalled();
  });

  it("a Code session's sealed account copy: accepted and listed as a session (codeSession); its plaintext copy refused", async () => {
    const { a, conversationSync } = app({ e2eOn: true });
    const put = (payload: unknown) => a.inject({ method: "PUT", url: `/portal/api/conversations/${CONV}/sync`, payload: payload as object });
    const sealed = await put({ source: "editor", codeSession: true, e2eTitle: field(), e2eMeta: field(), createdAtMs: 1, messages: [encMsg("m1aaaaaa")] });
    expect(sealed.statusCode).toBe(200);
    expect(conversationSync.sync.mock.calls[0][0]).toMatchObject({ codeSession: true, e2eTitle: field(), e2eMeta: field() });
    // The provider's plain copy (meta.codeSession) for an E2E account: refused, nothing stored.
    expect((await put({ source: "editor", title: "Fix the tests", meta: { codeSession: { sessionId: CONV } }, messages: [plainMsg("m2aaaaaa")] })).json()).toEqual({ error: "e2e_required" });
    expect(conversationSync.sync).toHaveBeenCalledTimes(1);
    expect((await put({ source: "editor", codeSession: "yes", messages: [] })).statusCode).toBe(400);
  });

  it("with the setting off, plain sync is unchanged and envelopes are accepted too", async () => {
    const { a } = app({ e2eOn: false });
    const put = (payload: unknown) => a.inject({ method: "PUT", url: `/portal/api/conversations/${CONV}/sync`, payload: payload as object });
    expect((await put({ source: "chat", title: "t", messages: [plainMsg("m1aaaaaa")] })).statusCode).toBe(200);
    expect((await put({ source: "chat", messages: [encMsg("m2aaaaaa")] })).statusCode).toBe(200);
  });

  it("an envelope can't come with plaintext beside it, and must be well formed", async () => {
    const { a, conversationSync } = app({ e2eOn: true });
    const put = (payload: unknown) => a.inject({ method: "PUT", url: `/portal/api/conversations/${CONV}/sync`, payload: payload as object });
    expect((await put({ source: "chat", messages: [{ ...encMsg("m1aaaaaa"), content: "leak" }] })).statusCode).toBe(400);
    expect((await put({ source: "chat", messages: [{ ...encMsg("m1aaaaaa"), extra: { toolEvents: [] } }] })).statusCode).toBe(400);
    expect((await put({ source: "chat", title: "t", e2eTitle: field(), messages: [] })).statusCode).toBe(400);
    expect((await put({ source: "chat", messages: [{ ...encMsg("m1aaaaaa"), e2e: env({ v: 2 }) }] })).statusCode).toBe(400);
    expect((await put({ source: "chat", messages: [{ ...encMsg("m1aaaaaa"), e2e: env({ n: "short" }) }] })).statusCode).toBe(400);
    expect((await put({ source: "chat", messages: [{ ...encMsg("m1aaaaaa"), e2e: env({ c: "not base64!" }) }] })).statusCode).toBe(400);
    expect((await put({ source: "chat", messages: [{ ...encMsg("m1aaaaaa"), e2e: env({ extraField: 1 }) }] })).statusCode).toBe(400);
    expect((await put({ source: "chat", messages: [{ ...encMsg("m1aaaaaa"), e2e: env({ c: b64(CHAT_E2E_MESSAGE_MAX_CHARS + 1) }) }] })).statusCode).toBe(413);
    expect(conversationSync.sync).not.toHaveBeenCalled();
  });

  it("a web turn's envelope (`pw` wraps, a `w_` key id) is never taken from a client: only the portal seals those", async () => {
    const { a, conversationSync } = app({ e2eOn: true });
    const put = (payload: unknown) => a.inject({ method: "PUT", url: `/portal/api/conversations/${CONV}/sync`, payload: payload as object });
    const pw = { d_desktop0001: { epk: "B".repeat(87), n: "C".repeat(16), c: "D".repeat(64) } };
    expect((await put({ source: "chat", messages: [{ ...encMsg("m1aaaaaa"), role: "user", e2e: env({ kid: "w_aaaaaaaaaaaaaaaa", pw }) }] })).statusCode).toBe(400);
    expect((await put({ source: "editor", codeSession: true, messages: [{ ...encMsg("m1aaaaaa"), e2e: env({ kid: "w_aaaaaaaaaaaaaaaa" }) }] })).statusCode).toBe(400);
    expect((await put({ source: "chat", messages: [{ ...encMsg("m1aaaaaa"), e2e: env({ pw }) }] })).statusCode).toBe(400);
    expect(conversationSync.sync).not.toHaveBeenCalled();
  });

  it("the web app can't rename an E2E chat (its real title is encrypted)", async () => {
    const { a, store } = app();
    const res = await a.inject({ method: "PATCH", url: `/portal/api/conversations/${CONV}`, payload: { title: "x" } });
    expect(res.statusCode).toBe(409);
    expect(store.renameConversation).not.toHaveBeenCalled();
  });
});

describe("/me/chat-e2e", () => {
  const P256 = "B" + "A".repeat(86);
  const MAC = "A".repeat(43);
  const wrap = { v: 1, kid: "k_abcdefghijkl", epk: P256, n: b64(16), c: b64(64) };

  it("signed in only", async () => {
    const { a, chatE2E } = app({ userId: null });
    expect((await a.inject({ method: "GET", url: "/me/chat-e2e" })).statusCode).toBe(401);
    expect((await a.inject({ method: "POST", url: "/me/chat-e2e/keys", payload: {} })).statusCode).toBe(401);
    expect(chatE2E.status).not.toHaveBeenCalled();
  });

  it("status for the caller's account and device", async () => {
    const { a, chatE2E } = app();
    const res = await a.inject({ method: "GET", url: "/me/chat-e2e?deviceId=d_device0001" });
    expect(res.statusCode).toBe(200);
    expect(chatE2E.status).toHaveBeenCalledWith("u1", "d_device0001");
    expect((await a.inject({ method: "GET", url: "/me/chat-e2e?deviceId=bad id" })).statusCode).toBe(400);
  });

  it("turning on needs a key; off carries the device's proof", async () => {
    const { a, chatE2E } = app();
    expect((await a.inject({ method: "PUT", url: "/me/chat-e2e", payload: { chatE2E: true } })).json()).toEqual({ error: "no_key" });
    expect((await a.inject({ method: "PUT", url: "/me/chat-e2e", payload: { chatE2E: false, offProof: MAC } })).statusCode).toBe(200);
    expect(chatE2E.setEnabled).toHaveBeenLastCalledWith("u1", false, MAC);
    expect((await a.inject({ method: "PUT", url: "/me/chat-e2e", payload: { chatE2E: false, offProof: "short" } })).statusCode).toBe(400);
  });

  it("registers devices and keys with well-formed key material only", async () => {
    const { a, chatE2E } = app();
    expect((await a.inject({ method: "POST", url: "/me/chat-e2e/devices", payload: { deviceId: "d_device0001", publicKey: P256, label: "Mac" } })).statusCode).toBe(200);
    expect((await a.inject({ method: "POST", url: "/me/chat-e2e/devices", payload: { deviceId: "d_device0001", publicKey: "x", label: "Mac" } })).statusCode).toBe(400);
    const key = { keyId: "k_abcdefghijkl", commit: MAC, wraps: [{ deviceId: "d_device0001", wrapped: wrap }], certs: [{ deviceId: "d_device0001", cert: MAC }], recovery: [{ keyId: "k_abcdefghijkl", wrapped: { v: 1, kid: "k_abcdefghijkl", n: b64(16), c: b64(64) } }] };
    expect((await a.inject({ method: "POST", url: "/me/chat-e2e/keys", payload: key })).statusCode).toBe(200);
    expect(chatE2E.putKey).toHaveBeenCalledWith("u1", key);
    // A raw key where a wrapped one belongs (wrong length) is refused.
    expect((await a.inject({ method: "POST", url: "/me/chat-e2e/keys", payload: { ...key, wraps: [{ deviceId: "d_device0001", wrapped: { ...wrap, c: b64(43) } }] } })).statusCode).toBe(400);
  });

  it("approving an unknown device is 404; revoking works", async () => {
    const { a } = app();
    const res = await a.inject({ method: "POST", url: "/me/chat-e2e/devices/d_device0002/approve", payload: { wraps: [{ keyId: "k_abcdefghijkl", wrapped: wrap }], cert: MAC, certKeyId: "k_abcdefghijkl" } });
    expect(res.statusCode).toBe(404);
    expect((await a.inject({ method: "DELETE", url: "/me/chat-e2e/devices/d_device0002" })).statusCode).toBe(200);
  });
});

describe("/me/chat-e2e post-quantum (v2) wraps and ML-KEM keys", () => {
  const P256 = "B" + "A".repeat(86);
  const MAC = "A".repeat(43);
  const v1 = { v: 1, kid: "k_abcdefghijkl", epk: P256, n: b64(16), c: b64(64) };
  const v2 = { v: 2, kid: "k_abcdefghijkl", epk: P256, kct: b64(1451), n: b64(16), c: b64(64) };
  const key = (wrapped: unknown) => ({ keyId: "k_abcdefghijkl", commit: MAC, wraps: [{ deviceId: "d_device0001", wrapped }], certs: [{ deviceId: "d_device0001", cert: MAC }], recovery: [{ keyId: "k_abcdefghijkl", wrapped: { v: 1, kid: "k_abcdefghijkl", n: b64(16), c: b64(64) } }] });

  it("accepts v1 and v2 device wraps (stored as sent), and refuses malformed v2 ones", async () => {
    const { a, chatE2E } = app();
    const post = (wrapped: unknown) => a.inject({ method: "POST", url: "/me/chat-e2e/keys", payload: key(wrapped) });
    expect((await post(v1)).statusCode).toBe(200);
    expect((await post(v2)).statusCode).toBe(200);
    expect((chatE2E.putKey.mock.calls[1] as unknown[])[1]).toMatchObject({ wraps: [{ wrapped: v2 }] });
    expect((await post({ ...v2, kct: b64(1450) })).statusCode).toBe(400);
    expect((await post({ ...v1, kct: b64(1451) })).statusCode).toBe(400); // v1 has no KEM ciphertext
    expect((await post({ ...v2, kct: undefined })).statusCode).toBe(400);
    expect((await post({ ...v2, v: 3 })).statusCode).toBe(400);
    const approve = await a.inject({ method: "POST", url: "/me/chat-e2e/devices/d_device0002/approve", payload: { wraps: [{ keyId: "k_abcdefghijkl", wrapped: v2 }], cert: MAC, certKeyId: "k_abcdefghijkl" } });
    expect(approve.statusCode).toBe(404); // the mock's unknown_device: the shape passed
  });

  it("a device publishes its ML-KEM-768 key with a certificate; malformed ones are refused", async () => {
    const { a, chatE2E } = app();
    const put = (payload: unknown, id = "d_device0001") => a.inject({ method: "PUT", url: `/me/chat-e2e/devices/${id}/kem`, payload: payload as object });
    const body = { kemPublicKey: b64(1579), kemCert: MAC, kemCertKeyId: "k_abcdefghijkl" };
    expect((await put(body)).statusCode).toBe(200);
    expect(chatE2E.putKem).toHaveBeenCalledWith("u1", "d_device0001", body);
    expect((await put({ ...body, kemPublicKey: b64(1578) })).statusCode).toBe(400);
    expect((await put({ ...body, kemCert: "short" })).statusCode).toBe(400);
    expect((await put({ kemPublicKey: b64(1579) })).statusCode).toBe(400);
    expect((await put(body, "bad id")).statusCode).toBe(400);
    chatE2E.putKem.mockResolvedValueOnce({ ok: false, error: "unknown_device" } as never);
    expect((await put(body)).statusCode).toBe(404);
  });
});
