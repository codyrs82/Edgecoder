// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

// Hybrid post-quantum TLS (src/security/pq-tls.ts, docs/security/post-quantum.md).
import { afterEach, describe, expect, it } from "vitest";
import tls from "node:tls";
import type { AddressInfo } from "node:net";
import { Agent, request } from "undici";
import { applyPqTlsDefaults, hybridPqTlsSupported, PQ_TLS_GROUPS, pqTlsStatus, resetPqTlsForTests, tlsGroupsSupported } from "../../src/security/pq-tls.js";

// Test-only self-signed P-256 certificate for "localhost" (no trust is placed in it: rejectUnauthorized is off).
const TEST_KEY =
  "-----BEGIN PRIVATE KEY-----\n" +
  "MIIBeQIBADCCAQMGByqGSM49AgEwgfcCAQEwLAYHKoZIzj0BAQIhAP////8AAAAB\n" +
  "AAAAAAAAAAAAAAAA////////////////MFsEIP////8AAAABAAAAAAAAAAAAAAAA\n" +
  "///////////////8BCBaxjXYqjqT57PrvVV2mIa8ZR0GsMxTsPY7zjw+J9JgSwMV\n" +
  "AMSdNgiG5wSTamZ44ROdJreBn36QBEEEaxfR8uEsQkf4vOblY6RA8ncDfYEt6zOg\n" +
  "9KE5RdiYwpZP40Li/hp/m47n60p8D54WK84zV2sxXs7LtkBoN79R9QIhAP////8A\n" +
  "AAAA//////////+85vqtpxeehPO5ysL8YyVRAgEBBG0wawIBAQQgIpjZMU+dpGxX\n" +
  "taL80+mm9RvT6Ea+ZNrqcFqrwrb0icGhRANCAAT6zkiP2WeMF+LcLv8xnOJGEfyS\n" +
  "weBWvjoAxClmC7Mz4LOKOGYkdEu1FYzJphKAXPalTRpculr78HMhC01uS30h\n" +
  "-----END PRIVATE KEY-----\n";
const TEST_CERT =
  "-----BEGIN CERTIFICATE-----\n" +
  "MIICDjCCAbQCCQCEo94ecZVt2TAKBggqhkjOPQQDAjAUMRIwEAYDVQQDDAlsb2Nh\n" +
  "bGhvc3QwIBcNMjYxMjAzMTcxNzAzWhgPMjEyNjExMDkxNzE3MDNaMBQxEjAQBgNV\n" +
  "BAMMCWxvY2FsaG9zdDCCAUswggEDBgcqhkjOPQIBMIH3AgEBMCwGByqGSM49AQEC\n" +
  "IQD/////AAAAAQAAAAAAAAAAAAAAAP///////////////zBbBCD/////AAAAAQAA\n" +
  "AAAAAAAAAAAAAP///////////////AQgWsY12Ko6k+ez671VdpiGvGUdBrDMU7D2\n" +
  "O848PifSYEsDFQDEnTYIhucEk2pmeOETnSa3gZ9+kARBBGsX0fLhLEJH+Lzm5WOk\n" +
  "QPJ3A32BLeszoPShOUXYmMKWT+NC4v4af5uO5+tKfA+eFivOM1drMV7Oy7ZAaDe/\n" +
  "UfUCIQD/////AAAAAP//////////vOb6racXnoTzucrC/GMlUQIBAQNCAAT6zkiP\n" +
  "2WeMF+LcLv8xnOJGEfySweBWvjoAxClmC7Mz4LOKOGYkdEu1FYzJphKAXPalTRpc\n" +
  "ulr78HMhC01uS30hMAoGCCqGSM49BAMCA0gAMEUCIQDxHF10a/0+WlQOo8agh/D6\n" +
  "/6ichh2K8l1c+gD712PkzAIgFPBI8WddE08MavC5aFKcICvtoEBL36fRquZE6eDX\n" +
  "3VY=\n" +
  "-----END CERTIFICATE-----\n";

const SUPPORTED = hybridPqTlsSupported();

/** A local TLS server that accepts only `groups`; resolves the port. */
async function serverWithGroups(groups: string): Promise<{ port: number; close: () => Promise<void> }> {
  const server = tls.createServer({ key: TEST_KEY, cert: TEST_CERT, ecdhCurve: groups, minVersion: "TLSv1.3" }, (s) => s.end("ok"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as AddressInfo).port, close: () => new Promise((r) => server.close(() => r())) };
}

/** A client handshake with no ecdhCurve option, i.e. with tls.DEFAULT_ECDH_CURVE. */
function handshake(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host: "127.0.0.1", port, servername: "localhost", rejectUnauthorized: false }, () => {
      const proto = s.getProtocol() ?? "";
      s.destroy();
      resolve(proto);
    });
    s.on("error", reject);
  });
}

