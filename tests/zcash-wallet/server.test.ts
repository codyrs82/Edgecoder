import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RpcZcashWalletBackend, type BackendNote, type ZcashWalletBackend } from "../../src/zcash-wallet/backend.js";
import { FileAddressRegistry, MemoryAddressRegistry } from "../../src/zcash-wallet/registry.js";
import { buildZcashWalletServer } from "../../src/zcash-wallet/server.js";

// The Zcash wallet service (src/zcash-wallet/): token required, one address per label (indexes never
// reused), notes with the time first seen, and the zcashd-compatible RPC it reads (no spend calls).

const TOKEN = "t".repeat(40);
const auth = { authorization: `Bearer ${TOKEN}` };
const addr = (i: number) => `u1${"q".repeat(70)}${"acdefghjk"[i]}`; // bech32 characters only

function fakeBackend() {
  const derived: number[] = [];
  const notes = new Map<string, BackendNote[]>();
  const b: ZcashWalletBackend = {
    async deriveAddress(index) {
      derived.push(index);
      return addr(index);
    },
    async received(address) {
      return notes.get(address) ?? [];
    },
    async status() {
      return { synced: true, height: 3_000_000 };
    },
  };
  return { b, derived, notes };
}

describe("wallet service", () => {
  it("refuses calls without the token (health is open)", async () => {
    const app = buildZcashWalletServer({ token: TOKEN, network: "main", registry: new MemoryAddressRegistry(), backend: fakeBackend().b });
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/v1/status" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/v1/status", headers: { authorization: "Bearer wrong" } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/v1/status", headers: auth })).json()).toEqual({ network: "main", synced: true, height: 3_000_000 });
  });

  it("one address per label; a new label gets the next index", async () => {
    const f = fakeBackend();
    const app = buildZcashWalletServer({ token: TOKEN, network: "main", registry: new MemoryAddressRegistry(), backend: f.b });
    const post = (label: string) => app.inject({ method: "POST", url: "/v1/addresses", headers: auth, payload: { label, meta: { accountId: "acct-u1" } } });
    const a = (await post("inv-1")).json();
    const again = (await post("inv-1")).json();
    const b = (await post("inv-2")).json();
    expect(a.address).toBe(addr(0));
    expect(again.address).toBe(addr(0));
    expect(b.address).toBe(addr(1));
    expect(f.derived).toEqual([0, 1]);
    expect((await post("bad label!")).statusCode).toBe(400);
  });

  it("refuses an address of the wrong network", async () => {
    const app = buildZcashWalletServer({ token: TOKEN, network: "test", registry: new MemoryAddressRegistry(), backend: fakeBackend().b });
    expect((await app.inject({ method: "POST", url: "/v1/addresses", headers: auth, payload: { label: "inv-1", meta: {} } })).statusCode).toBe(502);
  });

  it("reports notes with when they were first seen (the earlier of first poll and block time)", async () => {
    const f = fakeBackend();
    const now = { t: 1_000_000 };
    const app = buildZcashWalletServer({ token: TOKEN, network: "main", registry: new MemoryAddressRegistry(), backend: f.b, now: () => now.t });
    await app.inject({ method: "POST", url: "/v1/addresses", headers: auth, payload: { label: "inv-1", meta: { quote: { zat: 1 } } } });
    const txid = "ab".repeat(32);
    f.notes.set(addr(0), [{ txid, index: 2, zat: 5_000, confirmations: 0, blockTimeMs: null }]);
    const first = (await app.inject({ method: "GET", url: "/v1/addresses/inv-1", headers: auth })).json();
    expect(first).toMatchObject({ address: addr(0), meta: { quote: { zat: 1 } }, notes: [{ txid, index: 2, zat: 5_000, confirmations: 0, firstSeenMs: 1_000_000 }] });
    now.t += 600_000;
    f.notes.set(addr(0), [{ txid, index: 2, zat: 5_000, confirmations: 10, blockTimeMs: 1_200_000 }]);
    const later = (await app.inject({ method: "GET", url: "/v1/addresses/inv-1", headers: auth })).json();
    expect(later.notes[0]).toMatchObject({ confirmations: 10, firstSeenMs: 1_000_000 });
    expect((await app.inject({ method: "GET", url: "/v1/addresses/nope", headers: auth })).statusCode).toBe(404);
  });
});

describe("file registry", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("keeps indexes and labels across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "zcash-registry-"));
    dirs.push(dir);
    const a = new FileAddressRegistry(dir);
    expect(a.reserveIndex()).toBe(0);
    a.put({ label: "inv-1", address: addr(0), index: 0, meta: {}, createdAtMs: 1, seen: {} });
    a.markSeen("inv-1", { "x:0": 5 });
    const b = new FileAddressRegistry(dir);
    expect(b.reserveIndex()).toBe(1);
    expect(b.get("inv-1")).toMatchObject({ address: addr(0), seen: { "x:0": 5 } });
  });
});

describe("RPC backend", () => {
  it("asks for Orchard addresses and reads received notes (no other calls)", async () => {
    const calls: Array<[string, unknown[]]> = [];
    const rpc = {
      async call<T>(method: string, params: unknown[]): Promise<T> {
        calls.push([method, params]);
        if (method === "z_getaddressforaccount") return { address: addr(7) } as T;
        if (method === "z_listreceivedbyaddress") return [{ txid: "CD".repeat(32), amountZat: 123, actionindex: 1, confirmations: 3, blocktime: 1_700_000_000 }, { txid: "ef".repeat(32), amountZat: 9, outindex: 0, confirmations: 3, change: true }] as T;
        return { blocks: 10, verificationprogress: 1 } as T;
      },
    };
    const b = new RpcZcashWalletBackend(rpc, "0");
    expect(await b.deriveAddress(7)).toBe(addr(7));
    expect(await b.received(addr(7))).toEqual([{ txid: "cd".repeat(32), index: 1, zat: 123, confirmations: 3, blockTimeMs: 1_700_000_000_000 }]);
    expect(await b.status()).toEqual({ synced: true, height: 10 });
    expect(calls.map((c) => c[0])).toEqual(["z_getaddressforaccount", "z_listreceivedbyaddress", "getblockchaininfo"]);
    expect(calls[0][1]).toEqual([0, ["orchard"], 7]);
  });
});
