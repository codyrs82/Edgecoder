import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChatCipher } from "../../src/portal/chat-crypto.js";
import { CHAT_E2E_PLACEHOLDER, CHAT_E2E_TITLE } from "../../src/portal/chat-e2e.js";
import { PortalStore } from "../../src/portal/store.js";

// End-to-end encrypted chat sync (docs/chat-e2e.md) against a real Postgres: envelopes stored and
// returned untouched, never opened (the cipher records every open), plaintext replaced on
// migration, the web app's placeholders, and the key/device tables. Set
// PORTAL_SYNC_TEST_DATABASE_URL to run it (see conversation-sync-store.test.ts).

const url = process.env.PORTAL_SYNC_TEST_DATABASE_URL;
const RUN = randomUUID().slice(0, 8);
const k = (id: string) => `${RUN}-${id}`;

const env = (tag: string, t = 2_000) => ({ v: 1, kid: "k_abcdefghijkl", t, n: "A".repeat(16), c: Buffer.from(`ciphertext-${tag}`).toString("base64url") });
const field = (tag: string) => ({ v: 1, kid: "k_abcdefghijkl", n: "A".repeat(16), c: Buffer.from(`ciphertext-${tag}`).toString("base64url") });

/** A ChatCipher that records the AAD of every open (to prove E2E rows are never opened). */
class RecordingCipher extends ChatCipher {
  opened: string[] = [];
  override open(stored: string, aad: string): string { this.opened.push(aad); return super.open(stored, aad); }
  override openOrPlaceholder(stored: string, aad: string): string { this.opened.push(aad); return super.openOrPlaceholder(stored, aad); }
}