afterEach(() => resetPqTlsForTests());

describe("pq-tls", () => {
  it("prefers X25519MLKEM768, then X25519, then the NIST curves", () => {
    expect(PQ_TLS_GROUPS.split(":").map((g) => g.replace(/^\*/, ""))).toEqual(["X25519MLKEM768", "X25519", "P-256", "P-384"]);
  });

  it("sets the process default when the runtime supports it, and leaves it alone otherwise", () => {
    const st = applyPqTlsDefaults({});
    expect(pqTlsStatus()).toEqual(st);
    if (SUPPORTED) {
      expect(st).toEqual({ applied: true, groups: PQ_TLS_GROUPS, hybrid: true, source: "default" });
      expect(tls.DEFAULT_ECDH_CURVE).toBe(PQ_TLS_GROUPS);
    } else {
      expect(st).toMatchObject({ applied: false, reason: "unsupported" });
      expect(tls.DEFAULT_ECDH_CURVE).toBe("auto");
    }
  });

  it("is idempotent", () => {
    const a = applyPqTlsDefaults({});
    expect(applyPqTlsDefaults({ EDGECODER_TLS_GROUPS: "auto" })).toBe(a);
  });

  it("EDGECODER_TLS_GROUPS=auto keeps Node's default", () => {
    expect(applyPqTlsDefaults({ EDGECODER_TLS_GROUPS: "auto" })).toMatchObject({ applied: false, reason: "disabled" });
    expect(tls.DEFAULT_ECDH_CURVE).toBe("auto");
  });

  it("an unparseable EDGECODER_TLS_GROUPS is ignored, not fatal", () => {
    expect(applyPqTlsDefaults({ EDGECODER_TLS_GROUPS: "NotAGroup123" })).toMatchObject({ applied: false, reason: "invalid_env" });
    expect(tls.DEFAULT_ECDH_CURVE).toBe("auto");
  });

  it("leaves a default someone else set", () => {
    tls.DEFAULT_ECDH_CURVE = "P-256";
    expect(applyPqTlsDefaults({})).toMatchObject({ applied: false, reason: "overridden", groups: "P-256" });
    expect(tls.DEFAULT_ECDH_CURVE).toBe("P-256");
  });

  it("detects an unparseable groups list", () => {
    expect(tlsGroupsSupported("NotAGroup123")).toBe(false);
    expect(tlsGroupsSupported("X25519")).toBe(true);
  });

  describe.skipIf(!SUPPORTED)("handshakes (runtime with OpenSSL 3.5+)", () => {
    it("negotiates X25519MLKEM768 with a server that accepts nothing else", async () => {
      applyPqTlsDefaults({});
      const srv = await serverWithGroups("X25519MLKEM768");
      try {
        expect(await handshake(srv.port)).toBe("TLSv1.3");
      } finally {
        await srv.close();
      }
    });

    it("falls back to X25519 and to P-256 for servers without ML-KEM", async () => {
      applyPqTlsDefaults({});
      for (const groups of ["X25519", "P-256"]) {
        const srv = await serverWithGroups(groups);
        try {
          expect(await handshake(srv.port)).toBe("TLSv1.3");
        } finally {
          await srv.close();
        }
      }
    });

    it("the undici client (agents -> coordinators, portal -> coordinators) uses it too", async () => {
      applyPqTlsDefaults({});
      const server = tls.createServer({ key: TEST_KEY, cert: TEST_CERT, ecdhCurve: "X25519MLKEM768", minVersion: "TLSv1.3" }, (s) => {
        s.once("data", () => s.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok"));
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const dispatcher = new Agent({ connect: { rejectUnauthorized: false } });
      try {
        const res = await request(`https://127.0.0.1:${(server.address() as AddressInfo).port}/`, { dispatcher });
        expect(res.statusCode).toBe(200);
        expect(await res.body.text()).toBe("ok");
      } finally {
        await dispatcher.close();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it("without it, a client restricted to classical groups can't reach an ML-KEM-only server (the test is meaningful)", async () => {
      const srv = await serverWithGroups("X25519MLKEM768");
      try {
        await expect(
          new Promise((resolve, reject) => {
            const s = tls.connect({ host: "127.0.0.1", port: srv.port, rejectUnauthorized: false, ecdhCurve: "X25519:P-256" }, () => { s.destroy(); resolve(true); });
            s.on("error", reject);
          })
        ).rejects.toThrow();
      } finally {
        await srv.close();
      }
    });
  });
});
