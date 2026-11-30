import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerChatE2ERoutes } from "../../src/portal/routes/chat-e2e.js";
import { CHAT_E2E_MAX_PASSKEYS, ChatE2EStore } from "../../src/portal/chat-e2e.js";

// Passkey recovery for end-to-end encrypted chats (docs/chat-e2e.md, "Recovery"): the iPhone wraps
// the chat key under a passkey's PRF output; the portal stores the wrap, the credential id and the
// salt in the existing wraps table (recipient `passkey:<credential id>`) and can't open any of it.

const KID = "k_abcdefghijkl";
const KID2 = "k_bcdefghijklm";
const CID = "Q".repeat(27); // a 20-byte credential id, base64url
const CID2 = "R".repeat(27);
const SALT = "S".repeat(43);
const pw = (over: Record<string, unknown> = {}) => ({ v: 1, kid: KID, cid: CID, s: SALT, n: "N".repeat(16), c: "C".repeat(64), ...over });

function app(opts: { userId?: string | null } = {}) {
  const userId = opts.userId === undefined ? "u1" : opts.userId;
  const chatE2E = {
    passkeys: vi.fn(async () => [{ credentialId: CID, salt: SALT, createdAtMs: 1, wraps: [{ keyId: KID, wrapped: pw() }] }]),
    putPasskey: vi.fn(async () => ({ ok: true as const })),
    removePasskey: vi.fn(async (_u: string, cid: string) => cid === CID),
  };
  const a = Fastify();
  registerChatE2ERoutes(a, { store: { chatE2E } as never, getCurrentUser: async () => (userId ? { userId } : null) });
  return { a, chatE2E };
}

describe("/me/chat-e2e/passkeys routes", () => {
  it("signed in only", async () => {
    const { a, chatE2E } = app({ userId: null });
    expect((await a.inject({ method: "GET", url: "/me/chat-e2e/passkeys" })).statusCode).toBe(401);
    expect((await a.inject({ method: "PUT", url: `/me/chat-e2e/passkeys/${CID}`, payload: { wraps: [{ keyId: KID, wrapped: pw() }] } })).statusCode).toBe(401);
    expect((await a.inject({ method: "DELETE", url: `/me/chat-e2e/passkeys/${CID}` })).statusCode).toBe(401);
    expect(chatE2E.putPasskey).not.toHaveBeenCalled();
  });

  it("lists the caller's passkeys with their salts and wraps", async () => {
    const { a, chatE2E } = app();
    const res = await a.inject({ method: "GET", url: "/me/chat-e2e/passkeys" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ passkeys: [{ credentialId: CID, salt: SALT, createdAtMs: 1, wraps: [{ keyId: KID, wrapped: pw() }] }] });
    expect(chatE2E.passkeys).toHaveBeenCalledWith("u1");
  });

  it("stores a well-formed wrap exactly as sent", async () => {
    const { a, chatE2E } = app();
    const body = { wraps: [{ keyId: KID, wrapped: pw() }] };
    expect((await a.inject({ method: "PUT", url: `/me/chat-e2e/passkeys/${CID}`, payload: body })).statusCode).toBe(200);
    expect(chatE2E.putPasskey).toHaveBeenCalledWith("u1", CID, body);
  });

  it("refuses malformed key material, credential ids and extra fields", async () => {
    const { a, chatE2E } = app();
    const put = (cid: string, wrapped: unknown) => a.inject({ method: "PUT", url: `/me/chat-e2e/passkeys/${cid}`, payload: { wraps: [{ keyId: KID, wrapped }] } });
    expect((await put("short", pw())).statusCode).toBe(400);
    expect((await put("bad%20id".padEnd(30, "x"), pw())).statusCode).toBe(400);
    expect((await put(CID, pw({ s: "S".repeat(42) }))).statusCode).toBe(400); // salt isn't 32 bytes
    expect((await put(CID, pw({ c: "C".repeat(43) }))).statusCode).toBe(400); // not a wrapped 32-byte key
    expect((await put(CID, pw({ n: "short" }))).statusCode).toBe(400);
    expect((await put(CID, pw({ v: 2 }))).statusCode).toBe(400);
    expect((await put(CID, pw({ prf: "A".repeat(43) }))).statusCode).toBe(400); // never the PRF output itself
    expect((await a.inject({ method: "PUT", url: `/me/chat-e2e/passkeys/${CID}`, payload: { wraps: [] } })).statusCode).toBe(400);
    expect(chatE2E.putPasskey).not.toHaveBeenCalled();
  });

  it("removes one passkey; an unknown one is 404", async () => {
    const { a, chatE2E } = app();
    expect((await a.inject({ method: "DELETE", url: `/me/chat-e2e/passkeys/${CID}` })).statusCode).toBe(200);
    expect((await a.inject({ method: "DELETE", url: `/me/chat-e2e/passkeys/${CID2}` })).statusCode).toBe(404);
    expect(chatE2E.removePasskey).toHaveBeenCalledWith("u1", CID);
  });

  it("lists the account's own sign-in passkeys, and sets up recovery only for one of them", async () => {
    const chatE2E = { putPasskey: vi.fn(async () => ({ ok: true as const })) };
    const listPasskeysByUserId = vi.fn(async (u: string) => (u === "u1" ? [{ credentialId: CID }] : [{ credentialId: CID2 }]));
    const a = Fastify();
    registerChatE2ERoutes(a, { store: { chatE2E, listPasskeysByUserId } as never, getCurrentUser: async () => ({ userId: "u1" }) });
    const list = await a.inject({ method: "GET", url: "/me/chat-e2e/account-passkeys" });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ credentialIds: [CID] });
    expect(listPasskeysByUserId).toHaveBeenCalledWith("u1");
    // Another account's passkey (on the same phone): refused, nothing stored.
    const other = await a.inject({ method: "PUT", url: `/me/chat-e2e/passkeys/${CID2}`, payload: { wraps: [{ keyId: KID, wrapped: pw({ cid: CID2 }) }] } });
    expect(other.statusCode).toBe(409);
    expect(other.json()).toEqual({ error: "not_account_passkey" });
    expect(chatE2E.putPasskey).not.toHaveBeenCalled();
    expect((await a.inject({ method: "PUT", url: `/me/chat-e2e/passkeys/${CID}`, payload: { wraps: [{ keyId: KID, wrapped: pw() }] } })).statusCode).toBe(200);
    expect(chatE2E.putPasskey).toHaveBeenCalledTimes(1);
  });

  it("account-passkeys is signed in only", async () => {
    const { a } = app({ userId: null });
    expect((await a.inject({ method: "GET", url: "/me/chat-e2e/account-passkeys" })).statusCode).toBe(401);
  });

  it("store refusals map to status codes", async () => {
    const { a, chatE2E } = app();
    const put = () => a.inject({ method: "PUT", url: `/me/chat-e2e/passkeys/${CID}`, payload: { wraps: [{ keyId: KID, wrapped: pw() }] } });
    chatE2E.putPasskey.mockResolvedValueOnce({ ok: false, error: "unknown_key" } as never);
    expect((await put()).statusCode).toBe(409);
    chatE2E.putPasskey.mockResolvedValueOnce({ ok: false, error: "too_many_passkeys" } as never);
    expect((await put()).statusCode).toBe(413);
    chatE2E.putPasskey.mockResolvedValueOnce({ ok: false, error: "bad_passkey_wrap" } as never);
    expect((await put()).statusCode).toBe(400);
  });
});

