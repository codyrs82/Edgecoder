// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * POST /nodes/claim: the account signed in on a computer is the account its hosting agent belongs
 * to (owner, 2026-12-02). The desktop app calls this on sign-in and on every start; when the agent is
 * enrolled to another account it is moved here.
 *
 * Two proofs are required: a session of the account the machine moves to (cookie or Bearer session
 * token; an API key is not enough) and the machine's signature over a challenge
 * (POST /nodes/claim/challenge: a nonce bound to the node, this account and an expiry), made with the
 * machine key pinned on the enrollment (src/common/node-claim-proof.ts). The registration token is
 * NOT proof: every coordinator the agent registers with receives it (security audit B1, 2026-12-03).
 * The key is pinned (or re-pinned after the computer lost it) only by the owner's own app: the
 * owner's session, the current registration token and a signature by the key being pinned. The
 * desktop's local IDE server does all of this (src/apps/ide/machine-claim.ts); the webview never sees
 * the key or the token (B2).
 *
 * The move replaces the token (the old account's token stops working), re-points agent_ownership
 * (future earnings go to the new account), writes an audit row (portal_node_transfers) and emails the
 * previous owner. cSats already credited, and the ledger history, stay with the old account; bits and
 * Code sessions are account items and do not move. Unknown node, not an agent, no pinned key and bad
 * proof all answer the same 403; the old owner's address is never returned. Challenges are
 * rate-limited per node and per account.
 *
 * When the old account still has unpaid earnings (held, payable or in a pending payout), the move
 * waits for the user to confirm it once (409 confirm_move) so nobody is surprised; otherwise it is
 * silent.
 */
import type { FastifyInstance } from "fastify";
import { randomBytes, randomUUID } from "node:crypto";
import { controlPlaneAdminUrls, postControlPlaneAdmin } from "../control-plane-admin.js";
import { z } from "zod";
import { NODE_ID_PATTERN } from "../pages/escape.js";
import { isPlaceholderMachineName } from "../../common/machine-name.js";
import { moduleLogger } from "../../common/logger.js";
import type { NodeEnrollment } from "../store.js";
import { secureCompare, sha256Hex } from "../portal-utils.js";
import { portalCoordinatorTransport } from "./compute.js";
import { NODE_CLAIM_AUDIENCE, normalizeMachinePublicKey, verifyNodeClaim } from "../../common/node-claim-proof.js";

const logger = moduleLogger("portal-node-transfer");

/** The part of the coordinator's payout balance (GET /economy/payouts/:accountId) the check reads. */
export type UnpaidBalance = { heldMsat?: number; payableMsat?: number; pendingMsat?: number };

/**
 * Whether moving a machine away from an account needs the user's OK first: the account still has
 * earnings not paid out (held, payable or in a pending payout). Unknown (the coordinator did not
 * answer) asks too.
 */
/** portal_onboarding rows for claim challenges (2 minutes) and hourly claim counters: not an account's data. */
export const NODE_CLAIM_KEY_PREFIX = "nodeclaim:";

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
    pinNodeMachineKey(input: { nodeId: string; ownerUserId: string; registrationTokenHash: string; machineKeyPem: string }): Promise<boolean>;
    getNodeMachineName(nodeId: string): Promise<{ machineName: string | null; setBy: "computer" | "user" | null } | null>;
    setNodeMachineName(nodeId: string, machineName: string, setBy: "computer" | "user"): Promise<void>;
    /** Challenges and rate-limit windows (PortalStore keyed rows, shared by every portal machine). */
    getKeyedRow(key: string): Promise<{ state: unknown; version: number } | null>;
    compareAndSetKeyedRow(key: string, expectedVersion: number | null, state: unknown, nowMs: number): Promise<number | null>;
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
  /** Tell the previous owner their machine moved (best effort). */
  notifyPreviousOwner(input: { email: string; nodeId: string; machineName: string | null }): Promise<void>;
}

