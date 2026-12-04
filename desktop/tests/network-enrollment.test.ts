import { describe, expect, it, vi } from "vitest";
import { claimAction, ensureNetworkEnrollment, type EnrollmentDeps } from "../src/lib/network-enrollment";

type ClaimAnswer = { status: number; body: Record<string, unknown> };
function deps(over: Partial<EnrollmentDeps> & { enrolled?: { nodeId: string; coordinatorUrl: string } | null; claimAnswer?: ClaimAnswer | (() => ClaimAnswer) } = {}) {
  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  const claims: Array<Record<string, unknown>> = [];
  const d: EnrollmentDeps = {
    invoke: (async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      if (cmd === "get_network_enrollment") return over.enrolled ?? null;
      if (cmd === "get_network_node_id") return "desktop-mac-1a2b3c4d";
      if (cmd === "save_network_enrollment") {
        const e = (args as { enrollment: { nodeId: string; coordinatorUrl: string } }).enrollment;
        return { nodeId: e.nodeId, coordinatorUrl: e.coordinatorUrl };
      }
      if (cmd === "get_computer_name") return "Codys-Mac-Studio-2";
      if (cmd === "reset_network_node_id") return "desktop-codys-mac-studio-2-99999999";
      throw new Error(cmd);
    }) as EnrollmentDeps["invoke"],
    fetch: vi.fn(async () => new Response(JSON.stringify({ ok: true, nodeId: "desktop-mac-1a2b3c4d", registrationToken: "f".repeat(64) }), { status: 200 })) as unknown as typeof fetch,
    portal: "https://edgecoder.io/",
    coordinator: "https://coordinator.edgecoder.io",
    sessionToken: "sess",
    // The local IDE server's POST /v1/ide/network/claim (signs with the machine key; the webview never sees it).
    claim: vi.fn(async (input: Record<string, unknown>) => {
      claims.push(input);
      const a = over.claimAnswer ?? { status: 200, body: { ok: true, state: "owned", nodeId: "n1" } };
      return typeof a === "function" ? a() : a;
    }),
    ...over,
  };
  return { d, calls, claims };
}

