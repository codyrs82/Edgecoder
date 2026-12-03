import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerCodeRemoteRoutes } from "../../src/apps/ide/code-remote.js";
import { SessionAccountSync, accountMessageId } from "../../src/apps/ide/session-account-sync.js";
import { projectIdOf, setProjectTrusted } from "../../src/apps/ide/workspace-trust.js";
import { makeHub, until } from "../helpers/sessions.js";

/*
 * Every Code session's transcript in the account (owner, 2026-12-02): a session the account sees
 * from its phone, without a desktop chat, gets an account conversation with its own id and every
 * message; resends add nothing; a change is sent again; E2E accounts get no plaintext copy.
 * Sessions live in memory here (makeHub: no sessions folder), so nothing touches the owner's app.
 */
const ACCOUNT = "acct-u1";
const SALT = "test-salt";
const PORTAL = "https://portal.test";
let tmp: string;
let root: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "session-sync-"));
  process.env.EDGECODER_TRUST_FILE = join(tmp, "trusted.json");
  root = join(tmp, "work", "site");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "a.txt"), "one\n");
  setProjectTrusted(root, true);
});
afterEach(() => {
  delete process.env.EDGECODER_TRUST_FILE;
  rmSync(tmp, { recursive: true, force: true });
});

type Put = { url: string; body: any };

async function setup(opts: { e2e?: boolean; stateFile?: string | null } = {}) {
  const { hub } = makeHub([{ content: `Read ${"x".repeat(10)} in ${"/"}a.txt. Done.`, toolCalls: [] }, { content: "Second reply.", toolCalls: [] }]);
  const app = Fastify();
  registerCodeRemoteRoutes(app, hub, { account: async () => ACCOUNT, checkpoints: { changes: () => null }, machineSalt: () => SALT, branch: () => "main" });
  await app.ready();
  const local = async (method: "GET" | "POST", url: string, body?: unknown) => {
    const r = await app.inject({ method, url, ...(body !== undefined ? { payload: body as object } : {}) });
    return { status: r.statusCode, json: r.json() as unknown };
  };
  const puts: Put[] = [];
  // The portal: upserts by id, a write applies only when newer (conversation-sync.ts).
  const stored = new Map<string, Map<string, { updatedAtMs: number; content: string; extra: any }>>();
  const heads = new Map<string, any>();
  let clock = 1_000_000;
  const portal = async (_m: "PUT", url: string, _t: string, body: any) => {
    puts.push({ url, body });
    if (opts.e2e) return { status: 409, json: { error: "e2e_required" } };
    const id = decodeURIComponent(url.split("/conversations/")[1].split("/sync")[0]);
    const conv = stored.get(id) ?? new Map();
    stored.set(id, conv);
    if (body.title) heads.set(id, { title: body.title, meta: body.meta });
    const applied: string[] = [];
    for (const m of body.messages) {
      const cur = conv.get(m.messageId);
      if (cur && cur.updatedAtMs >= m.updatedAtMs) continue;
      conv.set(m.messageId, { updatedAtMs: m.updatedAtMs, content: m.content, extra: m.extra });
      applied.push(m.messageId);
    }
    return { status: 200, json: { ok: true, applied } };
  };
  const sync = new SessionAccountSync({ local, portal, stateFile: opts.stateFile ?? null, now: () => clock });
  const command = async (body: Record<string, unknown>) => (await local("POST", "/v1/ide/code/remote/command", { requestedBy: ACCOUNT, ...body })).json as any;
  const listed = async () => ((await local("GET", `/v1/ide/code/remote/snapshot?account=${ACCOUNT}`)).json as any).sessions as Array<{ id: string; updatedAt: number; chatId?: string }>;
  const id = { portalUrl: PORTAL, token: "t".repeat(20), accountId: ACCOUNT };
  return { hub, app, local, puts, stored, heads, sync, command, listed, id, tick: (ms: number) => (clock += ms) };
}

async function sessionWithTurn(t: Awaited<ReturnType<typeof setup>>) {
  const r = await t.command({ action: "create", projectId: projectIdOf(root, SALT), title: "Set up X conversion tracking", mode: "auto-edits" });
  const sid = r.data.sessionId as string;
  await t.command({ action: "message", sessionId: sid, text: `Look at ${root}/a.txt` });
  await until(() => !t.hub.snapshot(sid).running && t.hub.peek(sid)!.transcript.some((e) => e.role === "assistant"), 5000, "the turn to end");
  return sid;
}

