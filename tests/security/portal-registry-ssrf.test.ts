import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { createPeerKeys } from "../../src/mesh/peer.js";
import { publicKeyFingerprint } from "../../src/security/key-fingerprint.js";
import { CoordinatorRegistryService, RegistryHealthChecker, admissionProblems, guardedRegistryFetch, type RegistryFetch } from "../../src/portal/coordinator-registry.js";
import { registerRegistryRoutes } from "../../src/portal/coordinator-registry-routes.js";
import { coordinatorUrlAllowed, isPrivateHost } from "../../src/portal/coordinator-url-policy.js";

/*
 * M1: applying to the coordinator registry made the portal fetch <url>/identity for any signed-in
 * account with a verified email and a passkey. The fetch followed redirects and had no address
 * guard, so an attacker's URL could answer 302 to an internal address and read the status back
 * from the failure reason.
 */

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(null)))));
});

describe("coordinator URL policy: IP literals in every spelling", () => {
  it("treats IPv4-mapped IPv6 in hex form as the IPv4 address it is", () => {
    // WHATWG URL parsing rewrites [::ffff:127.0.0.1] to [::ffff:7f00:1].
    expect(new URL("https://[::ffff:127.0.0.1]/").hostname).toBe("[::ffff:7f00:1]");
    for (const h of ["[::ffff:7f00:1]", "::ffff:7f00:1", "[::ffff:a00:1]", "[::ffff:a9fe:a9fe]", "[fdaa::3]", "[64:ff9b::7f00:1]"]) {
      expect(isPrivateHost(h), h).toBe(true);
    }
    expect(isPrivateHost("[2606:4700::1111]")).toBe(false);
    expect(isPrivateHost("1.1.1.1")).toBe(false);
    const policy = { strict: true, allowedHosts: new Set(["[::ffff:7f00:1]", "::ffff:7f00:1"]) };
    expect(coordinatorUrlAllowed("https://[::ffff:127.0.0.1]/", policy)).toBe(false);
  });

  it("refuses private and internal hosts in a community application before any request", () => {
    const k = createPeerKeys("community-ssrf");
    const base = { publicKeyFingerprint: publicKeyFingerprint(k.publicKeyPem), operator: { kind: "community" as const }, admission: { verifiedOperator: true, publishedKey: true, stakeSats: 0 } };
    for (const u of ["https://127.0.0.1", "https://[::ffff:7f00:1]", "https://edgecoder-seed.internal:4303", "https://10.0.0.5", "https://localhost", "https://user:pw@c.example"]) {
      expect(admissionProblems({ ...base, urls: [u] }).some((p) => p.startsWith("url_not_public")), u).toBe(true);
    }
    expect(admissionProblems({ ...base, urls: ["https://c.example"] })).toEqual([]);
  });
});

describe("guardedRegistryFetch", () => {
  const init = () => ({ method: "GET" as const, headers: { accept: "application/json" }, signal: new AbortController().signal });

  it("refuses a host that resolves to a private address, and plain http", async () => {
    let hit = 0;
    const internal = createServer((_req, res) => {
      hit++;
      res.end("{}");
    });
    servers.push(internal);
    await new Promise<void>((r) => internal.listen(0, "127.0.0.1", () => r()));
    const port = (internal.address() as AddressInfo).port;
    await expect(guardedRegistryFetch(`https://127.0.0.1:${port}/identity`, init())).rejects.toThrow();
    await expect(guardedRegistryFetch(`http://127.0.0.1:${port}/identity`, init())).rejects.toThrow();
    await expect(guardedRegistryFetch(`https://localhost:${port}/identity`, init())).rejects.toThrow();
    await expect(guardedRegistryFetch(`https://[::ffff:127.0.0.1]:${port}/identity`, init())).rejects.toThrow();
    expect(hit).toBe(0);
  });
});

