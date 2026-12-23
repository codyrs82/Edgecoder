import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// deploy/lnd-mainnet: the entrypoint's two chain-backend modes (README: "External Bitcoin node").
// The entrypoint runs for real against stub `lnd`/`bitcoind` binaries and a fake bitcoind RPC.
const root = resolve(__dirname, "../..");
const DIR = resolve(root, "deploy/lnd-mainnet");
const ENTRYPOINT = resolve(DIR, "entrypoint.sh");
const read = (p: string) => readFileSync(resolve(DIR, p), "utf8").replace(/\r\n/g, "\n");

const USER = "lnd-edgecoder";
const PASS = "s3cret-Pass_value-0123456789abcdef";
const WALLET = "wallet-pass-do-not-log-42";
const BTC_RPC = "bundled-rpc-pass-do-not-log-77";

type Run = { code: number | null; log: string; args: string[]; conf: string; watch: string };

const listen = (s: HttpServer | TcpServer, host: string) =>
  new Promise<number>((ok, fail) => {
    s.once("error", fail);
    s.listen(0, host, () => ok((s.address() as { port: number }).port));
  });

// Read on every request, so a test can change the node's state while the entrypoint waits.
type RpcOpts = {
  chain?: string;
  pruned?: boolean;
  forbid?: string[];
  user?: string;
  pass?: string;
  blocks?: number;
  headers?: number;
  ibd?: boolean;
};

function fakeRpc(opts: RpcOpts = {}) {
  return createHttpServer(async (req, res) => {
    const want = "Basic " + Buffer.from(`${opts.user ?? USER}:${opts.pass ?? PASS}`).toString("base64");
    if (req.headers.authorization !== want) {
      res.writeHead(401).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const method = (JSON.parse(body || "{}") as { method?: string }).method ?? "";
    // Bitcoin Core's rpcwhitelist: 403 with an empty body.
    if (opts.forbid?.includes(method)) {
      res.writeHead(403).end();
      return;
    }
    // getinfo no longer exists in Bitcoin Core: an allowed call is "method not found".
    if (method === "getinfo") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ result: null, error: { code: -32601, message: "Method not found" }, id: "x" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        result: {
          chain: opts.chain ?? "main",
          blocks: opts.blocks ?? 900000,
          headers: opts.headers ?? 900000,
          initialblockdownload: opts.ibd ?? false,
          pruned: opts.pruned ?? false,
        },
        error: null,
        id: "edgecoder-lnd",
      }),
    );
  });
}