// The store's passkey logic against a tiny in-memory stand-in for the queries it makes.
function memoryPool(keys: string[]) {
  const wraps: Array<{ user_id: string; key_id: string; recipient: string; wrapped: string; created_at_ms: number }> = [];
  const query = async (sql: string, params: unknown[] = []) => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (s.startsWith("BEGIN") || s.startsWith("COMMIT") || s.startsWith("ROLLBACK") || s.includes("FOR UPDATE")) return { rows: [], rowCount: 0 };
    if (s.startsWith("SELECT key_id FROM portal_chat_e2e_keys")) return { rows: keys.map((key_id) => ({ key_id })), rowCount: keys.length };
    if (s.startsWith("SELECT COUNT(DISTINCT recipient)")) {
      const n = new Set(wraps.filter((w) => w.user_id === params[0] && w.recipient.startsWith("passkey:") && w.recipient !== params[1]).map((w) => w.recipient)).size;
      return { rows: [{ n }], rowCount: 1 };
    }
    if (s.startsWith("DELETE FROM portal_chat_e2e_wraps")) {
      let n = 0;
      for (let i = wraps.length - 1; i >= 0; i--) if (wraps[i].user_id === params[0] && wraps[i].recipient === params[1]) { wraps.splice(i, 1); n++; }
      return { rows: [], rowCount: n };
    }
    if (s.startsWith("INSERT INTO portal_chat_e2e_wraps")) {
      const [user_id, key_id, recipient, wrapped, created_at_ms] = params as [string, string, string, string, number];
      const i = wraps.findIndex((w) => w.user_id === user_id && w.key_id === key_id && w.recipient === recipient);
      if (i >= 0) wraps.splice(i, 1);
      wraps.push({ user_id, key_id, recipient, wrapped, created_at_ms });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("SELECT key_id, recipient, wrapped, created_at_ms FROM portal_chat_e2e_wraps")) {
      const rows = wraps.filter((w) => w.user_id === params[0] && w.recipient.startsWith("passkey:")).sort((x, y) => (x.recipient + x.key_id).localeCompare(y.recipient + y.key_id));
      return { rows, rowCount: rows.length };
    }
    throw new Error(`unexpected query: ${s}`);
  };
  const pool = { query, connect: async () => ({ query, release: () => undefined }) };
  return { pool, wraps };
}