describe("registry checks of outside coordinators", () => {
  it("uses the guarded fetch for a community member and never the plain one", async () => {
    const k = createPeerKeys("coord-out");
    const plain: string[] = [];
    const guarded: string[] = [];
    const plainFetch: RegistryFetch = async (url) => {
      plain.push(url);
      throw new Error("plain fetch must not be used for an outside coordinator");
    };
    const publicFetch: RegistryFetch = async (url) => {
      guarded.push(url);
      throw new Error("blocked");
    };
    const checker = new RegistryHealthChecker({ fetch: plainFetch, publicFetch });
    const r = await checker.checkMember({ peerId: k.peerId, publicKeyFingerprint: publicKeyFingerprint(k.publicKeyPem), urls: ["https://evil.example"] }, undefined, { outside: true });
    expect(plain).toEqual([]);
    expect(guarded).toEqual(["https://evil.example/identity"]);
    expect(r.health.status).not.toBe("healthy");
  });

  it("gives one generic reason for every network-level failure (no status oracle)", async () => {
    const k = createPeerKeys("coord-oracle");
    const member = { peerId: k.peerId, publicKeyFingerprint: publicKeyFingerprint(k.publicKeyPem) };
    const answers: Record<string, RegistryFetch> = {
      unreachable: async () => {
        throw new Error("ECONNREFUSED");
      },
      redirect: async () => ({ status: 302, json: async () => ({}) }),
      forbidden: async () => ({ status: 403, json: async () => ({}) }),
      notFound: async () => ({ status: 404, json: async () => ({}) }),
      okButNotIdentity: async () => ({ status: 200, json: async () => ({ hello: "internal service" }) })
    };
    const reasons = new Set<string>();
    for (const f of Object.values(answers)) {
      const r = await new RegistryHealthChecker({ fetch: f, publicFetch: f }).checkUrl(member, "https://evil.example", { outside: true });
      expect(r.ok).toBe(false);
      if (!r.ok) reasons.add(r.reason);
    }
    expect([...reasons]).toEqual(["unreachable_or_invalid"]);
  });

  it("apply: the service checks an applicant's URLs as outside URLs", async () => {
    const k = createPeerKeys("coord-apply");
    const plain: string[] = [];
    const checker = new RegistryHealthChecker({
      fetch: async (url) => {
        plain.push(url);
        return { status: 302, json: async () => ({}) };
      },
      publicFetch: async () => {
        throw new Error("blocked");
      }
    });
    const service = new CoordinatorRegistryService({ checker, operatorAccount: async () => ({ exists: true, emailVerified: true, passkeys: 1 }) });
    const r = await service.apply({ nodeId: k.peerId, publicKeyFingerprint: publicKeyFingerprint(k.publicKeyPem), urls: ["https://evil.example"], region: "sin", contact: "ops@example.org", operatorName: "Op" }, "user-1");
    expect(r.ok).toBe(false);
    expect(plain).toEqual([]);
    if (!r.ok) expect(r.problems).toEqual(["unreachable_or_invalid"]);
  });
});

describe("POST /portal/api/coordinators/registry/apply is rate limited per account", () => {
  it("answers 429 after a few applications in the window", async () => {
    const k = createPeerKeys("coord-rate");
    let probes = 0;
    const checker = new RegistryHealthChecker({
      fetch: async () => {
        probes++;
        throw new Error("down");
      }
    });
    const service = new CoordinatorRegistryService({ checker, operatorAccount: async () => ({ exists: true, emailVerified: true, passkeys: 1 }) });
    const app = Fastify();
    registerRegistryRoutes(app as never, {
      service,
      currentUser: async () => ({ userId: "user-1" }),
      requireAdmin: async () => null
    } as never);
    const body = { nodeId: k.peerId, publicKeyFingerprint: publicKeyFingerprint(k.publicKeyPem), urls: ["https://evil.example"], region: "sin", contact: "ops@example.org", operatorName: "Op" };
    const codes: number[] = [];
    for (let i = 0; i < 8; i++) codes.push((await app.inject({ method: "POST", url: "/portal/api/coordinators/registry/apply", payload: body })).statusCode);
    expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(3);
    expect(codes.slice(0, 5).every((c) => c === 422)).toBe(true);
    expect(probes).toBeLessThanOrEqual(5);
    await app.close();
  });
});
