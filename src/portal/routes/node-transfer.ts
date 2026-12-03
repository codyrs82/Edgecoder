// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * POST /nodes/claim: the account signed in on a computer is the account its hosting agent belongs
 * to (owner, 2026-12-02). The desktop app calls this on sign-in and on every start; when the agent is
 * enrolled to another account it is moved here.
 *
 * Two proofs are required: a session of the account the machine moves to (cookie or Bearer session
 * token; an API key is not enough) and the machine's own registration token for that node, which
 * only the computer holds (~/.edgecoder/network.json). The move replaces the token (the old account's
 * token stops working), re-points agent_ownership (future earnings go to the new account) and writes
 * an audit row (portal_node_transfers). cSats already credited, and the ledger history, stay with
 * the old account; bits and Code sessions are account items and do not move.
 *
 * When the old account still has unpaid earnings (held, payable or in a pending payout), the move
 * waits for the user to confirm it once (409 confirm_move) so nobody is surprised; otherwise it is
 * silent.
 */
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { request } from "undici";
import { z } from "zod";
import { NODE_ID_PATTERN } from "../pages/escape.js";
import { isPlaceholderMachineName } from "../../common/machine-name.js";
import { moduleLogger } from "../../common/logger.js";
import type { NodeEnrollment } from "../store.js";
import { secureCompare, sha256Hex } from "../portal-utils.js";
import { portalCoordinatorTransport } from "./compute.js";

const logger = moduleLogger("portal-node-transfer");

/** The part of the coordinator's payout balance (GET /economy/payouts/:accountId) the check reads. */
export type UnpaidBalance = { heldMsat?: number; payableMsat?: number; pendingMsat?: number };

/**
 * Whether moving a machine away from an account needs the user's OK first: the account still has
 * earnings not paid out (held, payable or in a pending payout). Unknown (the coordinator did not
 * answer) asks too.
 */
export function needsEarningsConfirm(balance: UnpaidBalance | null | undefined): boolean {
  if (!balance) return true;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0);
  return n(balance.heldMsat) + n(balance.payableMsat) + n(balance.pendingMsat) > 0;
}

/**
 * The name to store for a machine, or null to keep the stored one. A name the owner set is never
 * replaced; a computer-given name follows the computer; a placeholder ("mac-example") is never stored
 * over a real name.
 */
export function nextMachineName(stored: { machineName: string | null; setBy: "computer" | "user" | null } | null, proposed: string | null | undefined): string | null {
  const name = (proposed ?? "").trim().slice(0, 80);
  if (!name || isPlaceholderMachineName(name)) return null;
  if (stored?.setBy === "user" && stored.machineName && !isPlaceholderMachineName(stored.machineName)) return null;
  if (stored?.machineName === name) return null;
  return name;
}

type ClaimUser = { userId: string; email: string; emailVerified: boolean };

export interface NodeTransferDeps {
  store: {
    getNodeEnrollment(nodeId: string): Promise<NodeEnrollment | null>;
    listNodesByOwner(userId: string): Promise<NodeEnrollment[]>;
    transferNodeEnrollment(input: Parameters<import("../store.js").PortalStore["transferNodeEnrollment"]>[0]): Promise<NodeEnrollment | null>;
    getNodeMachineName(nodeId: string): Promise<{ machineName: string | null; setBy: "computer" | "user" | null } | null>;
    setNodeMachineName(nodeId: string, machineName: string, setBy: "computer" | "user"): Promise<void>;
  } | null;
  /** The signed-in user from a session (never an API key). */
  getCurrentUser(req: unknown): Promise<ClaimUser | null>;
  sha256Hex(value: string): string;
  secureCompare(a: string, b: string): boolean;
  /** The account's payout balance, or null when the coordinator did not answer. */
  unpaidEarnings(accountId: string): Promise<UnpaidBalance | null>;
  /** Point agent_ownership at the user (control plane). False when it could not be done now. */
  linkOwnership(agentId: string, user: ClaimUser): Promise<boolean>;
  /** Agents one account may enrol (routes/account.ts maxAgentsPerAccount). */
  maxAgents(): number;
}

