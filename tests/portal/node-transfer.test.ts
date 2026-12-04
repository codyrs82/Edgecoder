import Fastify from "fastify";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { needsEarningsConfirm, nextMachineName, registerNodeTransferRoutes, type NodeTransferDeps, type UnpaidBalance } from "../../src/portal/routes/node-transfer.js";
import { secureCompare } from "../../src/portal/portal-utils.js";
import type { NodeEnrollment } from "../../src/portal/store.js";

/**
 * POST /nodes/claim: a computer's hosting agent moves to the account signed in on it. The move needs
 * the machine's registration token and a session of the new account; the old account loses the
 * machine and its token; an audit row is written; credited earnings are not touched.
 */
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const OLD_TOKEN = "a".repeat(64);
const NODE = "desktop-mac-example-local-a8fba2b6";

type User = { userId: string; email: string; emailVerified: boolean };
const users: Record<string, User> = {
  old: { userId: "u-old", email: "old@x.io", emailVerified: true },
  new: { userId: "u-new", email: "new@x.io", emailVerified: true },
  unverified: { userId: "u-unv", email: "unv@x.io", emailVerified: false }
};

function node(over: Partial<NodeEnrollment> = {}): NodeEnrollment {
  return { nodeId: NODE, nodeKind: "agent", ownerUserId: "u-old", ownerEmail: "old@x.io", registrationTokenHash: sha(OLD_TOKEN), emailVerified: true, nodeApproved: true, active: true, createdAtMs: 1, updatedAtMs: 1, ...over };
}

describe("POST /nodes/claim", () => {
  let nodes: Map<string, NodeEnrollment>;
  let names: Map<string, { machineName: string | null; setBy: "computer" | "user" | null }>;
  let transfers: Array<Record<string, unknown>>;
  let links: Array<{ agentId: string; userId: string }>;
  let balanceAsked: string[];
  let balance: UnpaidBalance | null;
  let current: User | null;
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    nodes = new Map([[NODE, node()]]);
    names = new Map([[NODE, { machineName: "mac-example", setBy: "computer" }]]);
    transfers = [];
    links = [];
    balanceAsked = [];
    balance = { heldMsat: 0, payableMsat: 0, pendingMsat: 0 };
    current = users.new;
    const store: NonNullable<NodeTransferDeps["store"]> = {
      getNodeEnrollment: async (id) => nodes.get(id) ?? null,
      listNodesByOwner: async (userId) => [...nodes.values()].filter((n) => n.ownerUserId === userId),
      // Mirrors PortalStore.transferNodeEnrollment: only the row the caller proved, in one transaction.
      transferNodeEnrollment: async (i) => {
        const n = nodes.get(i.nodeId);
        if (!n || n.ownerUserId !== i.fromUserId || n.registrationTokenHash !== i.fromTokenHash || n.nodeKind !== "agent") return null;
        const moved = { ...n, ownerUserId: i.toUserId, ownerEmail: i.toEmail, registrationTokenHash: i.newTokenHash, emailVerified: i.toEmailVerified, nodeApproved: i.toEmailVerified, active: i.toEmailVerified };
        nodes.set(i.nodeId, moved);
        transfers.push({ transferId: i.transferId, nodeId: i.nodeId, oldOwnerHash: i.oldOwnerHash, newOwnerUserId: i.toUserId, movedWithUnpaidEarnings: i.movedWithUnpaidEarnings });
        return moved;
      },
      getNodeMachineName: async (id) => names.get(id) ?? null,
      setNodeMachineName: async (id, machineName, setBy) => void names.set(id, { machineName, setBy })
    };
    app = Fastify();
    registerNodeTransferRoutes(app, {
      store,
      getCurrentUser: async () => current,
      sha256Hex: sha,
      secureCompare,
      maxAgents: () => 25,
      unpaidEarnings: async (accountId) => {
        balanceAsked.push(accountId);
        return balance;
      },
      linkOwnership: async (agentId, user) => {
        links.push({ agentId, userId: user.userId });
        return true;
      }
    });
    await app.ready();
  });

  const claim = (payload: Record<string, unknown>) => app.inject({ method: "POST", url: "/nodes/claim", payload: { nodeId: NODE, registrationToken: OLD_TOKEN, ...payload } });

  it("needs a session of the new account", async () => {
    current = null;
    const r = await claim({});
    expect(r.statusCode).toBe(401);
    expect(nodes.get(NODE)!.ownerUserId).toBe("u-old");
  });

  it("needs the machine's proof: a session alone (no token, or a wrong one) moves nothing", async () => {
    expect((await app.inject({ method: "POST", url: "/nodes/claim", payload: { nodeId: NODE } })).statusCode).toBe(400);
    const wrong = await claim({ registrationToken: "b".repeat(64) });
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json().error).toBe("machine_proof_invalid");
    expect(nodes.get(NODE)!.ownerUserId).toBe("u-old");
    expect(transfers).toHaveLength(0);
    expect(links).toHaveLength(0);
  });

  it("moves the machine silently when the old account has nothing unpaid; the old account loses it and its token", async () => {
    const r = await claim({ machineName: "Codys-Mac-Studio-2" });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body).toMatchObject({ ok: true, state: "moved", nodeId: NODE, previousOwnerEmail: "old@x.io", ownershipLinked: true });
    expect(body.registrationToken).toMatch(/^[a-f0-9]{64}$/);
    const moved = nodes.get(NODE)!;
    expect(moved).toMatchObject({ ownerUserId: "u-new", ownerEmail: "new@x.io", registrationTokenHash: sha(body.registrationToken), nodeApproved: true, active: true });
    // The old account's token no longer proves anything; the old account lists no machine.
    expect((await claim({})).statusCode).toBe(403);
    expect([...nodes.values()].filter((n) => n.ownerUserId === "u-old")).toHaveLength(0);
    // Audit: old owner only as a hash, the new owner, the node.
    expect(transfers).toEqual([{ transferId: expect.any(String), nodeId: NODE, oldOwnerHash: sha("u-old"), newOwnerUserId: "u-new", movedWithUnpaidEarnings: false }]);
    // Future earnings: agent_ownership re-pointed at the new account.
    expect(links).toEqual([{ agentId: NODE, userId: "u-new" }]);
    // Credited earnings stay: only the old account's balance was read, nothing written to a ledger.
    expect(balanceAsked).toEqual(["acct-u-old"]);
    // The placeholder name gave way to the computer's real name.
    expect(names.get(NODE)).toEqual({ machineName: "Codys-Mac-Studio-2", setBy: "computer" });
  });

  it("asks first when the old account has unpaid earnings, then moves on confirm", async () => {
    balance = { heldMsat: 5_000, payableMsat: 0, pendingMsat: 0 };
    const ask = await claim({});
    expect(ask.statusCode).toBe(409);
    expect(ask.json()).toEqual({ error: "confirm_move", nodeId: NODE, previousOwnerEmail: "old@x.io" });
    expect(nodes.get(NODE)!.ownerUserId).toBe("u-old");
    const ok = await claim({ confirmMove: true });
    expect(ok.statusCode).toBe(200);
    expect(nodes.get(NODE)!.ownerUserId).toBe("u-new");
    expect(transfers[0].movedWithUnpaidEarnings).toBe(true);
  });

  it("asks when the coordinator cannot say what is unpaid", async () => {
    balance = null;
    expect((await claim({})).json().error).toBe("confirm_move");
  });

  it("already this account's: no move, agent_ownership kept in step", async () => {
    nodes.set(NODE, node({ ownerUserId: "u-new", ownerEmail: "new@x.io" }));
    const r = await claim({});
    expect(r.json()).toEqual({ ok: true, state: "owned", nodeId: NODE });
    expect(transfers).toHaveLength(0);
    expect(balanceAsked).toHaveLength(0);
    expect(links).toEqual([{ agentId: NODE, userId: "u-new" }]);
  });

  it("refuses an unverified account, a coordinator node and a node the portal does not know", async () => {
    current = users.unverified;
    expect((await claim({})).json().error).toBe("email_not_verified");
    current = users.new;
    nodes.set(NODE, node({ nodeKind: "coordinator" }));
    expect((await claim({})).json().error).toBe("not_an_agent");
    nodes.clear();
    expect((await claim({})).statusCode).toBe(404);
    expect(transfers).toHaveLength(0);
  });

  it("never replaces a name the owner set", async () => {
    nodes.set(NODE, node({ ownerUserId: "u-new" }));
    names.set(NODE, { machineName: "Studio", setBy: "user" });
    await claim({ machineName: "Codys-Mac-Studio-2" });
    expect(names.get(NODE)).toEqual({ machineName: "Studio", setBy: "user" });
  });
});

