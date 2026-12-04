import { coordinatorUrl, portalUrl } from "./endpoints";
import { claimThisMachine, isRemoteMode, loadSessionToken } from "./api";

/**
 * Join this machine to the EdgeCoder network once its user is signed in: enroll it with the portal
 * (POST /nodes/enroll) and hand the registration token to the app, which restarts the bundled agent
 * so its worker registers with the network coordinator. Earnings go to the signed-in account.
 *
 * The signed-in account is the source of truth (owner, 2026-12-02): on sign-in and on every start an
 * enrolled machine checks its agent belongs to that account (POST /nodes/claim) and, when it is
 * enrolled to another account, moves it here. The machine is proved by a signature with its own key,
 * which the local IDE server holds and uses (src/apps/ide/machine-claim.ts, /v1/ide/network/claim):
 * this webview never sees that key or the registration token's proof role (security audit B1/B2).
 * When the old account still has unpaid earnings the portal asks first (state "confirm_move"); the
 * app shows one short dialog and calls again with confirmMove. Earnings already credited stay with the
 * old account; bits and Code sessions are account items and are not moved.
 */
export type EnrollmentStatus =
  | { state: "enrolled"; nodeId: string; coordinatorUrl: string; moved?: boolean }
  | { state: "confirm_move"; nodeId: string }
  | { state: "needs_verified_email" }
  | { state: "error"; message: string }
  | { state: "unavailable" };

export interface EnrollmentDeps {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  fetch: typeof fetch;
  portal: string;
  coordinator: string;
  sessionToken: string | null;
  /** The local IDE server's POST /v1/ide/network/claim; absent when it is not this computer's (remote mode). */
  claim?: (input: { portal: string; sessionToken: string; machineName?: string; confirmMove?: boolean }) => Promise<{ status: number; body: Record<string, unknown> }>;
}

async function defaultDeps(): Promise<EnrollmentDeps | null> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return { invoke, fetch: (...a) => fetch(...a), portal: portalUrl(), coordinator: coordinatorUrl(), sessionToken: loadSessionToken(), ...(isRemoteMode() ? {} : { claim: claimThisMachine }) };
  } catch {
    return null; // Not running inside Tauri (dev / web build).
  }
}

/** What the app does with a POST /nodes/claim answer (pure: tested on its own). */
export type ClaimAction =
  | { kind: "keep" } // already this account's, or nothing to do now (the portal is unreachable)
  | { kind: "save"; nodeId: string; registrationToken: string } // moved here: store the new token
  | { kind: "ask"; nodeId: string } // unpaid earnings: ask once
  | { kind: "error"; message: string };

export function claimAction(status: number, body: { state?: string; nodeId?: string; registrationToken?: string; error?: string }): ClaimAction {
  if (status === 200 && body.state === "moved" && body.registrationToken && body.nodeId) return { kind: "save", nodeId: body.nodeId, registrationToken: body.registrationToken };
  if (status === 200) return { kind: "keep" };
  if (status === 409 && body.error === "confirm_move") return { kind: "ask", nodeId: body.nodeId ?? "" };
  // Network trouble or a refusal (unverified email, agent limit, rate limit, the portal's uniform
  // machine_proof_invalid for an unknown node / no pinned key / bad proof): keep hosting as is.
  if (status === 0 || status >= 500 || status === 401 || status === 403 || status === 409 || status === 429) return { kind: "keep" };
  return { kind: "error", message: body.error ?? `claim_failed_${status}` };
}

export interface EnsureOptions {
  /** The user said "Move it now" in the earnings dialog. */
  confirmMove?: boolean;
}

export async function ensureNetworkEnrollment(user: { emailVerified: boolean }, deps?: EnrollmentDeps, opts: EnsureOptions = {}): Promise<EnrollmentStatus> {
  const d = deps ?? (await defaultDeps());
  if (!d) return { state: "unavailable" };
  try {
    const existing = await d.invoke<{ nodeId: string; coordinatorUrl: string } | null>("get_network_enrollment");
    if (existing) {
      // Self-heal: this machine's agent belongs to the account signed in here.
      const healed = await followSignedInAccount(d, existing, user, opts);
      if (healed) return healed;
      return { state: "enrolled", ...existing };
    }
    // The portal only approves agents of verified accounts; enrolling earlier would leave a pending node.
    if (!user.emailVerified) return { state: "needs_verified_email" };
    const nodeId = await d.invoke<string>("get_network_node_id");
    let first = await enroll(d, nodeId);
    // The proposed id is enrolled to another account and this computer has no token proving it is
    // that machine (a lost ~/.edgecoder/network.json): enroll under a new id instead.
    if (first.state === "error" && first.message === "node_owned_by_another_user") {
      const fresh = await d.invoke<string>("reset_network_node_id");
      first = await enroll(d, fresh);
    }
    // Pin this computer's key on the new enrollment now (owner session), so a later sign-in with
    // another account can move it.
    if (first.state === "enrolled") await followSignedInAccount(d, first, user, opts).catch(() => null);
    return first;
  } catch (err) {
    return { state: "error", message: err instanceof Error ? err.message : String(err) };
  }
}

