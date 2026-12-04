import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { claimMachine, loadOrCreateMachineKey } from "../../src/apps/ide/machine-claim.js";
import { verifyNodeClaim } from "../../src/common/node-claim-proof.js";

/**
 * The desktop's half of POST /nodes/claim (audit B1/B2), run by the local IDE server, not the
 * webview: the machine key lives in ~/.edgecoder/machine-key.json (0600) and never leaves the
 * computer; the registration token is read from network.json and sent only to the portal it was
 * issued by, and only to pin the key under the owner's own session.
 */
const TOKEN = "t".repeat(64);
let dir: string;

function writeEnrollment(over: Record<string, string> = {}) {
  writeFileSync(join(dir, "network.json"), JSON.stringify({ nodeId: "desktop-mac-1a2b3c4d", registrationToken: TOKEN, coordinatorUrl: "https://coordinator.edgecoder.io", portalUrl: "https://edgecoder.io", ...over }));
}

type Call = { url: string; init: RequestInit & { headers: Record<string, string> } };
function portal(answer: (url: string, body: Record<string, unknown>) => { status: number; body: unknown }) {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init: Call["init"]) => {
    calls.push({ url, init });
    const a = answer(url, JSON.parse(String(init.body ?? "{}")));
    return new Response(JSON.stringify(a.body), { status: a.status });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}
const challengeAnswer = { status: 200, body: { nonce: "n".repeat(43), accountId: "u-new", audience: "edgecoder-portal:nodes/claim", nodeId: "desktop-mac-1a2b3c4d", expiresAtMs: Date.now() + 60_000 } };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "machine-claim-"));
});

describe("loadOrCreateMachineKey", () => {
  it("creates an Ed25519 key once, private to the user, and keeps it", () => {
    const a = loadOrCreateMachineKey(dir);
    const b = loadOrCreateMachineKey(dir);
    expect(a.publicKeyPem).toContain("BEGIN PUBLIC KEY");
    expect(b).toEqual(a);
    if (process.platform !== "win32") expect(statSync(join(dir, "machine-key.json")).mode & 0o777).toBe(0o600);
  });
});

describe("claimMachine", () => {
  it("signs the portal's challenge with the machine key and sends the token only to pin it", async () => {
    writeEnrollment();
    const key = loadOrCreateMachineKey(dir);
    const p = portal((url) => (url.endsWith("/challenge") ? challengeAnswer : { status: 200, body: { ok: true, state: "owned", nodeId: "desktop-mac-1a2b3c4d" } }));
    const r = await claimMachine({ edgecoderDir: dir, portal: "https://edgecoder.io/", sessionToken: "sess", machineName: "Studio", fetch: p.fetchFn });
    expect(r).toEqual({ status: 200, body: { ok: true, state: "owned", nodeId: "desktop-mac-1a2b3c4d" } });
    expect(p.calls.map((c) => c.url)).toEqual(["https://edgecoder.io/nodes/claim/challenge", "https://edgecoder.io/nodes/claim"]);
    for (const c of p.calls) expect(c.init.headers.Authorization).toBe("Bearer sess");
    const sent = JSON.parse(String(p.calls[1].init.body));
    expect(sent).toMatchObject({ nodeId: "desktop-mac-1a2b3c4d", nonce: challengeAnswer.body.nonce, expiresAtMs: challengeAnswer.body.expiresAtMs, machinePublicKey: key.publicKeyPem, registrationToken: TOKEN, machineName: "Studio" });
    expect(verifyNodeClaim({ nodeId: "desktop-mac-1a2b3c4d", accountId: "u-new", nonce: sent.nonce, expiresAtMs: sent.expiresAtMs }, sent.signature, key.publicKeyPem)).toBe(true);
    // The private key never goes anywhere.
    const priv = JSON.parse(readFileSync(join(dir, "machine-key.json"), "utf8")).privateKeyPem as string;
    for (const c of p.calls) expect(String(c.init.body)).not.toContain(priv.split("\n")[1]);
  });

  it("refuses a portal other than the one the machine was enrolled with (no session token or proof sent)", async () => {
    writeEnrollment();
    const p = portal(() => challengeAnswer);
    const r = await claimMachine({ edgecoderDir: dir, portal: "https://evil.example", sessionToken: "sess", fetch: p.fetchFn });
    expect(r.status).toBe(0);
    expect(p.calls).toHaveLength(0);
  });

  it("not enrolled: nothing to claim", async () => {
    const p = portal(() => challengeAnswer);
    expect((await claimMachine({ edgecoderDir: dir, portal: "https://edgecoder.io", sessionToken: "sess", fetch: p.fetchFn })).status).toBe(0);
    expect(p.calls).toHaveLength(0);
  });

  it("refuses a challenge for another node, and passes the portal's refusals through", async () => {
    writeEnrollment();
    const p = portal(() => ({ status: 200, body: { ...challengeAnswer.body, nodeId: "someone-else" } }));
    expect((await claimMachine({ edgecoderDir: dir, portal: "https://edgecoder.io", sessionToken: "sess", fetch: p.fetchFn })).status).toBe(0);
    expect(p.calls).toHaveLength(1);
    const q = portal((url) => (url.endsWith("/challenge") ? challengeAnswer : { status: 409, body: { error: "confirm_move", nodeId: "desktop-mac-1a2b3c4d" } }));
    expect(await claimMachine({ edgecoderDir: dir, portal: "https://edgecoder.io", sessionToken: "sess", confirmMove: false, fetch: q.fetchFn })).toEqual({ status: 409, body: { error: "confirm_move", nodeId: "desktop-mac-1a2b3c4d" } });
    const rl = portal(() => ({ status: 429, body: { error: "rate_limited" } }));
    expect((await claimMachine({ edgecoderDir: dir, portal: "https://edgecoder.io", sessionToken: "sess", fetch: rl.fetchFn })).status).toBe(429);
  });
});