/** The portal's wiring (server.ts): the payout balance from a coordinator, the ownership link through the control plane. */
export function nodeTransferDeps(c: {
  store: NodeTransferDeps["store"] | undefined;
  getCurrentUser(req: any): Promise<ClaimUser | null>;
  maxAgents(): number;
  CONTROL_PLANE_URL: string;
  CONTROL_PLANE_ADMIN_TOKEN: string;
  controlPlaneHeaders(contentType?: boolean): Record<string, string>;
  ensureCreditAccountForUser(user: { userId: string; email: string }): Promise<unknown>;
  PORTAL_SERVICE_TOKEN: string;
  discoverCoordinatorUrlsForPortal(): Promise<string[]>;
  EXTERNAL_HTTP_TIMEOUT_MS: number;
}): NodeTransferDeps {
  return {
    store: c.store ?? null,
    getCurrentUser: (req) => c.getCurrentUser(req),
    sha256Hex,
    secureCompare,
    maxAgents: c.maxAgents,
    unpaidEarnings: async (accountId) => {
      const t = portalCoordinatorTransport({ PORTAL_SERVICE_TOKEN: c.PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal: c.discoverCoordinatorUrlsForPortal }, accountId);
      const r = await Promise.race([
        t("GET", `/economy/payouts/${encodeURIComponent(accountId)}`),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), c.EXTERNAL_HTTP_TIMEOUT_MS).unref?.())
      ]).catch(() => null);
      return r && r.status === 200 ? ((r.json as { balance?: UnpaidBalance }).balance ?? null) : null;
    },
    linkOwnership: async (agentId, user) => {
      if (!c.CONTROL_PLANE_URL || !c.CONTROL_PLANE_ADMIN_TOKEN) return false;
      await c.ensureCreditAccountForUser(user);
      const res = await request(`${c.CONTROL_PLANE_URL}/credits/accounts/${encodeURIComponent(`acct-${user.userId}`)}/agents/link`, {
        method: "POST",
        headers: c.controlPlaneHeaders(true),
        headersTimeout: c.EXTERNAL_HTTP_TIMEOUT_MS,
        bodyTimeout: c.EXTERNAL_HTTP_TIMEOUT_MS,
        body: JSON.stringify({ agentId, ownerUserId: user.userId })
      });
      await res.body.text().catch(() => "");
      return res.statusCode >= 200 && res.statusCode < 300;
    }
  };
}

const claimBody = z.object({
  nodeId: z.string().regex(NODE_ID_PATTERN),
  registrationToken: z.string().regex(/^[A-Za-z0-9]{32,256}$/),
  machineName: z.string().max(200).optional(),
  confirmMove: z.boolean().optional()
});

export function registerNodeTransferRoutes(app: FastifyInstance, deps: NodeTransferDeps): void {
  const nameMachine = async (nodeId: string, proposed: string | undefined) => {
    if (!deps.store) return;
    try {
      const next = nextMachineName(await deps.store.getNodeMachineName(nodeId), proposed);
      if (next) await deps.store.setNodeMachineName(nodeId, next, "computer");
    } catch (err) {
      logger.warn({ nodeId, err: err instanceof Error ? err.message : String(err) }, "machine_name_update_failed");
    }
  };

  app.post("/nodes/claim", async (req, reply) => {
    const store = deps.store;
    if (!store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await deps.getCurrentUser(req);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const parsed = claimBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
    const body = parsed.data;

    const node = await store.getNodeEnrollment(body.nodeId);
    if (!node) return reply.code(404).send({ error: "node_not_found" });
    if (node.nodeKind !== "agent") return reply.code(400).send({ error: "not_an_agent" });
    // The machine's proof: its current registration token for exactly this node.
    const proofHash = deps.sha256Hex(body.registrationToken);
    if (!deps.secureCompare(node.registrationTokenHash, proofHash)) return reply.code(403).send({ error: "machine_proof_invalid" });

    if (node.ownerUserId === user.userId) {
      // Already this account's: keep agent_ownership in step (self-heal) and the name current.
      void deps.linkOwnership(node.nodeId, user).catch(() => false);
      await nameMachine(node.nodeId, body.machineName);
      return reply.send({ ok: true, state: "owned", nodeId: node.nodeId });
    }

    // The portal only approves agents of verified accounts; moving to an unverified one would stop a working machine.
    if (!user.emailVerified) return reply.code(403).send({ error: "email_not_verified" });
    const agents = (await store.listNodesByOwner(user.userId)).filter((n) => n.nodeKind === "agent").length;
    if (agents >= deps.maxAgents()) {
      return reply.code(429).send({ error: "agent_limit_reached", detail: `An account may enrol at most ${deps.maxAgents()} agents.` });
    }

    const unpaid = needsEarningsConfirm(await deps.unpaidEarnings(`acct-${node.ownerUserId}`).catch(() => null));
    if (unpaid && body.confirmMove !== true) {
      return reply.code(409).send({ error: "confirm_move", nodeId: node.nodeId, previousOwnerEmail: node.ownerEmail });
    }

    const registrationToken = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
    const transferId = randomUUID();
    const moved = await store.transferNodeEnrollment({
      nodeId: node.nodeId,
      fromUserId: node.ownerUserId,
      fromTokenHash: proofHash,
      toUserId: user.userId,
      toEmail: user.email,
      toEmailVerified: user.emailVerified,
      newTokenHash: deps.sha256Hex(registrationToken),
      oldOwnerHash: deps.sha256Hex(node.ownerUserId),
      movedWithUnpaidEarnings: unpaid,
      transferId
    });
    if (!moved) return reply.code(409).send({ error: "node_changed" });
    // Future earnings: agent_ownership names the new account before the agent re-registers with its
    // new token (the coordinator refuses an agent whose ownership row names another account).
    const ownershipLinked = await deps.linkOwnership(node.nodeId, user).catch(() => false);
    logger.info({ nodeId: node.nodeId, transferId, movedWithUnpaidEarnings: unpaid, ownershipLinked }, "node_transferred");
    await nameMachine(node.nodeId, body.machineName);
    return reply.send({ ok: true, state: "moved", nodeId: moved.nodeId, registrationToken, previousOwnerEmail: node.ownerEmail, ownershipLinked });
  });
}