/** POST /nodes/claim for the enrolled node; null when nothing changed (keep the enrollment as is). */
async function followSignedInAccount(
  d: EnrollmentDeps,
  existing: { nodeId: string; coordinatorUrl: string },
  user: { emailVerified: boolean },
  opts: EnsureOptions
): Promise<EnrollmentStatus | null> {
  if (!d.sessionToken || !user.emailVerified || !d.claim) return null;
  const portal = d.portal.replace(/\/+$/, "");
  const machineName = await computerName(d);
  // The local IDE server signs the portal's challenge with this computer's key (offline: status 0).
  const { status, body } = await d
    .claim({ portal, sessionToken: d.sessionToken, ...(machineName ? { machineName } : {}), ...(opts.confirmMove ? { confirmMove: true } : {}) })
    .catch(() => ({ status: 0, body: {} as Record<string, unknown> }));
  const action = claimAction(status, body as Parameters<typeof claimAction>[1]);
  switch (action.kind) {
    case "keep":
      return null;
    case "ask":
      return { state: "confirm_move", nodeId: action.nodeId || existing.nodeId };
    case "error":
      return { state: "error", message: action.message };
    case "save": {
      const saved = await d.invoke<{ nodeId: string; coordinatorUrl: string }>("save_network_enrollment", {
        enrollment: { nodeId: action.nodeId, registrationToken: action.registrationToken, coordinatorUrl: existing.coordinatorUrl, portalUrl: portal },
      });
      return { state: "enrolled", ...saved, moved: true };
    }
  }
}

async function computerName(d: EnrollmentDeps): Promise<string | null> {
  try {
    const n = (await d.invoke<string | null>("get_computer_name"))?.trim();
    return n ? n.slice(0, 80) : null;
  } catch {
    return null;
  }
}

/** POST /nodes/enroll for this node under the signed-in account, then hand the token to the app (it restarts the agent). */
async function enroll(d: EnrollmentDeps, nodeId: string): Promise<EnrollmentStatus> {
  const portal = d.portal.replace(/\/+$/, "");
  const machineName = await computerName(d);
  const res = await d.fetch(`${portal}/nodes/enroll`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(d.sessionToken ? { Authorization: `Bearer ${d.sessionToken}` } : {}) },
    credentials: "include",
    body: JSON.stringify({ nodeId, nodeKind: "agent", ...(machineName ? { machineName } : {}) }),
  });
  const body = (await res.json().catch(() => ({}))) as { registrationToken?: string; nodeId?: string; error?: string };
  if (!res.ok || !body.registrationToken) return { state: "error", message: body.error ?? `enroll_failed_${res.status}` };
  const saved = await d.invoke<{ nodeId: string; coordinatorUrl: string }>("save_network_enrollment", {
    enrollment: { nodeId: body.nodeId ?? nodeId, registrationToken: body.registrationToken, coordinatorUrl: d.coordinator, portalUrl: portal },
  });
  return { state: "enrolled", ...saved };
}

// This Mac's agent is enrolled to the account signed in to the app (followSignedInAccount above).
// Bits, chats and Code sessions are the signed-in account's own items, relayed by the app itself
// (src/apps/ide/app-relay-client.ts; owner, 2026-12-01); moving the agent never moves them.

/** This Mac's agent id on the network (its enrolled node id), or null when not enrolled / not in the app. */
export async function thisMacAgentId(deps?: Pick<EnrollmentDeps, "invoke">): Promise<string | null> {
  const d = deps ?? (await defaultDeps());
  if (!d) return null;
  try {
    return (await d.invoke<{ nodeId: string } | null>("get_network_enrollment"))?.nodeId ?? null;
  } catch {
    return null;
  }
}