describe("ensureNetworkEnrollment", () => {
  it("enrolls a verified user's machine once and hands the token to the app", async () => {
    const { d, calls } = deps();
    expect(await ensureNetworkEnrollment({ emailVerified: true }, d)).toEqual({ state: "enrolled", nodeId: "desktop-mac-1a2b3c4d", coordinatorUrl: "https://coordinator.edgecoder.io" });
    const [url, init] = (d.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("https://edgecoder.io/nodes/enroll");
    expect(JSON.parse(init.body)).toEqual({ nodeId: "desktop-mac-1a2b3c4d", nodeKind: "agent", machineName: "Codys-Mac-Studio-2" });
    expect(init.headers.Authorization).toBe("Bearer sess");
    const save = calls.find((c) => c.cmd === "save_network_enrollment");
    expect(save?.args).toEqual({ enrollment: { nodeId: "desktop-mac-1a2b3c4d", registrationToken: "f".repeat(64), coordinatorUrl: "https://coordinator.edgecoder.io", portalUrl: "https://edgecoder.io" } });
  });

  it("already enrolled to the signed-in account: asks the local IDE server to prove the machine, changes nothing", async () => {
    const { d, calls, claims } = deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" } });
    expect(await ensureNetworkEnrollment({ emailVerified: true }, d)).toEqual({ state: "enrolled", nodeId: "n1", coordinatorUrl: "https://c" });
    expect(claims).toEqual([{ portal: "https://edgecoder.io", sessionToken: "sess", machineName: "Codys-Mac-Studio-2" }]);
    // The webview neither reads the machine's token nor calls the portal's claim itself (audit B2).
    expect(calls.some((c) => c.cmd === "get_network_machine_proof")).toBe(false);
    expect(d.fetch).not.toHaveBeenCalled();
    expect(calls.some((c) => c.cmd === "save_network_enrollment")).toBe(false);
  });

  it("enrolled to another account: moves it here silently and restarts the agent on the new token", async () => {
    const { d, calls } = deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" }, claimAnswer: { status: 200, body: { ok: true, state: "moved", nodeId: "n1", registrationToken: "n".repeat(64) } } });
    expect(await ensureNetworkEnrollment({ emailVerified: true }, d)).toEqual({ state: "enrolled", nodeId: "n1", coordinatorUrl: "https://c", moved: true });
    expect(calls.find((c) => c.cmd === "save_network_enrollment")?.args).toEqual({ enrollment: { nodeId: "n1", registrationToken: "n".repeat(64), coordinatorUrl: "https://c", portalUrl: "https://edgecoder.io" } });
  });

  it("the old account has unpaid earnings: asks (without naming it), and moves on confirm", async () => {
    const a = deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" }, claimAnswer: { status: 409, body: { error: "confirm_move", nodeId: "n1" } } });
    expect(await ensureNetworkEnrollment({ emailVerified: true }, a.d)).toEqual({ state: "confirm_move", nodeId: "n1" });
    expect(a.calls.some((c) => c.cmd === "save_network_enrollment")).toBe(false);
    const b = deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" }, claimAnswer: { status: 200, body: { ok: true, state: "moved", nodeId: "n1", registrationToken: "n".repeat(64) } } });
    expect((await ensureNetworkEnrollment({ emailVerified: true }, b.d, { confirmMove: true })).state).toBe("enrolled");
    expect(b.claims[0].confirmMove).toBe(true);
  });

  it("offline, signed out, unverified, no local IDE server, or refused: keeps hosting as is", async () => {
    const offline = deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" }, claimAnswer: { status: 0, body: {} } });
    expect(await ensureNetworkEnrollment({ emailVerified: true }, offline.d)).toEqual({ state: "enrolled", nodeId: "n1", coordinatorUrl: "https://c" });
    const refused = deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" }, claimAnswer: { status: 403, body: { error: "machine_proof_invalid" } } });
    expect(await ensureNetworkEnrollment({ emailVerified: true }, refused.d)).toEqual({ state: "enrolled", nodeId: "n1", coordinatorUrl: "https://c" });
    const signedOut = deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" }, sessionToken: null });
    expect((await ensureNetworkEnrollment({ emailVerified: true }, signedOut.d)).state).toBe("enrolled");
    expect(signedOut.claims).toHaveLength(0);
    const noServer = deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" }, claim: undefined });
    expect((await ensureNetworkEnrollment({ emailVerified: true }, noServer.d)).state).toBe("enrolled");
    const unverified = deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" } });
    expect((await ensureNetworkEnrollment({ emailVerified: false }, unverified.d)).state).toBe("enrolled");
    expect(unverified.claims).toHaveLength(0);
  });

  it("a fresh enrollment pins the machine key right away (owner session)", async () => {
    const { d, claims } = deps();
    expect((await ensureNetworkEnrollment({ emailVerified: true }, d)).state).toBe("enrolled");
    expect(claims).toEqual([{ portal: "https://edgecoder.io", sessionToken: "sess", machineName: "Codys-Mac-Studio-2" }]);
  });

  it("a proposed id owned by another account, with no token on this computer: enrolls under a new id", async () => {
    let n = 0;
    const fetchFn = vi.fn(async () => (n++ === 0
      ? new Response(JSON.stringify({ error: "node_owned_by_another_user" }), { status: 409 })
      : new Response(JSON.stringify({ ok: true, nodeId: "desktop-codys-mac-studio-2-99999999", registrationToken: "f".repeat(64) }), { status: 200 }))) as unknown as typeof fetch;
    const { d, calls } = deps({ fetch: fetchFn });
    expect(await ensureNetworkEnrollment({ emailVerified: true }, d)).toEqual({ state: "enrolled", nodeId: "desktop-codys-mac-studio-2-99999999", coordinatorUrl: "https://coordinator.edgecoder.io" });
    expect(calls.some((c) => c.cmd === "reset_network_node_id")).toBe(true);
  });

  it("waits for a verified email and reports portal refusals", async () => {
    const a = deps();
    expect(await ensureNetworkEnrollment({ emailVerified: false }, a.d)).toEqual({ state: "needs_verified_email" });
    const b = deps({ fetch: vi.fn(async () => new Response(JSON.stringify({ error: "agent_limit_reached" }), { status: 429 })) as unknown as typeof fetch });
    expect(await ensureNetworkEnrollment({ emailVerified: true }, b.d)).toEqual({ state: "error", message: "agent_limit_reached" });
  });
});

describe("claimAction", () => {
  it("maps the portal's answers", () => {
    expect(claimAction(200, { state: "owned", nodeId: "n1" })).toEqual({ kind: "keep" });
    expect(claimAction(200, { state: "moved", nodeId: "n1", registrationToken: "x" })).toEqual({ kind: "save", nodeId: "n1", registrationToken: "x" });
    expect(claimAction(409, { error: "confirm_move", nodeId: "n1" })).toEqual({ kind: "ask", nodeId: "n1" });
    expect(claimAction(0, {})).toEqual({ kind: "keep" });
    expect(claimAction(503, {})).toEqual({ kind: "keep" });
    expect(claimAction(429, { error: "rate_limited" })).toEqual({ kind: "keep" });
    expect(claimAction(403, { error: "email_not_verified" })).toEqual({ kind: "keep" });
    // Uniform refusal (unknown node, no pinned key, bad proof): keep hosting as is, nothing to show.
    expect(claimAction(403, { error: "machine_proof_invalid" })).toEqual({ kind: "keep" });
    expect(claimAction(400, { error: "invalid_request" })).toEqual({ kind: "error", message: "invalid_request" });
  });
});
