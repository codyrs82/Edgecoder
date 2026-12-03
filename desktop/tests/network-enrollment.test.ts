import { describe, expect, it, vi } from "vitest";
import { claimAction, ensureNetworkEnrollment, type EnrollmentDeps } from "../src/lib/network-enrollment";

function deps(over: Partial<EnrollmentDeps> & { enrolled?: { nodeId: string; coordinatorUrl: string } | null; proof?: string | null } = {}) {
  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  const d: EnrollmentDeps = {
    invoke: (async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      if (cmd === "get_network_enrollment") return over.enrolled ?? null;
      if (cmd === "get_network_node_id") return "desktop-mac-1a2b3c4d";
      if (cmd === "save_network_enrollment") {
        const e = (args as { enrollment: { nodeId: string; coordinatorUrl: string } }).enrollment;
        return { nodeId: e.nodeId, coordinatorUrl: e.coordinatorUrl };
      }
      if (cmd === "get_network_machine_proof") return over.proof === undefined ? "t".repeat(64) : over.proof;
      if (cmd === "get_computer_name") return "Codys-Mac-Studio-2";
      if (cmd === "reset_network_node_id") return "desktop-codys-mac-studio-2-99999999";
      throw new Error(cmd);
    }) as EnrollmentDeps["invoke"],
    fetch: vi.fn(async () => new Response(JSON.stringify({ ok: true, nodeId: "desktop-mac-1a2b3c4d", registrationToken: "f".repeat(64) }), { status: 200 })) as unknown as typeof fetch,
    portal: "https://edgecoder.io/",
    coordinator: "https://coordinator.edgecoder.io",
    sessionToken: "sess",
    ...over,
  };
  return { d, calls };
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

  it("already enrolled to the signed-in account: checks with the machine's proof and changes nothing", async () => {
    const { d, calls } = deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" }, fetch: vi.fn(async () => new Response(JSON.stringify({ ok: true, state: "owned", nodeId: "n1" }), { status: 200 })) as unknown as typeof fetch });
    expect(await ensureNetworkEnrollment({ emailVerified: true }, d)).toEqual({ state: "enrolled", nodeId: "n1", coordinatorUrl: "https://c" });
    const [url, init] = (d.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("https://edgecoder.io/nodes/claim");
    expect(init.headers.Authorization).toBe("Bearer sess");
    expect(JSON.parse(init.body)).toEqual({ nodeId: "n1", registrationToken: "t".repeat(64), machineName: "Codys-Mac-Studio-2" });
    expect(calls.some((c) => c.cmd === "save_network_enrollment")).toBe(false);
  });

  it("enrolled to another account: moves it here silently and restarts the agent on the new token", async () => {
    const { d, calls } = deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" }, fetch: vi.fn(async () => new Response(JSON.stringify({ ok: true, state: "moved", nodeId: "n1", registrationToken: "n".repeat(64) }), { status: 200 })) as unknown as typeof fetch });
    expect(await ensureNetworkEnrollment({ emailVerified: true }, d)).toEqual({ state: "enrolled", nodeId: "n1", coordinatorUrl: "https://c", moved: true });
    expect(calls.find((c) => c.cmd === "save_network_enrollment")?.args).toEqual({ enrollment: { nodeId: "n1", registrationToken: "n".repeat(64), coordinatorUrl: "https://c", portalUrl: "https://edgecoder.io" } });
  });

  it("the old account has unpaid earnings: asks, and moves on confirm", async () => {
    const fetch409 = vi.fn(async () => new Response(JSON.stringify({ error: "confirm_move", nodeId: "n1", previousOwnerEmail: "old@x.io" }), { status: 409 })) as unknown as typeof fetch;
    const a = deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" }, fetch: fetch409 });
    expect(await ensureNetworkEnrollment({ emailVerified: true }, a.d)).toEqual({ state: "confirm_move", nodeId: "n1", previousOwnerEmail: "old@x.io" });
    expect(a.calls.some((c) => c.cmd === "save_network_enrollment")).toBe(false);
    const b = deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" }, fetch: vi.fn(async () => new Response(JSON.stringify({ ok: true, state: "moved", nodeId: "n1", registrationToken: "n".repeat(64) }), { status: 200 })) as unknown as typeof fetch });
    expect((await ensureNetworkEnrollment({ emailVerified: true }, b.d, { confirmMove: true })).state).toBe("enrolled");
    expect(JSON.parse((b.d.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1].body).confirmMove).toBe(true);
  });

  it("offline, signed out, unverified or without the machine's token: keeps hosting as is", async () => {
    const offline = deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" }, fetch: vi.fn(async () => { throw new Error("offline"); }) as unknown as typeof fetch });
    expect(await ensureNetworkEnrollment({ emailVerified: true }, offline.d)).toEqual({ state: "enrolled", nodeId: "n1", coordinatorUrl: "https://c" });
    for (const d of [deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" }, sessionToken: null }).d, deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" }, proof: null }).d]) {
      expect((await ensureNetworkEnrollment({ emailVerified: true }, d)).state).toBe("enrolled");
      expect(d.fetch).not.toHaveBeenCalled();
    }
    const unverified = deps({ enrolled: { nodeId: "n1", coordinatorUrl: "https://c" } });
    expect((await ensureNetworkEnrollment({ emailVerified: false }, unverified.d)).state).toBe("enrolled");
    expect(unverified.d.fetch).not.toHaveBeenCalled();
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
    expect(claimAction(409, { error: "confirm_move", nodeId: "n1", previousOwnerEmail: "o@x.io" })).toEqual({ kind: "ask", nodeId: "n1", previousOwnerEmail: "o@x.io" });
    expect(claimAction(404, { error: "node_not_found" })).toEqual({ kind: "enroll" });
    expect(claimAction(503, {})).toEqual({ kind: "keep" });
    expect(claimAction(403, { error: "email_not_verified" })).toEqual({ kind: "keep" });
    expect(claimAction(403, { error: "machine_proof_invalid" })).toEqual({ kind: "error", message: "machine_proof_invalid" });
  });
});
