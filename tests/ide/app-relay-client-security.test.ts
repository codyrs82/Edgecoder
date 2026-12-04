import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { APP_DEVICE_SECRET_HEADER, AppRelayClient, fileDeviceKeys, type AppCodeControls, type LocalCall, type PortalCall } from "../../src/apps/ide/app-relay-client.js";
import { publicKeyBase64 } from "../../src/security/portal-action.js";

/*
 * The Mac's app relay (security audit 2026-12-03):
 *   A5: it honours the owner's "Code from your phone" choice (off: nothing listed or run; View only:
 *       listed, reads only). Not chosen yet: as before.
 *   A2: it sends its own device secret, moves to a new device id if another app pinned its id
 *       first, and keeps the portal's step-up keys for the Mac's own checks.
 */
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const ID = { portalUrl: "https://portal.example", token: "t".repeat(20), accountId: "acct-u1", deviceId: "d_mac_00001", machineName: "Mac" };

function setup(controls: AppCodeControls = "on", answers: Array<{ status: number; json: unknown }> = []) {
  const dir = mkdtempSync(join(tmpdir(), "relay-sec-"));
  dirs.push(dir);
  const calls: Array<{ method: string; url: string; body: any; headers?: Record<string, string> }> = [];
  const portal: PortalCall = async (method, url, _token, body, headers) => {
    calls.push({ method, url, body, headers });
    return answers.shift() ?? { status: 200, json: { accountId: "acct-u1", commands: [], pollMs: 60_000 } };
  };
  const localCalls: string[] = [];
  const local: LocalCall = async (method, url) => {
    localCalls.push(`${method} ${url.split("?")[0]}`);
    if (url.startsWith("/v1/ide/code/remote/snapshot")) return { status: 200, json: { projects: [{ projectId: "p" }], sessions: [{ id: "s1" }] } };
    if (method === "POST") return { status: 200, json: { status: "done" } };
    return { status: 404, json: null };
  };
  const keys = fileDeviceKeys(join(dir, "app-relay-device.json"));
  const client = new AppRelayClient({ local, portal, deviceKeys: keys, codeControls: () => controls });
  return { client, calls, localCalls, keys, dir };
}

describe("A5: Code from your phone, honoured by the app relay", () => {
  it("off: no sessions are listed and every code command is refused, bits untouched", async () => {
    const answers = [{ status: 200, json: { accountId: "acct-u1", commands: [{ commandId: "app-c1", kind: "code", body: { action: "sessions", args: {} }, requestedBy: "acct-u1" }], pollMs: 60_000 } }];
    const { client, calls, localCalls } = setup("off", answers);
    client.setIdentity(ID);
    await client.sync();
    await client.sync();
    expect(calls[0].body.code).toEqual({ controls: "view", projects: [], sessions: [] });
    expect(localCalls.filter((c) => c.startsWith("POST"))).toEqual([]);
    expect(calls.flatMap((c) => c.body.results ?? [])).toContainEqual(expect.objectContaining({ commandId: "app-c1", status: "refused", error: "relay_off" }));
    client.stop();
  });

  it("View only: listed with controls view; reads run, a message is refused", async () => {
    const answers = [{ status: 200, json: { accountId: "acct-u1", commands: [
      { commandId: "app-r1", kind: "code", body: { action: "snapshot", args: { sessionId: "s1" } }, requestedBy: "acct-u1" },
      { commandId: "app-w1", kind: "code", body: { action: "message", args: { sessionId: "s1", text: "x" } }, requestedBy: "acct-u1" },
    ], pollMs: 60_000 } }];
    const { client, calls, localCalls } = setup("view", answers);
    client.setIdentity(ID);
    await client.sync();
    await new Promise((r) => setTimeout(r, 20));
    await client.sync();
    expect(calls[0].body.code.controls).toBe("view");
    expect(localCalls.filter((c) => c === "POST /v1/ide/code/remote/command")).toHaveLength(1);
    expect(calls.flatMap((c) => c.body.results ?? [])).toContainEqual(expect.objectContaining({ commandId: "app-w1", status: "refused", error: "view_only" }));
    client.stop();
  });
});

describe("A2: the device secret and the portal's step-up keys", () => {
  it("sends a stable secret kept in a 0600 file, and keeps the step-up keys from the answer", async () => {
    const pair = generateKeyPairSync("ed25519");
    const answer = { status: 200, json: { accountId: "acct-u1", commands: [], pollMs: 60_000, stepUpKeys: [publicKeyBase64(pair.publicKey), "junk"] } };
    const { client, calls, dir } = setup("on", [answer, answer]);
    client.setIdentity(ID);
    await client.sync();
    await client.sync();
    const [a, b] = calls.map((c) => c.headers?.[APP_DEVICE_SECRET_HEADER]);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b).toBe(a);
    expect(statSync(join(dir, "app-relay-device.json")).mode & 0o777).toBe(0o600);
    expect(client.stepUpKeys()).toHaveLength(1);
    expect(client.stepUpKeys()[0].export({ format: "der", type: "spki" })).toEqual(pair.publicKey.export({ format: "der", type: "spki" }));
    client.stop();
  });

  it("moves to a new device id (with its own secret) when another app pinned this one first", async () => {
    const { client, calls } = setup("on", [{ status: 409, json: { error: "device_secret_mismatch" } }]);
    client.setIdentity(ID);
    await client.sync();
    await client.sync();
    expect(calls[0].body.deviceId).toBe("d_mac_00001");
    expect(calls[1].body.deviceId).not.toBe("d_mac_00001");
    expect(calls[1].body.deviceId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(calls[1].headers?.[APP_DEVICE_SECRET_HEADER]).not.toBe(calls[0].headers?.[APP_DEVICE_SECRET_HEADER]);
    expect(client.deviceId).toBe(calls[1].body.deviceId);
    // Signing out leaves under the id it syncs as, with its secret.
    await client.clearIdentity();
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", url: `https://portal.example/portal/api/app/devices/${calls[1].body.deviceId}`, headers: { [APP_DEVICE_SECRET_HEADER]: calls[1].headers?.[APP_DEVICE_SECRET_HEADER] } });
  });
});
