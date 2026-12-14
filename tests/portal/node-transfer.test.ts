import Fastify from "fastify";
import { createHash, generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { needsEarningsConfirm, nextMachineName, registerNodeTransferRoutes, type NodeTransferDeps, type UnpaidBalance } from "../../src/portal/routes/node-transfer.js";
import { NODE_CLAIM_AUDIENCE, nodeClaimMessage, signNodeClaim } from "../../src/common/node-claim-proof.js";
import { secureCompare } from "../../src/portal/portal-utils.js";
import type { NodeEnrollment } from "../../src/portal/store.js";

/**
 * POST /nodes/claim: a computer's hosting agent moves to the account signed in on it.
 *
 * Proof of the machine is a signature, with the machine's own key (~/.edgecoder/machine-key.json,
 * never sent anywhere), over a portal nonce bound to the node, the new account and an expiry. The
 * key is pinned on the enrollment by the owner's own app (owner session + the current registration
 * token). The registration token alone proves nothing: every coordinator the agent registers with
 * receives it (audit B1).
 */
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const OLD_TOKEN = "a".repeat(64);
const NODE = "desktop-mac-example-local-a8fba2b6";

function edKeys() {
  const k = generateKeyPairSync("ed25519");
  return { publicKeyPem: k.publicKey.export({ type: "spki", format: "pem" }).toString(), privateKeyPem: k.privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
}
const machine = edKeys();
const other = edKeys();

type User = { userId: string; email: string; emailVerified: boolean };
const users: Record<string, User> = {
  old: { userId: "u-old", email: "old@x.io", emailVerified: true },
  new: { userId: "u-new", email: "new@x.io", emailVerified: true },
  unverified: { userId: "u-unv", email: "unv@x.io", emailVerified: false }
};

function node(over: Partial<NodeEnrollment> = {}): NodeEnrollment {
  return { nodeId: NODE, nodeKind: "agent", ownerUserId: "u-old", ownerEmail: "old@x.io", registrationTokenHash: sha(OLD_TOKEN), machineKeyPem: machine.publicKeyPem, emailVerified: true, nodeApproved: true, active: true, createdAtMs: 1, updatedAtMs: 1, ...over };
}

describe("POST /nodes/claim", () => {
  let nodes: Map<string, NodeEnrollment>;
  let names: Map<string, { machineName: string | null; setBy: "computer" | "user" | null }>;
  let rows: Map<string, { state: unknown; version: number }>;
  let transfers: Array<Record<string, unknown>>;
  let links: Array<{ agentId: string; userId: string }>;
  let notices: Array<{ email: string; nodeId: string; machineName: string | null }>;
  let balanceAsked: string[];
  let balance: UnpaidBalance | null;
  let current: User | null;
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    nodes = new Map([[NODE, node()]]);
    names = new Map([[NODE, { machineName: "mac-example", setBy: "computer" }]]);
    rows = new Map();
    transfers = [];
    links = [];
    notices = [];
    balanceAsked = [];
    balance = { heldMsat: 0, payableMsat: 0, pendingMsat: 0 };
    current = users.new;
    const store: NonNullable<NodeTransferDeps["store"]> = {
      getNodeEnrollment: async (id) => nodes.get(id) ?? null,
      listNodesByOwner: async (userId) => [...nodes.values()].filter((n) => n.ownerUserId === userId),
      // Mirrors PortalStore.transferNodeEnrollment: only the row whose pinned key signed, in one transaction.
      transferNodeEnrollment: async (i) => {
        const n = nodes.get(i.nodeId);
        if (!n || n.ownerUserId !== i.fromUserId || n.machineKeyPem !== i.fromMachineKeyPem || n.nodeKind !== "agent") return null;
        const moved = { ...n, ownerUserId: i.toUserId, ownerEmail: i.toEmail, registrationTokenHash: i.newTokenHash, emailVerified: i.toEmailVerified, nodeApproved: n.nodeApproved && i.toEmailVerified, active: n.nodeApproved && i.toEmailVerified };
        nodes.set(i.nodeId, moved);
        transfers.push({ transferId: i.transferId, nodeId: i.nodeId, oldOwnerHash: i.oldOwnerHash, newOwnerUserId: i.toUserId, movedWithUnpaidEarnings: i.movedWithUnpaidEarnings });
        return moved;
      },
      pinNodeMachineKey: async (i) => {
        const n = nodes.get(i.nodeId);
        if (!n || n.ownerUserId !== i.ownerUserId || n.registrationTokenHash !== i.registrationTokenHash) return false;
        nodes.set(i.nodeId, { ...n, machineKeyPem: i.machineKeyPem });
        return true;
      },
      getNodeMachineName: async (id) => names.get(id) ?? null,
      setNodeMachineName: async (id, machineName, setBy) => void names.set(id, { machineName, setBy }),
      getKeyedRow: async (key) => (rows.has(key) ? structuredClone(rows.get(key)!) : null),
      compareAndSetKeyedRow: async (key, expected, state) => {
        const cur = rows.get(key);
        if ((cur?.version ?? null) !== expected) return null;
        const version = (cur?.version ?? 0) + 1;
        rows.set(key, { state: structuredClone(state), version });
        return version;
      }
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
      },
      notifyPreviousOwner: async (n) => void notices.push(n)
    });
    await app.ready();
  });

  const challenge = async (nodeId = NODE) => {
    const r = await app.inject({ method: "POST", url: "/nodes/claim/challenge", payload: { nodeId } });
    return { status: r.statusCode, body: r.json() as { nonce: string; accountId: string; audience: string; nodeId: string; expiresAtMs: number } };
  };
  /** The desktop's whole claim: a challenge, then the signed claim. */
  const claim = async (extra: Record<string, unknown> = {}, key = machine.privateKeyPem) => {
    const c = await challenge((extra.nodeId as string) ?? NODE);
    expect(c.status).toBe(200);
    const { nonce, accountId, expiresAtMs } = c.body;
    const signature = signNodeClaim({ nodeId: (extra.nodeId as string) ?? NODE, accountId, nonce, expiresAtMs }, key);
    return app.inject({ method: "POST", url: "/nodes/claim", payload: { nodeId: NODE, nonce, expiresAtMs, signature, ...extra } });
  };

  it("the challenge is bound to this account and node, with a short expiry", async () => {
    const c = await challenge();
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ accountId: "u-new", audience: NODE_CLAIM_AUDIENCE, nodeId: NODE });
    expect(c.body.nonce).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(c.body.expiresAtMs - Date.now()).toBeGreaterThan(0);
    expect(c.body.expiresAtMs - Date.now()).toBeLessThanOrEqual(5 * 60_000);
    expect(nodeClaimMessage({ nodeId: NODE, accountId: "u-new", nonce: "n", expiresAtMs: 5 })).toBe(`${NODE_CLAIM_AUDIENCE}\n${NODE}\nu-new\nn\n5`);
  });

  it("needs a session of the new account", async () => {
    current = null;
    expect((await app.inject({ method: "POST", url: "/nodes/claim/challenge", payload: { nodeId: NODE } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/nodes/claim", payload: { nodeId: NODE, nonce: "x".repeat(32), expiresAtMs: 1, signature: "AA==" } })).statusCode).toBe(401);
    expect(nodes.get(NODE)!.ownerUserId).toBe("u-old");
  });

  it("B1: the registration token (which every coordinator receives) is not proof", async () => {
    const r = await app.inject({ method: "POST", url: "/nodes/claim", payload: { nodeId: NODE, registrationToken: OLD_TOKEN } });
    expect(r.statusCode).toBe(400);
    // Token plus a signature by any key other than the pinned one: refused.
    const wrong = await claim({ registrationToken: OLD_TOKEN, machinePublicKey: other.publicKeyPem }, other.privateKeyPem);
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json()).toEqual({ error: "machine_proof_invalid" });
    expect(nodes.get(NODE)!).toMatchObject({ ownerUserId: "u-old", machineKeyPem: machine.publicKeyPem });
    expect(transfers).toHaveLength(0);
    expect(links).toHaveLength(0);
  });

  it("refuses a replayed, expired, foreign or tampered challenge", async () => {
    const c = await challenge();
    const { nonce, accountId, expiresAtMs } = c.body;
    const signature = signNodeClaim({ nodeId: NODE, accountId, nonce, expiresAtMs }, machine.privateKeyPem);
    balance = { heldMsat: 1 };
    // Tampered expiry: the signature no longer matches.
    expect((await app.inject({ method: "POST", url: "/nodes/claim", payload: { nodeId: NODE, nonce, expiresAtMs: expiresAtMs + 1, signature } })).statusCode).toBe(403);
    // Signed for another account: refused.
    const c2 = await challenge();
    const forOld = signNodeClaim({ nodeId: NODE, accountId: "u-old", nonce: c2.body.nonce, expiresAtMs: c2.body.expiresAtMs }, machine.privateKeyPem);
    expect((await app.inject({ method: "POST", url: "/nodes/claim", payload: { nodeId: NODE, nonce: c2.body.nonce, expiresAtMs: c2.body.expiresAtMs, signature: forOld } })).statusCode).toBe(403);
    // A good one works once (409: asks first), then the nonce is spent.
    const c3 = await challenge();
    const good = signNodeClaim({ nodeId: NODE, accountId: "u-new", nonce: c3.body.nonce, expiresAtMs: c3.body.expiresAtMs }, machine.privateKeyPem);
    const p = { nodeId: NODE, nonce: c3.body.nonce, expiresAtMs: c3.body.expiresAtMs, signature: good };
    expect((await app.inject({ method: "POST", url: "/nodes/claim", payload: p })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: "/nodes/claim", payload: { ...p, confirmMove: true } })).statusCode).toBe(403);
    // Another account's challenge cannot be used by this one.
    const c4 = await challenge();
    current = users.old;
    const s4 = signNodeClaim({ nodeId: NODE, accountId: "u-old", nonce: c4.body.nonce, expiresAtMs: c4.body.expiresAtMs }, machine.privateKeyPem);
    expect((await app.inject({ method: "POST", url: "/nodes/claim", payload: { nodeId: NODE, nonce: c4.body.nonce, expiresAtMs: c4.body.expiresAtMs, signature: s4 } })).statusCode).toBe(403);
    expect(nodes.get(NODE)!.ownerUserId).toBe("u-old");
  });

  it("moves the machine silently when the old account has nothing unpaid; emails the old owner; no old-owner address in the answer", async () => {
    const r = await claim({ machineName: "Codys-Mac-Studio-2" });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body).toMatchObject({ ok: true, state: "moved", nodeId: NODE, ownershipLinked: true });
    expect(body.previousOwnerEmail).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("old@x.io");
    expect(body.registrationToken).toMatch(/^[a-f0-9]{64}$/);
    const moved = nodes.get(NODE)!;
    expect(moved).toMatchObject({ ownerUserId: "u-new", ownerEmail: "new@x.io", registrationTokenHash: sha(body.registrationToken), machineKeyPem: machine.publicKeyPem, nodeApproved: true, active: true });
    expect([...nodes.values()].filter((n) => n.ownerUserId === "u-old")).toHaveLength(0);
    expect(transfers).toEqual([{ transferId: expect.any(String), nodeId: NODE, oldOwnerHash: sha("u-old"), newOwnerUserId: "u-new", movedWithUnpaidEarnings: false }]);
    expect(links).toEqual([{ agentId: NODE, userId: "u-new" }]);
    expect(balanceAsked).toEqual(["acct-u-old"]);
    expect(names.get(NODE)).toEqual({ machineName: "Codys-Mac-Studio-2", setBy: "computer" });
    expect(notices).toEqual([{ email: "old@x.io", nodeId: NODE, machineName: "Codys-Mac-Studio-2" }]);
  });

  it("keeps a node that was left unapproved unapproved after the move", async () => {
    nodes.set(NODE, node({ nodeApproved: false, active: false }));
    const r = await claim({});
    expect(r.statusCode).toBe(200);
    expect(nodes.get(NODE)).toMatchObject({ ownerUserId: "u-new", nodeApproved: false, active: false });
  });

  it("asks first when the old account has unpaid earnings (without naming it), then moves on confirm", async () => {
    balance = { heldMsat: 5_000, payableMsat: 0, pendingMsat: 0 };
    const ask = await claim({});
    expect(ask.statusCode).toBe(409);
    expect(ask.json()).toEqual({ error: "confirm_move", nodeId: NODE });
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
    expect(notices).toHaveLength(0);
  });

  it("the owner's own app pins the machine key (owner session + current token + a signature by that key)", async () => {
    nodes.set(NODE, node({ machineKeyPem: undefined }));
    // Not the owner: no key is pinned, nothing moves, whatever the token.
    const notOwner = await claim({ registrationToken: OLD_TOKEN, machinePublicKey: other.publicKeyPem }, other.privateKeyPem);
    expect(notOwner.statusCode).toBe(403);
    expect(nodes.get(NODE)!.machineKeyPem).toBeUndefined();
    // The owner, a wrong token: refused.
    current = users.old;
    expect((await claim({ registrationToken: "b".repeat(64), machinePublicKey: machine.publicKeyPem })).statusCode).toBe(403);
    // The owner, a key it cannot sign with: refused.
    expect((await claim({ registrationToken: OLD_TOKEN, machinePublicKey: other.publicKeyPem })).statusCode).toBe(403);
    expect(nodes.get(NODE)!.machineKeyPem).toBeUndefined();
    const ok = await claim({ registrationToken: OLD_TOKEN, machinePublicKey: machine.publicKeyPem });
    expect(ok.json()).toEqual({ ok: true, state: "owned", nodeId: NODE, keyPinned: true });
    expect(nodes.get(NODE)!.machineKeyPem).toBe(machine.publicKeyPem);
    // From then on another account can move it with the machine's signature alone.
    current = users.new;
    expect((await claim({})).json()).toMatchObject({ state: "moved" });
  });

  it("the owner may re-pin after the computer lost its key (owner session + current token)", async () => {
    current = users.old;
    const r = await claim({ registrationToken: OLD_TOKEN, machinePublicKey: other.publicKeyPem }, other.privateKeyPem);
    expect(r.json()).toMatchObject({ state: "owned", keyPinned: true });
    expect(nodes.get(NODE)!.machineKeyPem).toBe(other.publicKeyPem);
  });

  it("uniform 403 for an unknown node, a coordinator node and bad proof; refuses an unverified account", async () => {
    nodes.set(NODE, node({ nodeKind: "coordinator" }));
    const coord = await claim({});
    nodes.clear();
    const unknown = await claim({});
    nodes.set(NODE, node());
    const bad = await claim({}, other.privateKeyPem);
    for (const r of [coord, unknown, bad]) {
      expect(r.statusCode).toBe(403);
      expect(r.json()).toEqual({ error: "machine_proof_invalid" });
    }
    current = users.unverified;
    expect((await claim({})).json().error).toBe("email_not_verified");
    expect(transfers).toHaveLength(0);
  });

  it("rate-limits challenges per node and per account", async () => {
    let last = 0;
    for (let i = 0; i < 25; i++) last = (await challenge()).status;
    expect(last).toBe(429);
    // Per account: other nodes run out too once the account's budget is spent.
    let acct = 0;
    for (let i = 0; i < 40; i++) acct = (await challenge(`desktop-other-${i}`)).status;
    expect(acct).toBe(429);
    // Another account is not affected on a fresh node.
    current = users.old;
    expect((await challenge("desktop-fresh-node")).status).toBe(200);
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