// The scripts run as the image's non-root user and use jq (both in the image). Skip where that
// can't be reproduced: Windows, a root runner (the entrypoint would chown to the image's
// `lightning` user) or a runner without jq (debian-validation's slim container).
const hasJq = (() => {
  try {
    execFileSync("jq", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const canRunScripts = process.platform !== "win32" && process.getuid?.() !== 0 && hasJq;

describe.skipIf(!canRunScripts)("deploy/lnd-mainnet entrypoint", () => {
  let tmp: string;
  let bin: string;
  const servers: (HttpServer | TcpServer)[] = [];

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "lnd-mainnet-"));
    bin = join(tmp, "bin");
    mkdirSync(bin);
    // Stub daemons: record their argv and the config file they were given, then exit.
    for (const name of ["lnd", "bitcoind"]) {
      const p = join(bin, name);
      writeFileSync(
        p,
        '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$OUT/args"\nfor a; do case "$a" in --configfile=*) cp "${a#--configfile=}" "$OUT/conf" ;; -conf=*) cp "${a#-conf=}" "$OUT/conf" ;; esac; done\n',
      );
      chmodSync(p, 0o755);
    }
    // Stub backup watcher: records that the entrypoint started it, then exits.
    const w = join(bin, "scb-watch");
    writeFileSync(w, '#!/bin/sh\nprintf \'%s\' "$SCB_RUN_DIR" > "$OUT/scb-watch"\n');
    chmodSync(w, 0o755);
  });

  afterAll(async () => {
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    rmSync(tmp, { recursive: true, force: true });
  });

  async function serve(host: string, opts?: RpcOpts) {
    const rpc = fakeRpc(opts);
    const zb = createTcpServer((c) => c.end());
    const zt = createTcpServer((c) => c.end());
    servers.push(rpc, zb, zt);
    return { rpc: await listen(rpc, host), zb: await listen(zb, host), zt: await listen(zt, host) };
  }

  function run(arg: string, env: Record<string, string>, timeoutMs = 20000): Promise<Run> {
    const out = mkdtempSync(join(tmp, "run-"));
    return new Promise((done) => {
      const child = spawn("bash", [ENTRYPOINT, arg], {
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: tmp, OUT: out, LND_RUN_DIR: out, BITCOIND_WAIT_INTERVAL: "1", LND_WALLET_PASS: WALLET, ...env },
      });
      let log = "";
      child.stdout.on("data", (d) => (log += d));
      child.stderr.on("data", (d) => (log += d));
      const t = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      child.on("close", (code) => {
        clearTimeout(t);
        const f = (n: string) => (existsSync(join(out, n)) ? readFileSync(join(out, n), "utf8") : "");
        done({ code, log, args: f("args").split("\n").filter(Boolean), conf: f("conf"), watch: f("scb-watch") });
      });
    });
  }

  const external = (host: string, p: { rpc: number; zb: number; zt: number }, br = host) => ({
    BITCOIND_MODE: "external",
    BITCOIND_HOST: host,
    BITCOIND_RPC_PORT: String(p.rpc),
    BITCOIND_ZMQ_BLOCK: `tcp://${br}:${p.zb}`,
    BITCOIND_ZMQ_TX: `tcp://${br}:${p.zt}`,
    BITCOIND_RPC_USER: USER,
    BITCOIND_RPC_PASS: PASS,
  });

  it("parses (bash -n) and stops on errors", () => {
    execFileSync("bash", ["-n", ENTRYPOINT]);
    execFileSync("bash", ["-n", resolve(DIR, "check-backend.sh")]);
    expect(read("entrypoint.sh")).toMatch(/^set -euo pipefail$/m);
    expect(read("check-backend.sh")).toMatch(/^set -euo pipefail$/m);
  });

  it("external mode renders every bitcoind.* setting into the config file, none onto argv", async () => {
    const p = await serve("127.0.0.1");
    const r = await run("lnd", external("127.0.0.1", p));
    expect(r.code, r.log).toBe(0);
    expect(r.conf.split("\n").filter(Boolean)).toEqual([
      "[Bitcoind]",
      `bitcoind.rpchost=127.0.0.1:${p.rpc}`,
      `bitcoind.rpcuser=${USER}`,
      `bitcoind.rpcpass=${PASS}`,
      `bitcoind.zmqpubrawblock=tcp://127.0.0.1:${p.zb}`,
      `bitcoind.zmqpubrawtx=tcp://127.0.0.1:${p.zt}`,
      "bitcoind.estimatemode=ECONOMICAL",
    ]);
    expect(r.args).toContain("--bitcoin.mainnet");
    expect(r.args).toContain("--bitcoin.node=bitcoind");
    expect(r.args.filter((a) => a.startsWith("--bitcoind."))).toEqual([]);
    // An unpruned backend: none of the pruned-node workarounds.
    expect(r.args.join(" ")).not.toMatch(/assumechanvalid|prunednode|pruned/i);
    expect(r.conf).not.toMatch(/assumechanvalid|prunednode/i);
    expect(r.log).toMatch(/ocean-node RPC at 127\.0\.0\.1:\d+ is up: chain=main blocks=900000/);
    // The watchtower client is on, and the channel-backup watcher runs beside lnd.
    expect(r.args).toContain("--wtclient.active");
    expect(r.watch).not.toBe("");
  });

  it("brackets an IPv6 host and derives the ZMQ URLs from it", async () => {
    let p: { rpc: number; zb: number; zt: number };
    try {
      p = await serve("::1");
    } catch {
      return; // no IPv6 loopback on this runner
    }
    const env = { ...external("::1", p), BITCOIND_ZMQ_BLOCK: "", BITCOIND_ZMQ_TX: "" };
    delete (env as Record<string, string>).BITCOIND_ZMQ_BLOCK;
    delete (env as Record<string, string>).BITCOIND_ZMQ_TX;
    const r = await run("lnd", env);
    expect(r.code, r.log).toBe(0);
    expect(r.conf).toContain(`bitcoind.rpchost=[::1]:${p.rpc}\n`);
    expect(r.conf).toContain("bitcoind.zmqpubrawblock=tcp://[::1]:28332\n");
    expect(r.conf).toContain("bitcoind.zmqpubrawtx=tcp://[::1]:28333\n");
  });

  it("accepts DNS names in the ZMQ URLs and writes them unchanged", async () => {
    const p = await serve("127.0.0.1");
    const r = await run("lnd", external("127.0.0.1", p, "localhost"));
    expect(r.code, r.log).toBe(0);
    expect(r.conf).toContain(`bitcoind.zmqpubrawblock=tcp://localhost:${p.zb}\n`);
    expect(r.conf).toContain(`bitcoind.zmqpubrawtx=tcp://localhost:${p.zt}\n`);
  });

  it("waits for the RPC with a clear log, never logging credentials", async () => {
    // Nothing listens on this port at first; the RPC appears after ~2 s.
    const probe = createTcpServer();
    const port = await listen(probe, "127.0.0.1");
    await new Promise((r) => probe.close(r));
    const zb = createTcpServer((c) => c.end());
    const zt = createTcpServer((c) => c.end());
    servers.push(zb, zt);
    const p = { rpc: port, zb: await listen(zb, "127.0.0.1"), zt: await listen(zt, "127.0.0.1") };
    const pending = run("lnd", external("127.0.0.1", p));
    await new Promise((r) => setTimeout(r, 2000));
    const rpc = fakeRpc();
    servers.push(rpc);
    await new Promise<void>((ok) => rpc.listen(port, "127.0.0.1", () => ok()));
    const r = await pending;
    expect(r.code, r.log).toBe(0);
    expect(r.log).toContain(`waiting for ocean-node RPC at 127.0.0.1:${port}`);
    for (const s of [PASS, USER, WALLET]) {
      expect(r.log).not.toContain(s);
      expect(r.args.join("\n")).not.toContain(s);
    }
  });

  it("keeps waiting (and says why) when the credentials are rejected", async () => {
    const p = await serve("127.0.0.1");
    const r = await run("lnd", { ...external("127.0.0.1", p), BITCOIND_RPC_PASS: "wrong-pass-zzz" }, 3500);
    expect(r.code).not.toBe(0); // killed by the test while still waiting
    expect(r.args).toEqual([]);
    expect(r.log).toMatch(/rejected BITCOIND_RPC_USER\/BITCOIND_RPC_PASS \(401\)/);
    expect(r.log).not.toContain("wrong-pass-zzz");
  });

  it("waits (does not start lnd) while the rpcwhitelist blocks methods lnd needs, naming them", async () => {
    const p = await serve("127.0.0.1", { forbid: ["getinfo", "getdeploymentinfo", "getmempoolinfo", "gettxspendingprevout", "uptime"] });
    const r = await run("lnd", external("127.0.0.1", p), 3500);
    expect(r.code).not.toBe(0); // killed by the test while still waiting
    expect(r.args).toEqual([]);
    expect(r.log).toMatch(/rpcwhitelist blocks methods lnd needs: getinfo getdeploymentinfo getmempoolinfo gettxspendingprevout uptime/);
    expect(r.log).not.toContain(PASS);
  });

  it("treats getinfo's \"method not found\" (404) as allowed and starts lnd", async () => {
    const p = await serve("127.0.0.1");
    const r = await run("lnd", external("127.0.0.1", p));
    expect(r.code, r.log).toBe(0);
    expect(r.log).not.toMatch(/rpcwhitelist blocks/);
  });

  it("starts lnd while getpeerinfo stays blocked, with the chain-backend health check off", async () => {
    const p = await serve("127.0.0.1", { forbid: ["getpeerinfo", "getwalletinfo", "getblocktemplate"] });
    const r = await run("lnd", external("127.0.0.1", p));
    expect(r.code, r.log).toBe(0);
    expect(r.log).not.toMatch(/rpcwhitelist blocks/);
    expect(r.args).toContain("--healthcheck.chainbackend.attempts=0");
  });

  it("refuses a backend that is not on mainnet", async () => {
    const p = await serve("127.0.0.1", { chain: "test" });
    const r = await run("lnd", external("127.0.0.1", p));
    expect(r.code).toBe(1);
    expect(r.args).toEqual([]);
    expect(r.log).toMatch(/not mainnet; refusing to start lnd/);
  });

  it("refuses missing settings, the placeholder host and multi-line values", async () => {
    const base = external("127.0.0.1", { rpc: 1, zb: 2, zt: 3 });
    for (const [env, msg] of [
      [{ ...base, BITCOIND_HOST: "" }, /BITCOIND_HOST is not set/],
      [{ ...base, BITCOIND_RPC_PASS: "" }, /BITCOIND_RPC_PASS is not set/],
      [{ ...base, BITCOIND_HOST: "REPLACE_WITH_OCEAN_NODE_6PN_ADDRESS" }, /placeholder/],
      [{ ...base, BITCOIND_RPC_USER: "a\nbitcoind.rpchost=evil" }, /BITCOIND_RPC_USER must be a single line/],
      [{ ...base, BITCOIND_MODE: "both" }, /BITCOIND_MODE must be external or bundled/],
    ] as const) {
      const r = await run("lnd", env as Record<string, string>);
      expect(r.code, r.log).not.toBe(0);
      expect(r.log).toMatch(msg);
      expect(r.args).toEqual([]);
    }
  });

  it("the bitcoind process still runs the pruned node in external mode (the stopped machine is the rollback)", async () => {
    const r = await run("bitcoind", { BITCOIND_MODE: "external", BTC_RPC_PASS: BTC_RPC });
    expect(r.code, r.log).toBe(0);
    expect(r.args).toContain("-prune=50000");
    expect(r.log).not.toContain(BTC_RPC);
  });

  it("check-backend.sh checks the ports and the limited user without printing the credentials", async () => {
    const p = await serve("127.0.0.1");
    const out = await new Promise<{ code: number | null; log: string }>((done) => {
      const child = spawn("bash", [resolve(DIR, "check-backend.sh")], {
        env: { PATH: process.env.PATH, FLY_MACHINE_ID: "test", ...external("127.0.0.1", p) },
      });
      let log = "";
      child.stdout.on("data", (d) => (log += d));
      child.stderr.on("data", (d) => (log += d));
      child.on("close", (code) => done({ code, log }));
    });
    expect(out.code, out.log).toBe(0);
    expect(out.log).toMatch(/ok {4}getblockchaininfo: chain=main blocks=900000/);
    expect(out.log).toMatch(/ok {4}sendrawtransaction/);
    for (const m of ["getinfo", "getdeploymentinfo", "getmempoolinfo", "gettxspendingprevout", "uptime"]) {
      expect(out.log).toMatch(new RegExp(`ok {4}${m}$`, "m"));
    }
    expect(out.log).toMatch(/PASS$/m);
    expect(out.log).not.toContain(PASS);
    expect(out.log).not.toContain(USER);
  });

  it("bundled mode starts lnd exactly as before (sync check skipped with BITCOIND_ALLOW_UNSYNCED=1)", async () => {
    const r = await run("lnd", {
      BITCOIND_MODE: "bundled",
      BTC_RPC_PASS: BTC_RPC,
      FLY_APP_NAME: "edgecoder-lnd",
      LND_EXTERNAL_IP: "37.16.0.48",
      BITCOIND_ALLOW_UNSYNCED: "1",
    });
    expect(r.code, r.log).toBe(0);
    expect(r.log).toMatch(/WARNING: BITCOIND_ALLOW_UNSYNCED=1/);
    const btc = "bitcoind.process.edgecoder-lnd.internal";
    const run_ = r.args[0].slice("--configfile=".length, -"/lnd.conf".length);
    expect(r.args).toEqual([
      `--configfile=${run_}/lnd.conf`,
      "--lnddir=/data",
      "--alias=edgecoder",
      "--bitcoin.mainnet",
      "--bitcoin.node=bitcoind",
      `--bitcoind.rpchost=${btc}:8332`,
      `--bitcoind.zmqpubrawblock=tcp://${btc}:28332`,
      `--bitcoind.zmqpubrawtx=tcp://${btc}:28333`,
      "--bitcoind.estimatemode=ECONOMICAL",
      "--listen=0.0.0.0:9735",
      "--restlisten=[::]:8080",
      "--rpclisten=[::]:10009",
      "--tlsextradomain=lnd.process.edgecoder-lnd.internal",
      "--tlsextradomain=localhost",
      "--externalip=37.16.0.48:9735",
      `--wallet-unlock-password-file=${run_}/wallet.pass`,
      "--wallet-unlock-allow-create",
      "--minchansize=100000",
      "--coop-close-target-confs=6",
      "--wtclient.active",
    ]);
    expect(r.watch).toBe(run_);
    expect(r.conf).toBe(`[Bitcoind]\nbitcoind.rpcuser=edgecoder\nbitcoind.rpcpass=${BTC_RPC}\n`);
    expect(r.log).not.toContain(BTC_RPC);
    expect(r.log).not.toContain(WALLET);
  });

  const bundled = (p: { rpc: number }) => ({
    BITCOIND_MODE: "bundled",
    BTC_RPC_PASS: BTC_RPC,
    BUNDLED_BITCOIND_HOST: "127.0.0.1",
    BUNDLED_BITCOIND_RPC_PORT: String(p.rpc),
    // The ocean-node settings stay in the env after the switch; bundled mode must ignore them.
    BITCOIND_HOST: "fdaa::1",
    BITCOIND_RPC_USER: USER,
    BITCOIND_RPC_PASS: PASS,
  });
  const bundledNode = (o: RpcOpts = {}): RpcOpts => ({ user: "edgecoder", pass: BTC_RPC, pruned: true, ...o });

  it("bundled mode checks the node is synced, then starts lnd against it", async () => {
    const p = await serve("127.0.0.1", bundledNode());
    const r = await run("lnd", bundled(p));
    expect(r.code, r.log).toBe(0);
    expect(r.log).toMatch(/bundled bitcoind RPC at 127\.0\.0\.1:\d+ is synced: chain=main blocks=900000 headers=900000 initialblockdownload=false pruned=true/);
    expect(r.args).toContain(`--bitcoind.rpchost=127.0.0.1:${p.rpc}`);
    expect(r.conf).toBe(`[Bitcoind]\nbitcoind.rpcuser=edgecoder\nbitcoind.rpcpass=${BTC_RPC}\n`);
    for (const s of [BTC_RPC, WALLET, PASS]) expect(r.log).not.toContain(s);
  });

  it("bundled mode waits (does not start lnd) while the node is in initial block download, then starts", async () => {
    const node = bundledNode({ blocks: 880877, headers: 981235, ibd: true });
    const p = await serve("127.0.0.1", node);
    const pending = run("lnd", { ...bundled(p), BITCOIND_WAIT_INTERVAL: "1" });
    await new Promise((r) => setTimeout(r, 2500));
    Object.assign(node, { blocks: 981235, ibd: false });
    const r = await pending;
    expect(r.code, r.log).toBe(0);
    expect(r.log).toMatch(/waiting for bundled bitcoind to sync before starting lnd: chain=main blocks=880877 headers=981235 initialblockdownload=true/);
    expect(r.log).toMatch(/is synced: chain=main blocks=981235 headers=981235/);
    expect(r.log).not.toContain(BTC_RPC);
  });

  it("bundled mode keeps waiting while blocks trail headers by more than BITCOIND_MAX_BEHIND", async () => {
    const p = await serve("127.0.0.1", bundledNode({ blocks: 981230, headers: 981235 }));
    const r = await run("lnd", bundled(p), 3500);
    expect(r.code).not.toBe(0); // killed by the test while still waiting
    expect(r.args).toEqual([]);
    expect(r.log).toMatch(/waiting for bundled bitcoind to sync/);
    // ...and accepts the same node with a wider threshold.
    const ok = await run("lnd", { ...bundled(p), BITCOIND_MAX_BEHIND: "5" });
    expect(ok.code, ok.log).toBe(0);
  });

  it("bundled mode refuses a node that is not on mainnet, and says when BTC_RPC_PASS is rejected", async () => {
    const t = await serve("127.0.0.1", bundledNode({ chain: "test" }));
    const r = await run("lnd", bundled(t));
    expect(r.code).toBe(1);
    expect(r.args).toEqual([]);
    expect(r.log).toMatch(/bundled bitcoind .* not mainnet; refusing to start lnd/);
    const w = await serve("127.0.0.1", bundledNode({ pass: "some-other-pass" }));
    const r2 = await run("lnd", bundled(w), 3500);
    expect(r2.args).toEqual([]);
    expect(r2.log).toMatch(/rejected rpcuser edgecoder \/ BTC_RPC_PASS \(401\)/);
    expect(r2.log).not.toContain(BTC_RPC);
  });

  it("check-backend.sh --bundled checks the bundled node's sync with BTC_RPC_PASS, without printing it", async () => {
    const check = (p: { rpc: number; zb: number; zt: number }) =>
      new Promise<{ code: number | null; log: string }>((done) => {
        const child = spawn(
          "bash",
          [resolve(DIR, "check-backend.sh"), "--bundled", "--host", "127.0.0.1", "--rpc-port", String(p.rpc), "--zmq-block", `tcp://127.0.0.1:${p.zb}`, "--zmq-tx", `tcp://127.0.0.1:${p.zt}`],
          { env: { PATH: process.env.PATH, FLY_MACHINE_ID: "test", ...external("127.0.0.1", p), BTC_RPC_PASS: BTC_RPC } },
        );
        let log = "";
        child.stdout.on("data", (d) => (log += d));
        child.stderr.on("data", (d) => (log += d));
        child.on("close", (code) => done({ code, log }));
      });
    const good = await check(await serve("127.0.0.1", bundledNode()));
    expect(good.code, good.log).toBe(0);
    expect(good.log).toMatch(/ok {4}getblockchaininfo: chain=main blocks=900000 headers=900000 initialblockdownload=false pruned=true/);
    expect(good.log).not.toMatch(/rpcwhitelist/);
    expect(good.log).toMatch(/PASS$/m);
    const syncing = await check(await serve("127.0.0.1", bundledNode({ blocks: 880877, headers: 981235, ibd: true })));
    expect(syncing.code).toBe(1);
    expect(syncing.log).toMatch(/FAIL {2}still in initial block download/);
    expect(syncing.log).toMatch(/FAIL {2}100358 blocks behind its headers/);
    for (const o of [good, syncing]) expect(o.log).not.toContain(BTC_RPC);
  });

  it("bundled mode starts the pruned bitcoind exactly as before", async () => {
    const r = await run("bitcoind", { BITCOIND_MODE: "bundled", BTC_RPC_PASS: BTC_RPC });
    expect(r.code, r.log).toBe(0);
    expect(r.args.slice(1)).toEqual([
      "-datadir=/data",
      "-printtoconsole",
      "-server",
      "-prune=50000",
      "-dbcache=2000",
      "-rpcbind=127.0.0.1",
      "-rpcbind=[::]",
      "-rpcallowip=127.0.0.1",
      "-rpcallowip=fdaa::/16",
      "-zmqpubrawblock=tcp://[::]:28332",
      "-zmqpubrawtx=tcp://[::]:28333",
      "-listen=0",
      "-discover=0",
    ]);
    expect(r.conf).toBe(`rpcuser=edgecoder\nrpcpassword=${BTC_RPC}\n`);
  });
});