/** The portal's wiring (server.ts): the payout balance from a coordinator, the ownership link through the control plane. */
export function nodeTransferDeps(c: {
  store: NodeTransferDeps["store"] | undefined;
  getCurrentUser(req: any): Promise<ClaimUser | null>;
  maxAgents(): number;
  CONTROL_PLANE_URL: string;
  /** CONTROL_PLANE_URL, else the seeds' CONTROL_PLANE_ADMIN_URLS (control-plane-admin.ts); derived from CONTROL_PLANE_URL when omitted. */
  CONTROL_PLANE_URLS?: string[];
  CONTROL_PLANE_ADMIN_TOKEN: string;
  controlPlaneHeaders(contentType?: boolean): Record<string, string>;
  ensureCreditAccountForUser(user: { userId: string; email: string }): Promise<unknown>;
  PORTAL_SERVICE_TOKEN: string;
  discoverCoordinatorUrlsForPortal(): Promise<string[]>;
  EXTERNAL_HTTP_TIMEOUT_MS: number;
  sendMachineMovedEmail(input: { email: string; nodeId: string; machineName: string | null }): Promise<unknown>;
}): NodeTransferDeps {
  return {
    store: c.store ?? null,
    notifyPreviousOwner: async (input) => void (await c.sendMachineMovedEmail(input)),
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
      const urls = c.CONTROL_PLANE_URLS ?? controlPlaneAdminUrls(c.CONTROL_PLANE_URL, {});
      if (!urls.length || !c.CONTROL_PLANE_ADMIN_TOKEN) return false;
      await c.ensureCreditAccountForUser(user);
      const res = await postControlPlaneAdmin({
        urls,
        token: c.CONTROL_PLANE_ADMIN_TOKEN,
        path: `/credits/accounts/${encodeURIComponent(`acct-${user.userId}`)}/agents/link`,
        body: { agentId, ownerUserId: user.userId },
        headers: c.controlPlaneHeaders(),
        timeoutMs: c.EXTERNAL_HTTP_TIMEOUT_MS
      });
      return !res.reason;
    }
  };
}

const challengeBody = z.object({ nodeId: z.string().regex(NODE_ID_PATTERN) });
const claimBody = z.object({
  nodeId: z.string().regex(NODE_ID_PATTERN),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
  expiresAtMs: z.number().int().positive(),
  signature: z.string().min(1).max(200),
  /** Only to pin the machine key, with the owner's session: the key and the current registration token. */
  machinePublicKey: z.string().max(400).optional(),
  registrationToken: z.string().regex(/^[A-Za-z0-9]{32,256}$/).optional(),
  machineName: z.string().max(200).optional(),
  confirmMove: z.boolean().optional()
});

/** How long a challenge may be answered. */
export const NODE_CLAIM_CHALLENGE_TTL_MS = 2 * 60_000;
/** Challenges per node and per account in an hour (each claim needs one; the app claims on sign-in and start). */
export const NODE_CLAIM_LIMIT_PER_NODE = 20;
export const NODE_CLAIM_LIMIT_PER_ACCOUNT = 40;
const LIMIT_WINDOW_MS = 60 * 60_000;

