import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { ChatCipher } from "../../src/portal/chat-crypto.js";
import { USER_DELETE_PLAN, USER_KEYED_ROW_PREFIXES } from "../../src/portal/account-admin.js";
import {
  DESKTOP_BITS_KEY_PREFIX, DESKTOP_BITS_MAX_DEVICES, DESKTOP_BITS_TTL_MS, DesktopBits, applyReport, desktopBitsView, type DesktopBitsDevice,
} from "../../src/portal/desktop-bits.js";
import { registerBotRoutes } from "../../src/portal/routes/bots.js";
import { memoryKeyedRows } from "./fixtures/account-security-memory.js";

// Bits a desktop app reports itself (src/portal/desktop-bits.ts): the web's sidebar lists the same
// bits the Mac does even when no hosting agent relays them. Per account, sealed, read-only.

const KEY = Buffer.alloc(32, 5);
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const bit = (id: string, over: Record<string, unknown> = {}) => ({ id, name: `Bit ${id}`, role: "Developer", status: "paused", statusLine: "Stopped after 40 steps", atMs: T0 - 1000, ...over });

describe("desktop bits store", () => {
  it("keeps each device's latest report, sealed, per account", async () => {
    const kv = memoryKeyedRows();
    const clock = { now: T0 };
    const s = new DesktopBits(kv.store, new ChatCipher(KEY, () => {}), () => clock.now);
    expect(await s.report("u1", { deviceId: "dev-aaaaaaaa", machineName: "Mac Studio", bits: [bit("a"), bit("b")] })).toBe(true);
    expect(await s.report("u1", { deviceId: "dev-bbbbbbbb", machineName: "MacBook", bits: [bit("c")] })).toBe(true);
    clock.now += 1000;
    expect(await s.report("u1", { deviceId: "dev-aaaaaaaa", machineName: "Mac Studio", bits: [bit("a")] })).toBe(true);
    const list = await s.list("u1");
    expect(list.map((d) => [d.deviceId, d.bits.map((b) => b.id)])).toEqual([["dev-aaaaaaaa", ["a"]], ["dev-bbbbbbbb", ["c"]]]);
    expect(await s.list("u2")).toEqual([]);
    // Sealed at rest: no bit name in the row.
    const row = kv.rows.get(`${DESKTOP_BITS_KEY_PREFIX}u1`)!;
    expect(row.json).not.toContain("Bit a");
    expect(row.json).not.toContain("Stopped after");
  });

  it("drops devices that stopped reporting and keeps at most the newest few", () => {
    const old: DesktopBitsDevice = { deviceId: "dev-old00000", machineName: "Old", reportedAtMs: T0 - DESKTOP_BITS_TTL_MS - 1, bits: [] };
    const many: DesktopBitsDevice[] = Array.from({ length: DESKTOP_BITS_MAX_DEVICES + 3 }, (_, i) => ({ deviceId: `dev-${String(i).padStart(8, "0")}`, machineName: "M", reportedAtMs: T0 - 10_000 + i, bits: [] }));
    const next = applyReport([old, ...many], { deviceId: "dev-new00000", machineName: "", bits: [] }, T0);
    expect(next).toHaveLength(DESKTOP_BITS_MAX_DEVICES);
    expect(next[0]).toMatchObject({ deviceId: "dev-new00000", machineName: "Your Mac" });
    expect(next.some((d) => d.deviceId === "dev-old00000")).toBe(false);
  });

  it("leaves out bits a machine's relay or the cloud already lists, and each bit once", () => {
    const devices: DesktopBitsDevice[] = [
      { deviceId: "dev-aaaaaaaa", machineName: "Mac Studio", reportedAtMs: T0, bits: [bit("a"), bit("b")] as never },
      { deviceId: "dev-bbbbbbbb", machineName: "MacBook", reportedAtMs: T0 - 1, bits: [bit("b"), bit("c")] as never },
    ];
    expect(desktopBitsView(devices, new Set(["a"])).map((b) => [b.id, b.machineName])).toEqual([["b", "Mac Studio"], ["c", "MacBook"]]);
  });

  it("lists a bit two devices report once: the copy that ran most recently", () => {
    const devices: DesktopBitsDevice[] = [
      { deviceId: "dev-aaaaaaaa", machineName: "Mac Studio", reportedAtMs: T0, bits: [bit("harry", { atMs: T0 - 50_000, role: "Developer" })] as never },
      { deviceId: "dev-bbbbbbbb", machineName: "MacBook", reportedAtMs: T0 - 1, bits: [bit("harry", { atMs: T0 - 10, role: "Lead Developer" })] as never },
    ];
    expect(desktopBitsView(devices, new Set()).map((b) => [b.id, b.role, b.deviceId])).toEqual([["harry", "Lead Developer", "dev-bbbbbbbb"]]);
  });

  it("lists a desktop's bits whatever account its hosting agent is enrolled to (the signed-in account is the identity)", () => {
    const devices: DesktopBitsDevice[] = [
      { deviceId: "dev-aaaaaaaa", machineName: "Kept", agentId: "agent-1", reportedAtMs: T0, bits: [bit("a")] as never },
      { deviceId: "dev-bbbbbbbb", machineName: "Agent on another account", agentId: "agent-2", reportedAtMs: T0, bits: [bit("b")] as never },
      { deviceId: "dev-cccccccc", machineName: "Older app", reportedAtMs: T0, bits: [bit("c")] as never },
    ];
    expect(desktopBitsView(devices, new Set()).map((b) => b.id)).toEqual(["a", "b", "c"]);
  });

  it("sends each bit's real avatar and its line without the raw paths note", () => {
    const devices: DesktopBitsDevice[] = [
      { deviceId: "dev-aaaaaaaa", machineName: "Mac", reportedAtMs: T0, bits: [{ ...bit("t", { name: "Trader Boy" }), statusLine: "(Files used so far (exact paths, use these): /a/b.ts)" }, { ...bit("h", { name: "Harry" }), avatarShape: "coin", color: "#e5484d" }] as never },
    ];
    const [t, h] = desktopBitsView(devices, new Set());
    expect(t.statusLine).toBe("");
    expect(["robot", "orb", "hex", "block"]).toContain(t.avatarShape);
    expect(t.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(h).toMatchObject({ avatarShape: "coin", color: "#e5484d" });
  });

  it("forgets a device that signed out", async () => {
    const kv = memoryKeyedRows();
    const s = new DesktopBits(kv.store, new ChatCipher(KEY, () => {}), () => T0);
    await s.report("u1", { deviceId: "dev-aaaaaaaa", machineName: "A", bits: [bit("a")] });
    await s.report("u1", { deviceId: "dev-bbbbbbbb", machineName: "B", bits: [bit("b")] });
    expect(await s.forget("u1", "dev-aaaaaaaa")).toBe(true);
    expect((await s.list("u1")).map((d) => d.deviceId)).toEqual(["dev-bbbbbbbb"]);
    expect(await s.forget("u2", "dev-aaaaaaaa")).toBe(true);
  });

  it("is removed with the account", () => {
    expect(USER_KEYED_ROW_PREFIXES).toContain(DESKTOP_BITS_KEY_PREFIX);
    expect(USER_DELETE_PLAN.some((s) => "keyPrefix" in s && s.keyPrefix === DESKTOP_BITS_KEY_PREFIX)).toBe(true);
  });
});

describe("PUT /portal/api/bots/desktop and GET /portal/api/bots", () => {
  async function app() {
    const kv = memoryKeyedRows();
    const a = Fastify();
    registerBotRoutes(a, {
      PORTAL_SERVICE_TOKEN: "svc",
      EXTERNAL_HTTP_TIMEOUT_MS: 1000,
      discoverCoordinatorUrlsForPortal: async () => [],
      getCurrentUser: async (req) => (req.headers["x-test-user"] ? { userId: String(req.headers["x-test-user"]) } : null),
      store: { listNodesByOwner: async () => [], ...kv.store } as never,
      pendingSweepMs: 0,
    });
    await a.ready();
    return a;
  }

  it("lists what the signed-in account's desktop reported, and nothing for anyone else", async () => {
    const a = await app();
    const put = (user: string | null, payload: unknown) => a.inject({ method: "PUT", url: "/portal/api/bots/desktop", headers: user ? { "x-test-user": user } : {}, payload: payload as object });
    expect((await put(null, { deviceId: "dev-aaaaaaaa", bits: [] })).statusCode).toBe(401);
    expect((await put("u1", { deviceId: "bad id", bits: [] })).statusCode).toBe(400);
    expect((await put("u1", { deviceId: "dev-aaaaaaaa", machineName: "Mac Studio", bits: [bit("harry", { name: "Harry" })] })).statusCode).toBe(200);
    const mine = (await a.inject({ method: "GET", url: "/portal/api/bots", headers: { "x-test-user": "u1" } })).json();
    expect(mine.desktopBits).toEqual([expect.objectContaining({ id: "harry", name: "Harry", role: "Developer", statusLine: "Stopped after 40 steps", machineName: "Mac Studio", deviceId: "dev-aaaaaaaa" })]);
    // No instructions or folders are accepted or kept: unknown keys are dropped.
    expect(mine.desktopBits[0]).not.toHaveProperty("instructions");
    const theirs = (await a.inject({ method: "GET", url: "/portal/api/bots", headers: { "x-test-user": "u2" } })).json();
    expect(theirs.desktopBits).toEqual([]);
    // A desktop whose hosting agent is on another account is listed all the same (it reported signed in to u1).
    expect((await put("u1", { deviceId: "dev-bbbbbbbb", machineName: "Other", agentId: "agent-elsewhere", bits: [bit("sally")] })).statusCode).toBe(200);
    expect((await a.inject({ method: "GET", url: "/portal/api/bots", headers: { "x-test-user": "u1" } })).json().desktopBits.map((b: { id: string }) => b.id).sort()).toEqual(["harry", "sally"]);
    await a.inject({ method: "DELETE", url: "/portal/api/bots/desktop/dev-bbbbbbbb", headers: { "x-test-user": "u1" } });
    // Signing out drops this device's bits.
    expect((await a.inject({ method: "DELETE", url: "/portal/api/bots/desktop/dev-aaaaaaaa" })).statusCode).toBe(401);
    expect((await a.inject({ method: "DELETE", url: "/portal/api/bots/desktop/bad%20id", headers: { "x-test-user": "u1" } })).statusCode).toBe(400);
    expect((await a.inject({ method: "DELETE", url: "/portal/api/bots/desktop/dev-aaaaaaaa", headers: { "x-test-user": "u1" } })).statusCode).toBe(200);
    expect((await a.inject({ method: "GET", url: "/portal/api/bots", headers: { "x-test-user": "u1" } })).json().desktopBits).toEqual([]);
    await a.close();
  });
});