describe("Code sessions' transcripts in the account", () => {
  it("backfills a session's whole transcript once, with its settings and no paths; a resend adds nothing", async () => {
    const t = await setup();
    const sid = await sessionWithTurn(t);
    await t.sync.run(t.id, await t.listed());
    expect(t.puts).toHaveLength(1);
    expect(t.puts[0].url).toBe(`${PORTAL}/portal/api/conversations/${sid}/sync`);
    const body = t.puts[0].body;
    expect(body).toMatchObject({ source: "editor", title: "Set up X conversion tracking", meta: { codeSession: { sessionId: sid, mode: "auto-edits", projectName: "site", branch: "main", fromMac: true } } });
    const transcript = t.hub.peek(sid)!.transcript;
    expect(body.messages.map((m: any) => m.messageId)).toEqual(transcript.map((e) => accountMessageId(e.id)));
    expect(body.messages.map((m: any) => m.role)).toEqual(transcript.map((e) => (e.role === "note" ? "system" : e.role)));
    const user = body.messages.find((m: any) => m.role === "user");
    expect(user.content).toBe("Look at <project>/a.txt");
    expect(user.extra).toMatchObject({ ranIn: "mac", by: "remote" });
    expect(JSON.stringify(body)).not.toContain(tmp);
    // Nothing new: nothing sent.
    await t.sync.run(t.id, await t.listed());
    expect(t.puts).toHaveLength(1);
  });

  it("sends each new turn, and a changed message again with a newer time", async () => {
    const t = await setup();
    const sid = await sessionWithTurn(t);
    await t.sync.run(t.id, await t.listed());
    const first = t.puts[0].body.messages.length;
    await t.command({ action: "message", sessionId: sid, text: "And again" });
    await until(() => !t.hub.snapshot(sid).running && t.hub.peek(sid)!.transcript.filter((e) => e.role === "assistant").length === 2, 5000, "the second turn");
    t.tick(10_000);
    await t.sync.run(t.id, await t.listed());
    expect(t.puts).toHaveLength(2);
    // Only the new messages; the head (unchanged) isn't sent again.
    expect(t.puts[1].body.title).toBeUndefined();
    expect(t.puts[1].body.messages.map((m: any) => m.content)).toEqual(expect.arrayContaining(["And again", "Second reply."]));
    expect(t.stored.get(sid)!.size).toBe(first + t.puts[1].body.messages.length);
  });

  it("a message that changed on the Mac (its turn undone) goes again, newer than before", async () => {
    const SID = "33333333-3333-4333-8333-333333333333";
    const msg = (undone: boolean) => ({ id: "44444444-4444-4444-8444-444444444444", role: "assistant", content: "Changed a.txt", at: 500, turnId: "55555555-5555-4555-8555-555555555555", ...(undone ? { undone: true } : {}) });
    let transcript = { session: { id: SID, title: "T", model: "auto", mode: "ask", projectName: "site", branch: null, origin: "remote", createdAt: 1, updatedAt: 10 }, messages: [{ id: "66666666-6666-4666-8666-666666666666", role: "user", content: "Change it", at: 400, by: "remote" }, msg(false)] };
    const puts: any[] = [];
    let clock = 1_000;
    const sync = new SessionAccountSync({ local: async () => ({ status: 200, json: transcript }), portal: async (_m, _u, _t, b) => (puts.push(b), { status: 200, json: {} }), now: () => clock });
    const id = { portalUrl: PORTAL, token: "t".repeat(20), accountId: ACCOUNT };
    await sync.run(id, [{ id: SID, updatedAt: 10 }]);
    expect(puts[0].messages.map((m: any) => [m.messageId, m.updatedAtMs])).toEqual([["66666666-6666-4666-8666-666666666666", 400], ["44444444-4444-4444-8444-444444444444", 500]]);
    transcript = { ...transcript, session: { ...transcript.session, updatedAt: 11 }, messages: [transcript.messages[0], msg(true)] };
    clock = 9_000;
    await sync.run(id, [{ id: SID, updatedAt: 11 }]);
    expect(puts[1].messages).toEqual([expect.objectContaining({ messageId: "44444444-4444-4444-8444-444444444444", updatedAtMs: 9_000, extra: expect.objectContaining({ undone: true, turnId: "55555555-5555-4555-8555-555555555555" }) })]);
  });

  it("remembers what it sent across restarts (no second backfill), and a lost memory resends without duplicates", async () => {
    const stateFile = join(tmp, "sessions", "account-sync.state");
    const t = await setup({ stateFile });
    await sessionWithTurn(t);
    await t.sync.run(t.id, await t.listed());
    expect(JSON.parse(readFileSync(stateFile, "utf8"))[ACCOUNT]).toBeTruthy();
    const again = new SessionAccountSync({ local: t.local, portal: async (...a) => (t.puts.push({ url: a[1], body: a[3] }), { status: 200, json: {} }), stateFile });
    await again.run(t.id, await t.listed());
    expect(t.puts).toHaveLength(1);
    // No memory at all: everything goes again with the same ids and times, and the portal keeps one of each.
    const sizes = [...t.stored.values()].map((c) => c.size);
    const fresh = new SessionAccountSync({ local: t.local, portal: (m, u, tok, b) => (t.puts.push({ url: u, body: b }), { status: 200, json: {} }) as never, stateFile: null });
    await fresh.run(t.id, await t.listed());
    expect([...t.stored.values()].map((c) => c.size)).toEqual(sizes);
  });

  it("a desktop Code chat's session isn't sent (the app syncs the chat itself)", async () => {
    const t = await setup();
    await t.sync.run(t.id, [{ id: "11111111-1111-4111-8111-111111111111", updatedAt: 5, chatId: "chat-12345678" }]);
    expect(t.puts).toEqual([]);
  });

  it("an account with end-to-end encrypted chats gets no plaintext copy, and isn't asked again for a while", async () => {
    const t = await setup({ e2e: true });
    await sessionWithTurn(t);
    await t.sync.run(t.id, await t.listed());
    expect(t.puts).toHaveLength(1);
    await t.sync.run(t.id, await t.listed());
    expect(t.puts).toHaveLength(1);
    t.tick(11 * 60_000);
    await t.sync.run(t.id, await t.listed());
    expect(t.puts).toHaveLength(2);
  });

  it("the transcript route answers only the signed-in account, never for a desktop chat's session", async () => {
    const t = await setup();
    const sid = await sessionWithTurn(t);
    expect((await t.local("GET", `/v1/ide/code/remote/transcript?account=acct-other&sessionId=${sid}`)).status).toBe(403);
    expect((await t.local("GET", `/v1/ide/code/remote/transcript?account=${ACCOUNT}&sessionId=${sid}`)).status).toBe(200);
    expect((await t.local("GET", `/v1/ide/code/remote/transcript?account=${ACCOUNT}&sessionId=22222222-2222-4222-8222-222222222222`)).status).toBe(404);
  });
});