type ChallengeRow = { nonceHash: string; expiresAtMs: number; used: boolean };
type WindowRow = { startMs: number; count: number };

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
  // One answer for an unknown node, a coordinator node, no pinned key and bad proof.
  const refuse = (reply: import("fastify").FastifyReply) => reply.code(403).send({ error: "machine_proof_invalid" });
  const challengeKey = (userId: string, nodeId: string) => `${NODE_CLAIM_KEY_PREFIX}chal:${userId}:${nodeId}`;

  /** Count one hit in a fixed hourly window; false when over the limit. */
  const hit = async (store: NonNullable<NodeTransferDeps["store"]>, key: string, limit: number): Promise<boolean> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const now = Date.now();
      const row = await store.getKeyedRow(key);
      const cur = row?.state as WindowRow | undefined;
      const fresh = !cur || typeof cur.startMs !== "number" || now - cur.startMs >= LIMIT_WINDOW_MS;
      const next: WindowRow = fresh ? { startMs: now, count: 1 } : { startMs: cur.startMs, count: cur.count + 1 };
      if (await store.compareAndSetKeyedRow(key, row?.version ?? null, next, now)) return next.count <= limit;
    }
    return false;
  };

  app.post("/nodes/claim/challenge", async (req, reply) => {
    const store = deps.store;
    if (!store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await deps.getCurrentUser(req);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const parsed = challengeBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
    const { nodeId } = parsed.data;
    // Both counters move on every request, known node or not (no existence signal).
    const nodeOk = await hit(store, `${NODE_CLAIM_KEY_PREFIX}rl:node:${nodeId}`, NODE_CLAIM_LIMIT_PER_NODE);
    const acctOk = await hit(store, `${NODE_CLAIM_KEY_PREFIX}rl:acct:${user.userId}`, NODE_CLAIM_LIMIT_PER_ACCOUNT);
    if (!nodeOk || !acctOk) return reply.code(429).header("retry-after", "3600").send({ error: "rate_limited" });
    const nonce = randomBytes(32).toString("base64url");
    const now = Date.now();
    const expiresAtMs = now + NODE_CLAIM_CHALLENGE_TTL_MS;
    const key = challengeKey(user.userId, nodeId);
    const existing = await store.getKeyedRow(key);
    const row: ChallengeRow = { nonceHash: deps.sha256Hex(nonce), expiresAtMs, used: false };
    if (!(await store.compareAndSetKeyedRow(key, existing?.version ?? null, row, now))) return reply.code(409).send({ error: "try_again" });
    return reply.send({ nonce, accountId: user.userId, audience: NODE_CLAIM_AUDIENCE, nodeId, expiresAtMs });
  });

  app.post("/nodes/claim", async (req, reply) => {
    const store = deps.store;
    if (!store) return reply.code(503).send({ error: "portal_database_not_configured" });
    const user = await deps.getCurrentUser(req);
    if (!user) return reply.code(401).send({ error: "not_authenticated" });
    const parsed = claimBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
    const body = parsed.data;

    // The challenge: issued to this account for this node, unexpired, unused; spent now whatever follows.
    const key = challengeKey(user.userId, body.nodeId);
    const chalRow = await store.getKeyedRow(key);
    const chal = chalRow?.state as ChallengeRow | undefined;
    const now = Date.now();
    if (!chalRow || !chal || chal.used || chal.expiresAtMs !== body.expiresAtMs || chal.expiresAtMs <= now) return refuse(reply);
    if (!deps.secureCompare(chal.nonceHash, deps.sha256Hex(body.nonce))) return refuse(reply);
    if (!(await store.compareAndSetKeyedRow(key, chalRow.version, { ...chal, used: true }, now))) return refuse(reply);
    const signed = { nodeId: body.nodeId, accountId: user.userId, nonce: body.nonce, expiresAtMs: body.expiresAtMs };

    const node = await store.getNodeEnrollment(body.nodeId);
    if (!node || node.nodeKind !== "agent") return refuse(reply);

    // The owner's own app pins (or re-pins) the machine key: owner session + current token + a signature by that key.
    let keyPinned = false;
    if (node.ownerUserId === user.userId && body.machinePublicKey && body.registrationToken) {
      const pem = normalizeMachinePublicKey(body.machinePublicKey);
      const tokenHash = deps.sha256Hex(body.registrationToken);
      if (!pem || !deps.secureCompare(node.registrationTokenHash, tokenHash) || !verifyNodeClaim(signed, body.signature, pem)) return refuse(reply);
      if (pem !== node.machineKeyPem) {
        if (!(await store.pinNodeMachineKey({ nodeId: node.nodeId, ownerUserId: user.userId, registrationTokenHash: tokenHash, machineKeyPem: pem }))) return refuse(reply);
        keyPinned = true;
        logger.info({ nodeId: node.nodeId, repin: Boolean(node.machineKeyPem) }, "node_machine_key_pinned");
      }
    } else if (!node.machineKeyPem || !verifyNodeClaim(signed, body.signature, node.machineKeyPem)) {
      return refuse(reply);
    }

    if (node.ownerUserId === user.userId) {
      // Already this account's: keep agent_ownership in step (self-heal) and the name current.
      void deps.linkOwnership(node.nodeId, user).catch(() => false);
      await nameMachine(node.nodeId, body.machineName);
      return reply.send({ ok: true, state: "owned", nodeId: node.nodeId, ...(keyPinned ? { keyPinned: true } : {}) });
    }

    // The portal only approves agents of verified accounts; moving to an unverified one would stop a working machine.
    if (!user.emailVerified) return reply.code(403).send({ error: "email_not_verified" });
    const agents = (await store.listNodesByOwner(user.userId)).filter((n) => n.nodeKind === "agent").length;
    if (agents >= deps.maxAgents()) {
      return reply.code(429).send({ error: "agent_limit_reached", detail: `An account may enrol at most ${deps.maxAgents()} agents.` });
    }

    const unpaid = needsEarningsConfirm(await deps.unpaidEarnings(`acct-${node.ownerUserId}`).catch(() => null));
    // The old owner's address is never returned to the new account.
    if (unpaid && body.confirmMove !== true) return reply.code(409).send({ error: "confirm_move", nodeId: node.nodeId });

    const registrationToken = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
    const transferId = randomUUID();
    const moved = await store.transferNodeEnrollment({
      nodeId: node.nodeId,
      fromUserId: node.ownerUserId,
      fromMachineKeyPem: node.machineKeyPem!,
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
    const machineName = (await store.getNodeMachineName(node.nodeId).catch(() => null))?.machineName ?? null;
    await deps.notifyPreviousOwner({ email: node.ownerEmail, nodeId: node.nodeId, machineName }).catch((err) => {
      logger.warn({ nodeId: node.nodeId, err: err instanceof Error ? err.message : String(err) }, "machine_moved_email_failed");
    });
    return reply.send({ ok: true, state: "moved", nodeId: moved.nodeId, registrationToken, ownershipLinked });
  });
}
