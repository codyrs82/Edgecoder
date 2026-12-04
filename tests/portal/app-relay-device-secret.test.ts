import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { AppRelay, DEVICE_SECRET_MISMATCH } from "../../src/portal/app-relay.js";
import { registerAppRelayRoutes } from "../../src/portal/routes/app-relay.js";
import { ChatCipher } from "../../src/portal/chat-crypto.js";
import { memoryKeyedRows } from "./fixtures/account-security-memory.js";

/*
 * A2 (security audit 2026-12-03): another session of the account can no longer speak for a device.
 * The first sync with a secret pins it to the device id; later syncs, command drains, results and
 * sign-outs for that id need it. Apps from before secrets keep working until one is pinned.
 */
const KEY = Buffer.alloc(32, 7);
const SECRET = "a".repeat(43);
const OTHER = "b".repeat(43);
const code = (mode: string) => ({ controls: "on" as const, projects: [], sessions: [{ id: "s1", title: "x", mode }] });

function relay() {
  const kv = memoryKeyedRows();
  return new AppRelay(kv.store, new ChatCipher(KEY, () => {}), () => 1_000_000);
}

describe("A2: per-device secret, pinned on first sight", () => {
  it("a forged snapshot, a drain and a result from another secret are refused once the device pinned its own", async () => {
    const r = relay();
    expect(await r.sync("u1", { deviceId: "d_mac_00001", kind: "desktop", code: code("full") }, SECRET)).toMatchObject({ commands: [] });
    expect(await r.sync("u1", { deviceId: "d_mac_00001", kind: "desktop", code: code("ask") }, OTHER)).toBe(DEVICE_SECRET_MISMATCH);
    expect(await r.sync("u1", { deviceId: "d_mac_00001", kind: "desktop", code: code("ask") })).toBe(DEVICE_SECRET_MISMATCH);
    expect((await r.machines("u1"))[0].code?.sessions[0]).toMatchObject({ mode: "full" });
    const sent = await r.send("u1", "app-d_mac_00001", "code", { action: "message", args: { sessionId: "s1", text: "hi" } });
    expect(await r.sync("u1", { deviceId: "d_mac_00001", kind: "desktop", results: [{ commandId: String(sent.body.commandId), status: "done" }] }, OTHER)).toBe(DEVICE_SECRET_MISMATCH);
    expect((await r.sync("u1", { deviceId: "d_mac_00001", kind: "desktop" }, SECRET)) as { commands: unknown[] }).toMatchObject({ commands: [{ commandId: sent.body.commandId }] });
    // Signing out needs it too; then the id is free again.
    expect(await r.forget("u1", "d_mac_00001", OTHER)).toBe(DEVICE_SECRET_MISMATCH);
    expect(await r.forget("u1", "d_mac_00001", SECRET)).toBe(true);
    expect(await r.sync("u1", { deviceId: "d_mac_00001", kind: "desktop" }, OTHER)).toMatchObject({ commands: [] });
  });

  it("an app from before secrets keeps syncing while its id has none pinned; another account's pin is separate", async () => {
    const r = relay();
    expect(await r.sync("u1", { deviceId: "d_old_00001", kind: "desktop", code: code("ask") })).toMatchObject({ commands: [] });
    expect(await r.sync("u1", { deviceId: "d_old_00001", kind: "desktop" })).toMatchObject({ commands: [] });
    await r.sync("u1", { deviceId: "d_mac_00001", kind: "desktop" }, SECRET);
    expect(await r.sync("u2", { deviceId: "d_mac_00001", kind: "desktop" }, OTHER)).toMatchObject({ commands: [] });
  });

  it("the route: 409 device_secret_mismatch, 400 for a malformed secret, and the portal's step-up keys in the answer", async () => {
    const r = relay();
    const app = Fastify();
    registerAppRelayRoutes(app, { getCurrentUser: async () => ({ userId: "u1" }), appRelay: () => r, stepUpKeys: () => ["K".repeat(43) + "="] });
    await app.ready();
    const sync = (secret?: string) => app.inject({ method: "POST", url: "/portal/api/app/sync", headers: secret ? { "x-edgecoder-device-secret": secret } : {}, payload: { deviceId: "d_mac_00001" } });
    const ok = await sync(SECRET);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().stepUpKeys).toEqual(["K".repeat(43) + "="]);
    expect((await sync(OTHER)).json()).toMatchObject({ error: "device_secret_mismatch" });
    expect((await sync(OTHER)).statusCode).toBe(409);
    expect((await sync("short")).statusCode).toBe(400);
    const del = await app.inject({ method: "DELETE", url: "/portal/api/app/devices/d_mac_00001", headers: { "x-edgecoder-device-secret": OTHER } });
    expect(del.statusCode).toBe(409);
  });
});