describe("needsEarningsConfirm", () => {
  it("asks when anything is held, payable or in a pending payout, or when unknown", () => {
    expect(needsEarningsConfirm({ heldMsat: 0, payableMsat: 0, pendingMsat: 0 })).toBe(false);
    expect(needsEarningsConfirm({})).toBe(false);
    expect(needsEarningsConfirm({ heldMsat: 1 })).toBe(true);
    expect(needsEarningsConfirm({ payableMsat: 1000 })).toBe(true);
    expect(needsEarningsConfirm({ pendingMsat: 1 })).toBe(true);
    expect(needsEarningsConfirm(null)).toBe(true);
    expect(needsEarningsConfirm({ heldMsat: -5, payableMsat: Number.NaN })).toBe(false);
  });
});

describe("nextMachineName", () => {
  it("replaces placeholders and computer names, never a user-set name, never with a placeholder", () => {
    expect(nextMachineName(null, "Codys-Mac-Studio-2")).toBe("Codys-Mac-Studio-2");
    expect(nextMachineName({ machineName: "mac-example", setBy: "computer" }, "Codys-Mac-Studio-2")).toBe("Codys-Mac-Studio-2");
    expect(nextMachineName({ machineName: "Old name", setBy: "computer" }, "New name")).toBe("New name");
    expect(nextMachineName({ machineName: "Studio", setBy: "user" }, "Codys-Mac-Studio-2")).toBeNull();
    expect(nextMachineName({ machineName: "mac-example", setBy: "user" }, "Codys-Mac-Studio-2")).toBe("Codys-Mac-Studio-2");
    expect(nextMachineName({ machineName: "Studio", setBy: "computer" }, "mac-example.local")).toBeNull();
    expect(nextMachineName({ machineName: "Studio", setBy: "computer" }, "Studio")).toBeNull();
    expect(nextMachineName(null, "  ")).toBeNull();
  });
});