describe.skipIf(!url)("E2E chat sync (Postgres)", () => {
  let pool: Pool;
  let store: PortalStore;
  let cipher: RecordingCipher;
  beforeAll(async () => {
    pool = new Pool({ connectionString: url });
    cipher = new RecordingCipher(randomBytes(32), () => {});
    store = new PortalStore(pool, cipher);
    await store.migrate();
    await store.migrate(); // idempotent
  });
  afterAll(async () => {
    await pool?.end();
  });

  async function user(name: string) {
    const id = k(name);
    await pool.query(
      `INSERT INTO portal_users (user_id, email, password_hash, email_verified, created_at_ms) VALUES ($1, $2, 'x', TRUE, 1) ON CONFLICT DO NOTHING`,
      [id, `${id}@example.test`],
    );
    return id;
  }

  it("stores envelopes as sent, returns them untouched, and never opens them", async () => {
    const alice = await user("alice");
    const id = randomUUID();
    const s = store.conversationSync;
    const r = await s.sync({
      conversationId: id, userId: alice, source: "editor", e2eTitle: field("title"), e2eMeta: field("meta"),
      messages: [{ messageId: k("m-e2e-001"), role: "user", content: "", createdAtMs: 1_000, updatedAtMs: 2_000, e2e: env("m1") }],
    }, 10_000);
    expect(r).toMatchObject({ ok: true, created: true });
    cipher.opened = [];
    const page = await s.pull(alice, id);
    expect(page!.messages[0]).toMatchObject({ content: CHAT_E2E_PLACEHOLDER, extra: null, e2e: env("m1") });
    expect(page!.conversation).toMatchObject({ title: CHAT_E2E_TITLE, meta: null, e2eTitle: field("title"), e2eMeta: field("meta") });
    expect(cipher.opened.filter((a) => a.includes(k("m-e2e-001")))).toEqual([]);
    // The row holds no content of its own.
    const row = (await pool.query(`SELECT content, extra, e2e FROM portal_messages WHERE message_id = $1`, [k("m-e2e-001")])).rows[0];
    expect(row).toMatchObject({ content: "", extra: null });
    expect(JSON.parse(row.e2e)).toEqual(env("m1"));
  });

  it("migration: a plain message, title and meta are replaced by the encrypted versions", async () => {
    const bob = await user("bob");
    const id = randomUUID();
    const s = store.conversationSync;
    const mid = k("m-plain-01");
    await s.sync({ conversationId: id, userId: bob, source: "chat", title: "Plain secret title", meta: { projectRoot: "/secret" }, messages: [{ messageId: mid, role: "assistant", content: "plain secret", createdAtMs: 1_000, updatedAtMs: 1_000, extra: { toolEvents: [{ tool: "x" }] } }] }, 5_000);
    await s.sync({ conversationId: id, userId: bob, source: "chat", e2eTitle: field("t2"), e2eMeta: null, messages: [{ messageId: mid, role: "assistant", content: "", createdAtMs: 1_000, updatedAtMs: 3_000, e2e: env("m2", 3_000) }] }, 6_000);
    const msg = (await pool.query(`SELECT content, extra, e2e FROM portal_messages WHERE message_id = $1`, [mid])).rows[0];
    expect(msg.content).toBe("");
    expect(msg.extra).toBeNull();
    const conv = (await pool.query(`SELECT title, meta, e2e_title, e2e_meta FROM portal_conversations WHERE conversation_id = $1`, [id])).rows[0];
    expect(cipher.open(conv.title, `edgecoder-chat:title:${id}`)).toBe(CHAT_E2E_TITLE);
    expect(conv.meta).toBeNull();
    expect(conv.e2e_meta).toBeNull();
    expect(JSON.stringify(conv)).not.toContain("secret");

    // The web app shows placeholders and can't continue the chat.
    expect((await store.listConversations(bob)).find((c) => c.conversationId === id)?.title).toBe(CHAT_E2E_TITLE);
    expect((await store.getConversationMessages(id, 10))[0].content).toBe(CHAT_E2E_PLACEHOLDER);
    expect(await store.isE2EConversation(id)).toBe(true);
  });

  it("E2E messages never reach the improvement-sharing feed", async () => {
    const carol = await user("carol");
    await pool.query(`UPDATE portal_users SET share_chat_for_improvement = TRUE WHERE user_id = $1`, [carol]);
    const id = randomUUID();
    await store.createConversation({ conversationId: id, userId: carol, title: "web" });
    await pool.query(`INSERT INTO portal_messages (message_id, conversation_id, role, content, created_at_ms, e2e) VALUES ($1, $2, 'user', '', 1, $3)`, [k("m-feed-01"), id, JSON.stringify(env("feed"))]);
    let after: { createdAtMs: number; messageId: string } | undefined;
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) {
      const page = await store.listSharedChatMessages({ limit: 5000, after });
      ids.push(...page.messages.map((m) => m.messageId));
      if (!page.next) break;
      after = page.next;
    }
    expect(ids).not.toContain(k("m-feed-01"));
  });

  it("devices, keys, approval, recovery and revocation", async () => {
    const dana = await user("dana");
    const e = store.chatE2E;
    const P = (c: string) => "B" + c.repeat(86);
    const MAC = (c: string) => c.repeat(43);
    const wrap = (kid: string) => ({ v: 1 as const, kid, epk: P("E"), n: "A".repeat(16), c: "C".repeat(64) });
    const rwrap = (kid: string) => ({ v: 1 as const, kid, n: "A".repeat(16), c: "R".repeat(64) });

    expect(await e.setEnabled(dana, true)).toEqual({ ok: false, error: "no_key" });
    expect(await e.registerDevice(dana, { deviceId: "d_aaaaaaaaaaaa", publicKey: P("A"), label: "Mac A" })).toEqual({ ok: true });
    expect(await e.registerDevice(dana, { deviceId: "d_aaaaaaaaaaaa", publicKey: P("A"), label: "Mac A" })).toEqual({ ok: true });
    expect(await e.registerDevice(dana, { deviceId: "d_aaaaaaaaaaaa", publicKey: P("Z"), label: "Mac A" })).toEqual({ ok: false, error: "device_conflict" });
    expect(await e.putKey(dana, { keyId: "k_one00000000", commit: MAC("1"), wraps: [{ deviceId: "d_unknown0000", wrapped: wrap("k_one00000000") }], certs: [], recovery: [{ keyId: "k_one00000000", wrapped: rwrap("k_one00000000") }] })).toEqual({ ok: false, error: "unknown_device" });
    expect(await e.putKey(dana, { keyId: "k_one00000000", commit: MAC("1"), wraps: [{ deviceId: "d_aaaaaaaaaaaa", wrapped: wrap("k_one00000000") }], certs: [{ deviceId: "d_aaaaaaaaaaaa", cert: MAC("c") }], recovery: [{ keyId: "k_one00000000", wrapped: rwrap("k_one00000000") }] })).toEqual({ ok: true });
    expect(await e.setEnabled(dana, true)).toEqual({ ok: true });
    expect(await e.isEnabled(dana)).toBe(true);

    let st = await e.status(dana, "d_aaaaaaaaaaaa");
    expect(st).toMatchObject({ chatE2E: true, currentKeyId: "k_one00000000", offProof: null, keys: [{ keyId: "k_one00000000", commit: MAC("1") }], devices: [{ deviceId: "d_aaaaaaaaaaaa", status: "active", certKeyId: "k_one00000000" }], wraps: [{ keyId: "k_one00000000", wrapped: wrap("k_one00000000") }] });

    // A second device joins and is approved.
    await e.registerDevice(dana, { deviceId: "d_bbbbbbbbbbbb", publicKey: P("B"), label: "Mac B" });
    expect((await e.status(dana, "d_bbbbbbbbbbbb")).wraps).toEqual([]);
    expect(await e.approve(dana, "d_bbbbbbbbbbbb", { wraps: [{ keyId: "k_unknown0000", wrapped: wrap("k_unknown0000") }], cert: MAC("c"), certKeyId: "k_one00000000" })).toEqual({ ok: false, error: "unknown_key" });
    expect(await e.approve(dana, "d_bbbbbbbbbbbb", { wraps: [{ keyId: "k_one00000000", wrapped: wrap("k_one00000000") }], cert: MAC("c"), certKeyId: "k_one00000000" })).toEqual({ ok: true });
    expect((await e.status(dana, "d_bbbbbbbbbbbb")).wraps).toHaveLength(1);

    // Off with a proof; a rotation must be endorsed by the current key and clears the proof.
    await e.setEnabled(dana, false, MAC("p"));
    expect((await e.status(dana)).offProof).toBe(MAC("p"));
    const two = { keyId: "k_two00000000", commit: MAC("2"), wraps: [{ deviceId: "d_aaaaaaaaaaaa", wrapped: wrap("k_two00000000") }], certs: [], recovery: [{ keyId: "k_one00000000", wrapped: rwrap("k_one00000000") }, { keyId: "k_two00000000", wrapped: rwrap("k_two00000000") }] };
    expect(await e.putKey(dana, two)).toEqual({ ok: false, error: "endorsement_required" });
    expect(await e.putKey(dana, { ...two, endorsedBy: "k_one00000000", endorsement: MAC("e") })).toEqual({ ok: true });
    st = await e.status(dana);
    expect(st).toMatchObject({ currentKeyId: "k_two00000000", offProof: null });
    expect((await e.recovery(dana)).map((r) => r.keyId)).toEqual(["k_one00000000", "k_two00000000"]);

    // Revoke B: its wraps go, it can't come back under that id.
    expect(await e.revokeDevice(dana, "d_bbbbbbbbbbbb")).toBe(true);
    expect((await e.status(dana, "d_bbbbbbbbbbbb")).wraps).toEqual([]);
    expect(await e.registerDevice(dana, { deviceId: "d_bbbbbbbbbbbb", publicKey: P("B"), label: "Mac B" })).toEqual({ ok: false, error: "device_conflict" });
  });

  it("post-quantum: a device's ML-KEM key and certificate; its v2 wrap replaces the v1 wrap for the same key", async () => {
    const erin = await user("erin");
    const e = store.chatE2E;
    const P = "B" + "P".repeat(86);
    const MAC = (c: string) => c.repeat(43);
    const v1 = { v: 1 as const, kid: "k_pq000000000", epk: P, n: "A".repeat(16), c: "C".repeat(64) };
    const v2 = { v: 2 as const, kid: "k_pq000000000", epk: P, kct: "K".repeat(1451), n: "A".repeat(16), c: "D".repeat(64) };
    await e.registerDevice(erin, { deviceId: "d_pqphone0001", publicKey: P, label: "EdgeCoder iPhone" });
    const kem = { kemPublicKey: "M".repeat(1579), kemCert: MAC("k"), kemCertKeyId: "k_pq000000000" };
    expect(await e.putKem(erin, "d_pqphone0001", kem)).toEqual({ ok: false, error: "unknown_key" });
    await e.putKey(erin, { keyId: "k_pq000000000", commit: MAC("1"), wraps: [{ deviceId: "d_pqphone0001", wrapped: v1 }], certs: [{ deviceId: "d_pqphone0001", cert: MAC("c") }], recovery: [{ keyId: "k_pq000000000", wrapped: { v: 1, kid: "k_pq000000000", n: "A".repeat(16), c: "R".repeat(64) } }] });
    expect((await e.status(erin)).devices[0]).toMatchObject({ kemPublicKey: null, kemCert: null, kemCertKeyId: null });
    expect(await e.putKem(erin, "d_pqphone0001", kem)).toEqual({ ok: true });
    expect(await e.putKem(erin, "d_unknown0000", kem)).toEqual({ ok: false, error: "unknown_device" });
    expect((await e.status(erin)).devices[0]).toMatchObject(kem);
    // Self-migration: the device approves itself with v2 wraps; the v1 row is replaced, not kept beside it.
    expect(await e.approve(erin, "d_pqphone0001", { wraps: [{ keyId: "k_pq000000000", wrapped: v2 }], cert: MAC("c"), certKeyId: "k_pq000000000" })).toEqual({ ok: true });
    expect((await e.status(erin, "d_pqphone0001")).wraps).toEqual([{ keyId: "k_pq000000000", wrapped: v2 }]);
  });
});