describe("ChatE2EStore passkeys", () => {
  it("one passkey's wraps replace its old ones; others are kept; the list groups them by passkey", async () => {
    const { pool, wraps } = memoryPool([KID, KID2]);
    const s = new ChatE2EStore(pool as never);
    expect(await s.putPasskey("u1", CID, { wraps: [{ keyId: KID, wrapped: pw() as never }] }, 10)).toEqual({ ok: true });
    expect(await s.putPasskey("u1", CID2, { wraps: [{ keyId: KID, wrapped: pw({ cid: CID2 }) as never }] }, 11)).toEqual({ ok: true });
    // Updated after a rotation: both keys, a fresh salt.
    const salt2 = "T".repeat(43);
    expect(await s.putPasskey("u1", CID, { wraps: [KID, KID2].map((k) => ({ keyId: k, wrapped: pw({ kid: k, s: salt2 }) as never })) }, 12)).toEqual({ ok: true });
    expect(wraps.map((w) => w.recipient).sort()).toEqual([`passkey:${CID}`, `passkey:${CID}`, `passkey:${CID2}`]);
    const list = await s.passkeys("u1");
    expect(list.map((p) => ({ cid: p.credentialId, salt: p.salt, keys: p.wraps.map((w) => w.keyId) }))).toEqual([
      { cid: CID, salt: salt2, keys: [KID, KID2] },
      { cid: CID2, salt: SALT, keys: [KID] },
    ]);
    expect(await s.passkeys("u2")).toEqual([]);
    expect(await s.removePasskey("u1", CID2)).toBe(true);
    expect(await s.removePasskey("u1", CID2)).toBe(false);
    expect((await s.passkeys("u1")).map((p) => p.credentialId)).toEqual([CID]);
  });

  it("refuses wraps for another passkey, mixed salts, repeated or unknown keys, and too many passkeys", async () => {
    const { pool } = memoryPool([KID, KID2]);
    const s = new ChatE2EStore(pool as never);
    expect(await s.putPasskey("u1", CID, { wraps: [{ keyId: KID, wrapped: pw({ cid: CID2 }) as never }] })).toEqual({ ok: false, error: "bad_passkey_wrap" });
    expect(await s.putPasskey("u1", CID, { wraps: [{ keyId: KID, wrapped: pw() as never }, { keyId: KID2, wrapped: pw({ kid: KID2, s: "T".repeat(43) }) as never }] })).toEqual({ ok: false, error: "bad_passkey_wrap" });
    expect(await s.putPasskey("u1", CID, { wraps: [{ keyId: KID, wrapped: pw() as never }, { keyId: KID, wrapped: pw() as never }] })).toEqual({ ok: false, error: "bad_passkey_wrap" });
    expect(await s.putPasskey("u1", CID, { wraps: [{ keyId: KID2, wrapped: pw() as never }] })).toEqual({ ok: false, error: "bad_passkey_wrap" }); // kid ≠ keyId
    expect(await s.putPasskey("u1", CID, { wraps: [{ keyId: "k_notakey00001", wrapped: pw({ kid: "k_notakey00001" }) as never }] })).toEqual({ ok: false, error: "unknown_key" });
    for (let i = 0; i < CHAT_E2E_MAX_PASSKEYS; i++) {
      const cid = `P${i}`.padEnd(27, "x");
      expect(await s.putPasskey("u1", cid, { wraps: [{ keyId: KID, wrapped: pw({ cid }) as never }] })).toEqual({ ok: true });
    }
    expect(await s.putPasskey("u1", CID, { wraps: [{ keyId: KID, wrapped: pw() as never }] })).toEqual({ ok: false, error: "too_many_passkeys" });
    // Updating one that exists is still allowed at the limit.
    expect(await s.putPasskey("u1", "P0".padEnd(27, "x"), { wraps: [{ keyId: KID, wrapped: pw({ cid: "P0".padEnd(27, "x") }) as never }] })).toEqual({ ok: true });
  });
});
