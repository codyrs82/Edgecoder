// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The cloud workspace's only way out (docs/cloud-workspaces.md, Phase 2): an HTTP CONNECT proxy on
 * 127.0.0.1 that opens a tunnel only to an allowed host on port 443. nftables in the image lets only
 * this proxy's user reach the internet (and only on 443), so a host that isn't listed here can't be
 * reached at all, whatever runs in the workspace.
 *
 * The proxy resolves the name itself and connects to an address it checked (not loopback, private,
 * link-local, CGNAT, Fly's 6PN or the metadata service), so DNS can't point an allowed name inside.
 * Phase 2a allows GitHub; Phase 2b adds the package registries (`WORKSPACE_EGRESS_PACKAGES=on`).
 *
 * Node builtins only.
 */

import { lookup } from "node:dns/promises";
import { isIP, connect, type Socket } from "node:net";
import { createServer, type IncomingMessage, type Server } from "node:http";

export const GITHUB_HOSTS = ["github.com", "api.github.com", "codeload.github.com", "objects.githubusercontent.com"] as const;
export const PACKAGE_HOSTS = ["registry.npmjs.org", "pypi.org", "files.pythonhosted.org", "crates.io", "static.crates.io", "index.crates.io"] as const;

export function allowedHosts(opts: { packages: boolean }): Set<string> {
  return new Set<string>([...GITHUB_HOSTS, ...(opts.packages ? PACKAGE_HOSTS : [])]);
}

/** An address the workspace may never reach, whatever name led to it. */
export function blockedAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224
    );
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    if (x === "::" || x === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (mapped) return blockedAddress(mapped[1]);
    // ULA (fc00::/7, Fly's 6PN fdaa::/16 among them), link-local, multicast, documentation, NAT64.
    return /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || x.startsWith("ff") || x.startsWith("2001:db8") || x.startsWith("64:ff9b");
  }
  return true;
}

/** host:port of a CONNECT request, when it's an allowed name on 443. */
export function parseConnectTarget(target: string | undefined, allowed: Set<string>): string | null {
  const m = /^([A-Za-z0-9.-]{1,253}):(\d{1,5})$/.exec(target ?? "");
  if (!m) return null;
  const host = m[1].toLowerCase().replace(/\.$/, "");
  if (m[2] !== "443") return null;
  return allowed.has(host) ? host : null;
}

export interface EgressProxyOptions {
  allowed: Set<string>;
  resolve?: (host: string) => Promise<string[]>;
  connectTo?: (ip: string, port: number) => Socket;
  log?: (o: Record<string, unknown>) => void;
}

export function createEgressProxy(o: EgressProxyOptions): Server {
  const resolve = o.resolve ?? (async (h: string) => (await lookup(h, { all: true, verbatim: true })).map((a) => a.address));
  const dial = o.connectTo ?? ((ip: string, port: number) => connect({ host: ip, port }));
  const log = o.log ?? ((x) => console.log(JSON.stringify(x)));
  const server = createServer((_req, res) => {
    // Plain HTTP is never proxied: everything allowed is HTTPS.
    res.writeHead(405, { "content-type": "text/plain" });
    res.end("CONNECT only\n");
  });
  server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    const host = parseConnectTarget(req.url, o.allowed);
    const refuse = (code: number, why: string) => {
      log({ msg: "egress_refused", host: String(req.url ?? "").slice(0, 100), why });
      client.end(`HTTP/1.1 ${code} ${why}\r\n\r\n`);
    };
    if (!host) return refuse(403, "Forbidden");
    resolve(host)
      .then((ips) => {
        const ok = ips.filter((ip) => !blockedAddress(ip));
        if (!ips.length || ok.length !== ips.length) return refuse(403, "Forbidden");
        const upstream = dial(ok[0], 443);
        upstream.once("connect", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        const end = () => {
          upstream.destroy();
          client.destroy();
        };
        upstream.on("error", () => (client.writable ? refuse(502, "Bad Gateway") : end()));
        client.on("error", end);
        upstream.setTimeout(10 * 60_000, end);
      })
      .catch(() => refuse(502, "Bad Gateway"));
  });
  return server;
}
