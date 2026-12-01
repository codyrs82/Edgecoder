import { describe, expect, it } from "vitest";
import { APP_COMMAND_TTL_MS, APP_CONNECTED_MS, APP_CONN_KEY_PREFIX, APP_SNAP_KEY_PREFIX, AppRelay } from "../../src/portal/app-relay.js";
import { USER_DELETE_PLAN, USER_KEYED_ROW_PREFIXES } from "../../src/portal/account-admin.js";
import { ChatCipher } from "../../src/portal/chat-crypto.js";
import { memoryKeyedRows } from "./fixtures/account-security-memory.js";

/* The signed-in app's own relay (src/portal/app-relay.ts): the account it is signed in to, never its hosting agent's. */
const KEY = Buffer.alloc(32, 7);

function relay() {
  let t = 1_000_000;
  const kv = memoryKeyedRows();
  const r = new AppRelay(kv.store, new ChatCipher(KEY, () => {}), () => t);
  return { r, kv, tick: (ms: number) => (t += ms) };
}
const code = { controls: "on" as const, projects: [{ projectId: "0123456789abcdef", name: "Edgecoder", parent: "work" }], sessions: [{ id: "s1", title: "EdgeCoder Main", projectId: "0123456789abcdef" }] };
const bots = { controls: "on" as const, features: ["create"], bots: [{ id: "cyber", name: "Cyber SIMP" }] };

describe("AppRelay", () => {
  it("lists each app of the account with its snapshot, connected while it syncs; another account sees nothing", async () => {
    const { r, tick } = relay();
    await r.sync("u1", { deviceId: "d_one_00001", kind: "desktop", machineName: "Mac One", agentId: "agent-b", code, bots });
    await r.sync("u1", { deviceId: "d_two_00002", kind: "desktop", code: { ...code, sessions: [] } });
    const list = await r.machines("u1");
    expect(list.map((m) => m.agentId).sort()).toEqual(["app-d_one_00001", "app-d_two_00002"]);
    const one = list.find((m) => m.deviceId === "d_one_00001")!;
    expect(one).toMatchObject({ connected: true, hostAgentId: "agent-b", machineName: "Mac One" });
    expect(one.code?.sessions).toHaveLength(1);
    expect(await r.machines("u2")).toEqual([]);
    tick(APP_CONNECTED_MS + 1);
    expect((await r.machines("u1")).every((m) => !m.connected)).toBe(true);
  });

  it("queues a command for one app, hands it over once, and answers its result to the same account only", async () => {
    const { r, tick } = relay();
    await r.sync("u1", { deviceId: "d_one_00001", kind: "desktop", bots });
    const sent = await r.send("u1", "app-d_one_00001", "bot", { accountId: "acct-u1", botId: "cyber", action: "message", args: { content: "hi" } });
    expect(sent.status).toBe(200);
    const id = String(sent.body.commandId);
    expect(await r.state("u1", id)).toMatchObject({ status: "sent", agentId: "app-d_one_00001" });
    const got = await r.sync("u1", { deviceId: "d_one_00001", kind: "desktop" });
    expect(got?.commands).toEqual([{ commandId: id, kind: "bot", body: { botId: "cyber", action: "message", args: { content: "hi" } }, requestedBy: "acct-u1" }]);
    // Handed over once (another sync doesn't run it again), and not to another app.
    expect((await r.sync("u1", { deviceId: "d_one_00001", kind: "desktop" }))?.commands).toEqual([]);
    await r.sync("u1", { deviceId: "d_one_00001", kind: "desktop", results: [{ commandId: id, status: "done", data: { started: true } }] });
    expect(await r.state("u1", id)).toMatchObject({ status: "done", result: { status: "done", data: { started: true } } });
    expect(await r.state("u2", id)).toBeNull();
    // A command nobody answers expires.
    const late = await r.send("u1", "app-d_one_00001", "code", { accountId: "acct-u1", action: "message", args: { sessionId: "s1", text: "x" } });
    tick(APP_COMMAND_TTL_MS + 1);
    expect((await r.state("u1", String(late.body.commandId)))?.status).toBe("expired");
  });

  it("refuses an app that isn't connected or isn't the account's, and forgets one that signed out", async () => {
    const { r, tick } = relay();
    expect((await r.send("u1", "app-d_nope_0001", "bot", {})).status).toBe(404);
    await r.sync("u1", { deviceId: "d_one_00001", kind: "desktop", bots });
    expect((await r.send("u2", "app-d_one_00001", "bot", {})).status).toBe(404);
    tick(APP_CONNECTED_MS + 1);
    expect((await r.send("u1", "app-d_one_00001", "bot", {})).status).toBe(409);
    expect(await r.forget("u1", "d_one_00001")).toBe(true);
    expect(await r.machines("u1")).toEqual([]);
  });

  it("keeps everything sealed at rest and is removed with the account", async () => {
    const { r, kv } = relay();
    await r.sync("u1", { deviceId: "d_one_00001", kind: "desktop", bots, code });
    expect(JSON.stringify([...kv.rows.entries()])).not.toContain("Cyber SIMP");
    for (const p of [APP_SNAP_KEY_PREFIX, APP_CONN_KEY_PREFIX]) {
      expect(USER_KEYED_ROW_PREFIXES).toContain(p);
      expect(USER_DELETE_PLAN.some((s) => "keyPrefix" in s && s.keyPrefix === p)).toBe(true);
    }
  });
});