describe("deploy/lnd-mainnet fly config", () => {
  const ext = read("fly.toml");
  const host = "fdaa:ec:ae3e:a7b:9016:7eba:d6ac:1b02";

  it("is bundled mode (the app's own bitcoind)", () => {
    expect(ext).toMatch(/^app = "edgecoder-lnd"$/m);
    expect(ext).toMatch(/^\s*BITCOIND_MODE = "bundled"$/m);
    expect(ext.match(/^\s*BITCOIND_MODE\s*=/gm)).toHaveLength(1);
    // The README runbook deploys the lnd group only, so the syncing bitcoind machine is not reset.
    expect(read("README.md")).toContain("fly deploy --config fly.toml --process-groups lnd --remote-only");
  });

  it("keeps the external settings for the rollback: ocean-node's 6PN address, ZMQ by the peer's DNS name (no IPv6 brackets)", () => {
    expect(ext).toContain(`BITCOIND_HOST = "${host}"`);
    expect(ext).toMatch(/^\s*BITCOIND_RPC_PORT = "8332"$/m);
    expect(ext).toContain(`BITCOIND_ZMQ_BLOCK = "tcp://ocean-node-lnd._peer.internal:28332"`);
    expect(ext).toContain(`BITCOIND_ZMQ_TX = "tcp://ocean-node-lnd._peer.internal:28333"`);
    // lnd v0.21.8 fails on a bracketed IPv6 ZMQ URL ("missing ']' in address").
    expect(ext).not.toMatch(/BITCOIND_ZMQ_(BLOCK|TX) = "tcp:\/\/\[/);
    expect(ext).toMatch(/^\s*BITCOIND_ESTIMATEMODE = "ECONOMICAL"$/m);
    expect(ext).not.toMatch(/REPLACE_WITH/);
  });

  it("keeps the bitcoind process group, volume and size so no deploy can destroy that machine", () => {
    expect(ext).toMatch(/^\[processes\]\n\s+bitcoind = "bitcoind"\n\s+lnd = "lnd"\n/m);
    expect(ext).toMatch(/source = "btcdata"\n\s+destination = "\/data"\n\s+initial_size = "80gb"\n\s+processes = \["bitcoind"\]/);
    expect(ext).toMatch(/source = "lnddata"/);
    expect(ext).toMatch(/processes = \["bitcoind"\]\n\s+size = "shared-cpu-4x"/);
    // The switch keeps the current lnd size.
    expect(ext).toMatch(/size = "shared-cpu-2x"\n\s+memory = "2gb"/);
    expect(existsSync(resolve(DIR, "fly.bundled.toml"))).toBe(false);
  });

  it("holds no secrets", () => {
    expect(ext).not.toMatch(/^\s*(BITCOIND_RPC_USER|BITCOIND_RPC_PASS|LND_WALLET_PASS|BTC_RPC_PASS)\s*=/m);
  });

  it("the image ships the pre-flight script", () => {
    expect(read("Dockerfile")).toMatch(/^COPY --chmod=0755 check-backend\.sh \/usr\/local\/bin\/check-backend$/m);
    expect(ext).toMatch(/dockerfile = "Dockerfile"/);
  });

  it("check-backend.sh never echoes the credentials", () => {
    const code = read("check-backend.sh").split("\n").filter((l) => !/^\s*#/.test(l));
    for (const line of code.filter((l) => /\b(echo|ok|bad)\b/.test(l))) {
      expect(line).not.toMatch(/\$\{?BITCOIND_RPC_(USER|PASS)\b(?!:-\})/);
    }
  });
});

// scb-watch: channel.backup -> local history (last N) and, when configured, an S3 bucket.
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("deploy/lnd-mainnet scb-watch", () => {
  const WATCH = resolve(DIR, "scb-watch.sh");
  const KEY_ID = "tid_access_key_example";
  const SECRET = "tsec_secret-do-not-log-123";
  type Req = { method: string; url: string; auth: string; sha: string; body: Buffer };
  let tmp: string;
  let s3: HttpServer;
  let port = 0;
  let reqs: Req[] = [];
  let status = 200;

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "scb-watch-"));
    s3 = createHttpServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      reqs.push({
        method: req.method ?? "",
        url: req.url ?? "",
        auth: String(req.headers.authorization ?? ""),
        sha: String(req.headers["x-amz-content-sha256"] ?? ""),
        body: Buffer.concat(chunks),
      });
      res.writeHead(req.method === "DELETE" && status === 200 ? 204 : status).end();
    });
    port = await listen(s3, "127.0.0.1");
  });

  afterAll(async () => {
    await new Promise((r) => s3.close(r));
    rmSync(tmp, { recursive: true, force: true });
  });

  function once(dir: string, env: Record<string, string> = {}) {
    return new Promise<{ code: number | null; log: string }>((done) => {
      const child = spawn("bash", [WATCH], {
        env: {
          PATH: process.env.PATH,
          SCB_WATCH_ONCE: "1",
          SCB_PATH: join(dir, "channel.backup"),
          SCB_HISTORY_DIR: join(dir, "hist"),
          SCB_RUN_DIR: dir,
          ...env,
        },
      });
      let log = "";
      child.stdout.on("data", (d) => (log += d));
      child.stderr.on("data", (d) => (log += d));
      child.on("close", (code) => done({ code, log }));
    });
  }
  const history = (dir: string) =>
    execFileSync("ls", ["-1", join(dir, "hist")], { encoding: "utf8" })
      .split("\n")
      .filter((n) => /^channel-.*\.backup$/.test(n));
  const s3env = () => ({
    SCB_S3_ENDPOINT: `http://127.0.0.1:${port}`,
    SCB_S3_BUCKET: "edgecoder-lnd-scb",
    SCB_S3_ACCESS_KEY_ID: KEY_ID,
    SCB_S3_SECRET_ACCESS_KEY: SECRET,
  });

  it("parses (bash -n), and the image installs it", () => {
    execFileSync("bash", ["-n", WATCH]);
    expect(read("scb-watch.sh")).toMatch(/^set -euo pipefail$/m);
    expect(read("Dockerfile")).toMatch(/^COPY --chmod=0755 scb-watch\.sh \/usr\/local\/bin\/scb-watch$/m);
  });

  it("without S3 settings keeps a local copy per change, says it is not shipping, and skips unchanged files", async () => {
    const dir = mkdtempSync(join(tmp, "local-"));
    let r = await once(dir); // no channel.backup yet: nothing to do
    expect(r.code, r.log).toBe(0);
    expect(r.log).toMatch(/NOT shipping off the node/);
    writeFileSync(join(dir, "channel.backup"), "scb-v1");
    r = await once(dir);
    expect(r.code, r.log).toBe(0);
    expect(history(dir)).toHaveLength(1);
    r = await once(dir);
    expect(history(dir)).toHaveLength(1);
    expect(r.log).not.toMatch(/changed/);
  });

  it("keeps only the newest SCB_HISTORY_KEEP copies", async () => {
    const dir = mkdtempSync(join(tmp, "keep-"));
    mkdirSync(join(dir, "hist"));
    for (let i = 1; i <= 5; i++) writeFileSync(join(dir, "hist", `channel-2026010${i}T000000Z.backup`), `old${i}`);
    writeFileSync(join(dir, "channel.backup"), "scb-new");
    const r = await once(dir, { SCB_HISTORY_KEEP: "3" });
    expect(r.code, r.log).toBe(0);
    const h = history(dir);
    expect(h).toHaveLength(3);
    expect(h).toContain("channel-20260105T000000Z.backup");
    expect(h).not.toContain("channel-20260103T000000Z.backup");
    expect(readFileSync(join(dir, "hist", h.sort().at(-1)!), "utf8")).toBe("scb-new");
  });

  it("uploads each change (latest + timestamped history), signed, without logging or passing the secret on argv", async () => {
    const dir = mkdtempSync(join(tmp, "s3-"));
    reqs = [];
    status = 200;
    writeFileSync(join(dir, "channel.backup"), "scb-encrypted-bytes");
    const r = await once(dir, s3env());
    expect(r.code, r.log).toBe(0);
    const puts = reqs.filter((q) => q.method === "PUT");
    expect(puts.map((q) => q.url)).toEqual([
      expect.stringMatching(/^\/edgecoder-lnd-scb\/edgecoder-lnd\/history\/channel-\d{8}T\d{6}Z\.backup$/),
      "/edgecoder-lnd-scb/edgecoder-lnd/channel.backup",
    ]);
    for (const q of puts) {
      expect(q.body.toString()).toBe("scb-encrypted-bytes");
      expect(q.auth).toMatch(new RegExp(`^AWS4-HMAC-SHA256 Credential=${KEY_ID}/\\d{8}/auto/s3/aws4_request`));
      expect(q.sha).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(r.log).toMatch(/uploaded channel-.* to s3 bucket edgecoder-lnd-scb/);
    expect(r.log).not.toContain(SECRET);
    expect(readFileSync(join(dir, "scb-s3.conf"), "utf8")).toContain(SECRET); // in the run dir, not argv
    expect(read("scb-watch.sh")).not.toMatch(/--user\b|-u "\$SCB_S3/);
    // Unchanged: no new upload.
    reqs = [];
    await once(dir, s3env());
    expect(reqs).toEqual([]);
  });

  it("retries a failed upload on the next pass", async () => {
    const dir = mkdtempSync(join(tmp, "retry-"));
    reqs = [];
    status = 503;
    writeFileSync(join(dir, "channel.backup"), "scb-retry");
    let r = await once(dir, s3env());
    expect(r.code, r.log).toBe(0);
    expect(r.log).toMatch(/failed \(HTTP 503\); retrying next poll/);
    status = 200;
    reqs = [];
    r = await once(dir, s3env());
    expect(reqs.filter((q) => q.method === "PUT")).toHaveLength(2);
    expect(history(dir)).toHaveLength(1);
  });

  it("deletes remote history copies that fell out of the local last-N", async () => {
    const dir = mkdtempSync(join(tmp, "prune-"));
    status = 200;
    for (let i = 1; i <= 3; i++) {
      writeFileSync(join(dir, "channel.backup"), `scb-${i}`);
      await once(dir, { ...s3env(), SCB_HISTORY_KEEP: "2" });
      await new Promise((r) => setTimeout(r, 1100)); // distinct timestamps
    }
    const deletes = reqs.filter((q) => q.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0].url).toMatch(/\/history\/channel-\d{8}T\d{6}Z\.backup$/);
    expect(readFileSync(join(dir, "hist", ".remote"), "utf8").trim().split("\n")).toEqual(history(dir).sort());
  });

  it("refuses partial S3 settings", async () => {
    const dir = mkdtempSync(join(tmp, "partial-"));
    const r = await once(dir, { ...s3env(), SCB_S3_SECRET_ACCESS_KEY: "" });
    expect(r.code).toBe(2);
    expect(r.log).toMatch(/SCB_S3_SECRET_ACCESS_KEY is not set/);
  });
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("deploy/lnd-mainnet lnc wrapper", () => {
  function lnc(...args: string[]) {
    const tmp = mkdtempSync(join(tmpdir(), "lnc-"));
    writeFileSync(join(tmp, "lncli"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n");
    chmodSync(join(tmp, "lncli"), 0o755);
    const out = execFileSync("bash", [resolve(DIR, "lncli.sh"), ...args], { env: { PATH: `${tmp}:${process.env.PATH}` }, encoding: "utf8" });
    rmSync(tmp, { recursive: true, force: true });
    return out.split("\n").filter(Boolean);
  }

  it("defaults to lnd's IPv6 gRPC listener ([::1]:10009)", () => {
    expect(lnc("getinfo")).toEqual(["--lnddir=/data", "--network=mainnet", "--rpcserver=[::1]:10009", "getinfo"]);
  });

  it("leaves an explicit --rpcserver alone", () => {
    expect(lnc("--rpcserver=localhost:10009", "getinfo")).toEqual(["--lnddir=/data", "--network=mainnet", "--rpcserver=localhost:10009", "getinfo"]);
  });
});

// deploy/lnd-mainnet/tower: EdgeCoder's own watchtower (not created until the owner approves it).
describe("deploy/lnd-mainnet/tower", () => {
  const toml = read("tower/fly.toml");
  const df = read("tower/Dockerfile");
  const entry = read("tower/entrypoint.sh");

  it("is its own app, in a different region from the node, with its own volume and no public service", () => {
    expect(toml).toMatch(/^app = "edgecoder-lnd-tower"$/m);
    expect(toml).toMatch(/^primary_region = "iad"$/m);
    expect(read("fly.toml")).toMatch(/^primary_region = "ord"/m);
    expect(toml).toMatch(/source = "towerdata"/);
    expect(toml).not.toMatch(/^\s*\[\[services\]\]|^\s*\[http_service\]/m);
  });

  it("runs the same pinned LND release as the node", () => {
    const pin = (s: string) => s.match(/^FROM (lightninglabs\/lnd:\S+@sha256:[0-9a-f]{64})/m)?.[1];
    expect(pin(df)).toBeDefined();
    expect(pin(df)).toBe(pin(read("Dockerfile")));
  });

  it("is a watchtower server only: neutrino, no P2P, no REST, gRPC on loopback, tower on 9911", () => {
    execFileSync("sh", ["-n", resolve(DIR, "tower/entrypoint.sh")]);
    for (const flag of ["--bitcoin.mainnet", "--bitcoin.node=neutrino", "--fee.url=", "--noseedbackup", "--nolisten", "--norest", "--rpclisten=[::1]:10009", "--watchtower.active", "--watchtower.listen=[::]:9911"]) {
      expect(entry).toContain(flag);
    }
    expect(entry.replace(/^#.*$/gm, "")).not.toMatch(/ocean-node|bitcoind\./);
  });
});
