import { coordinatorUrl, portalUrl } from "./endpoints";
import { loadSessionToken } from "./api";

/**
 * Join this machine to the EdgeCoder network once its user is signed in: enroll it with the portal
 * (POST /nodes/enroll) and hand the registration token to the app, which restarts the bundled agent
 * so its worker registers with the network coordinator. Earnings go to the signed-in account.
 *
 * The signed-in account is the source of truth (owner, 2026-12-02): on sign-in and on every start an
 * enrolled machine checks its agent belongs to that account (POST /nodes/claim, proving the machine
 * with its registration token) and, when it is enrolled to another account, moves it here. When the
 * old account still has unpaid earnings the portal asks first (state "confirm_move"); the app shows
 * one short dialog and calls again with confirmMove. Earnings already credited stay with the old
 * account; bits and Code sessions are account items and are not moved.
 */
export type EnrollmentStatus =
  | { state: "enrolled"; nodeId: string; coordinatorUrl: string; moved?: boolean }
  | { state: "confirm_move"; nodeId: string; previousOwnerEmail: string }
  | { state: "needs_verified_email" }
  | { state: "error"; message: string }
  | { state: "unavailable" };

export interface EnrollmentDeps {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  fetch: typeof fetch;
  portal: string;
  coordinator: string;
  sessionToken: string | null;
}

async function defaultDeps(): Promise<EnrollmentDeps | null> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return { invoke, fetch: (...a) => fetch(...a), portal: portalUrl(), coordinator: coordinatorUrl(), sessionToken: loadSessionToken() };
  } catch {
    return null; // Not running inside Tauri (dev / web build).
  }
}

/** What the app does with a POST /nodes/claim answer (pure: tested on its own). */
export type ClaimAction =
  | { kind: "keep" } // already this account's, or nothing to do now (the portal is unreachable)
  | { kind: "save"; nodeId: string; registrationToken: string } // moved here: store the new token
  | { kind: "ask"; nodeId: string; previousOwnerEmail: string } // unpaid earnings: ask once
  | { kind: "enroll" } // the portal no longer knows this node: enroll it afresh
  | { kind: "error"; message: string };

export function claimAction(status: number, body: { state?: string; nodeId?: string; registrationToken?: string; previousOwnerEmail?: string; error?: string }): ClaimAction {
  if (status === 200 && body.state === "moved" && body.registrationToken && body.nodeId) return { kind: "save", nodeId: body.nodeId, registrationToken: body.registrationToken };
  if (status === 200) return { kind: "keep" };
  if (status === 409 && body.error === "confirm_move") return { kind: "ask", nodeId: body.nodeId ?? "", previousOwnerEmail: body.previousOwnerEmail ?? "another account" };
  if (status === 404 && body.error === "node_not_found") return { kind: "enroll" };
  // Network trouble or a refusal (unverified email, agent limit, stale token): keep hosting as is.
  if (status === 0 || status >= 500 || status === 401 || status === 429 || body.error === "email_not_verified") return { kind: "keep" };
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
    const first = await enroll(d, nodeId);
    // The proposed id is enrolled to another account and this computer has no token proving it is
    // that machine (a lost ~/.edgecoder/network.json): enroll under a new id instead.
    if (first.state === "error" && first.message === "node_owned_by_another_user") {
      const fresh = await d.invoke<string>("reset_network_node_id");
      return await enroll(d, fresh);
    }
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
  if (!d.sessionToken || !user.emailVerified) return null;
  const proof = await d.invoke<string | null>("get_network_machine_proof").catch(() => null);
  if (!proof) return null;
  const portal = d.portal.replace(/\/+$/, "");
  const machineName = await computerName(d);
  let status = 0;
  let body: Parameters<typeof claimAction>[1] = {};
  try {
    const res = await d.fetch(`${portal}/nodes/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${d.sessionToken}` },
      credentials: "include",
      body: JSON.stringify({ nodeId: existing.nodeId, registrationToken: proof, ...(machineName ? { machineName } : {}), ...(opts.confirmMove ? { confirmMove: true } : {}) }),
    });
    status = res.status;
    body = (await res.json().catch(() => ({}))) as typeof body;
  } catch {
    return null; // Offline: keep hosting as is; the next start checks again.
  }
  const action = claimAction(status, body);
  switch (action.kind) {
    case "keep":
      return null;
    case "ask":
      return { state: "confirm_move", nodeId: action.nodeId || existing.nodeId, previousOwnerEmail: action.previousOwnerEmail };
    case "error":
      return { state: "error", message: action.message };
    case "enroll":
      return await enroll(d, existing.nodeId);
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
