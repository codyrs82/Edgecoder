// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import type { FastifyRequest } from "fastify";
import type { AccountSecurity, SecondFactorMethod } from "./account-security.js";
import { sessionHashOf } from "./routes/account-security.js";

/*
 * Step-up before a signed-in web, iPhone or desktop session drives one of the account's computers
 * (docs/security/account-security.md). A sign-in alone is not enough for:
 *
 *   - switching a Code session to Full access ("full"), on a Mac or in the cloud;
 *   - commands that make a Mac do something in a session that is in Full access: Code session
 *     messages, approvals, plans, undo and checkout changes over the code relay.
 *
 * Sessions in Manual, Accept edits, Plan or Auto take messages and approvals without a step-up: the
 * Mac still asks before anything risky there. Desktop bits never run in Full access (bots.ts turns
 * it into Accept edits), so their commands need none either.
 *
 * The session must have made a step-up (a passkey assertion or an authenticator / recovery code,
 * checked here on the server: POST /portal/api/security/2fa/passkey/verify or /2fa/verify) at most
 * CODE_CONTROL_STEP_UP_TTL_MS ago by the server clock. The step-up is stored server-side with the
 * account's security row (account-security.ts), keyed by the sha256 of this session's token, so a
 * step-up made in another session never counts and a client cannot set one. Reads, listings,
 * stopping, the limited modes, bits and cloud runs need none.
 *
 * Every elevation and every refusal is written to the portal's audit log (portal_admin_audit, via
 * the `audit` sink) and the structured log: the account, a short hash of the session, the factor,
 * the time and what was asked. Never a code, token or assertion.
 */

/** How long a step-up lets this session drive the account's computers. */
export const CODE_CONTROL_STEP_UP_TTL_MS = 5 * 60 * 1000;

/**
 * A second factor added less than this long ago does not satisfy this step-up (it still works for
 * withdrawals and the other protected actions): a taken-over session that managed to add a factor
 * cannot use it to drive a Mac at once. CODE_STEP_UP_MIN_FACTOR_AGE_HOURS overrides (0 turns it off).
 */
export const CODE_STEP_UP_MIN_FACTOR_AGE_MS = 24 * 60 * 60 * 1000;
export function minFactorAgeMsFromEnv(env: Record<string, string | undefined> = process.env): number {
  const h = Number(env.CODE_STEP_UP_MIN_FACTOR_AGE_HOURS);
  return env.CODE_STEP_UP_MIN_FACTOR_AGE_HOURS !== undefined && env.CODE_STEP_UP_MIN_FACTOR_AGE_HOURS !== "" && Number.isFinite(h) && h >= 0 ? h * 60 * 60 * 1000 : CODE_STEP_UP_MIN_FACTOR_AGE_MS;
}

/** Sent as "1" by clients that show their own step-up screen (the iPhone app from build 67). */
export const STEP_UP_CLIENT_HEADER = "x-edgecoder-step-up";

/** What the step-up is for (the audit's "what"). */
export type StepUpScope = "full_access" | "mac_command" | "mac_bit_command";

export interface StepUpAuditEntry {
  outcome: "elevated" | "blocked";
  userId: string;
  /** The first 16 hex characters of the session token's sha256 (null: no session token). */
  session: string | null;
  factor: SecondFactorMethod | null;
  atMs: number;
  scope: StepUpScope;
  action: string;
  agentId: string | null;
  /** Why it was refused: no recent step-up in this session, no factor on the account, or no account security here. */
  reason?: "step_up_missing_or_expired" | "no_second_factor" | "unavailable" | "factor_too_new";
}

export type CodeStepUpResult =
  | { ok: true; factor: SecondFactorMethod | null }
  | { ok: false; status: 403; body: { error: "step_up_required"; scope: StepUpScope; methods: SecondFactorMethod[]; stepUpSeconds: number; message: string } };

export interface CodeStepUpGate {
  check(req: FastifyRequest, user: { userId: string }, what: { scope: StepUpScope; action: string; agentId?: string | null }): Promise<CodeStepUpResult>;
  /** Whether this session has a fresh step-up now, without refusing or auditing (a kept message records it). */
  fresh?(req: FastifyRequest, user: { userId: string }): Promise<boolean>;
}

/** Code relay actions that make a Mac do something (src/common/code-relay.ts). Reads, cancel, stop_task and unqueue are left out. */
const MAC_CODE_ACTIONS: ReadonlySet<string> = new Set(["create", "message", "plan", "undo", "update_checkout", "restore_changes"]);

/** A Code command that asks for Full access (settings, or a new session made in it). */
export const asksFullAccess = (action: string, args: unknown): boolean =>
  (action === "settings" || action === "create") && !!args && typeof args === "object" && (args as { mode?: unknown }).mode === "full";

const approves = (action: string, args: unknown) => action === "approve" && !!args && typeof args === "object" && (args as { approved?: unknown }).approved === true;

/**
 * CODE_STEP_UP_STRICT (owner decision 2026-12-03, A1; on unless set to "0"/"false"/"off"): also a
 * step-up for approving a call from the web or iPhone in any mode (approving runs it), and for
 * switching a session to Auto. Messages in the limited modes stay free.
 */
export function codeStepUpStrict(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(0|false|off|no)$/i.test((env.CODE_STEP_UP_STRICT ?? "").trim());
}

/**
 * A Code command for a Mac that needs the step-up: one that makes the Mac act (approving a call runs
 * it; denying one doesn't) in a session whose mode, from the Mac's latest snapshot, is Full access.
 * Strict (A1): any approval, and switching to Auto, wherever the session is.
 */
export const macCodeCommandNeedsStepUp = (action: string, args: unknown, sessionMode: string | undefined, strict = false): boolean =>
  (sessionMode === "full" && (MAC_CODE_ACTIONS.has(action) || approves(action, args))) ||
  (strict && (approves(action, args) || asksAuto(action, args, sessionMode)));

/** Switching a session to Auto (or starting one in it). */
const asksAuto = (action: string, args: unknown, sessionMode: string | undefined): boolean =>
  (action === "settings" || action === "create") && !!args && typeof args === "object" && (args as { mode?: unknown }).mode === "auto" && sessionMode !== "auto";

const WHAT: Record<StepUpScope, string> = {
  full_access: "switch a session to Full access",
  mac_command: "send commands to your Mac",
  mac_bit_command: "run bits on your Mac",
};

export function createCodeStepUpGate(d: {
  security: AccountSecurity | null;
  store: { listPasskeysByUserId(userId: string): Promise<Array<{ createdAtMs?: number } | unknown>> } | null | undefined;
  /** The persistent audit log; failures are logged, never thrown. */
  audit?: ((e: StepUpAuditEntry) => Promise<unknown>) | null;
  log?: { info(obj: unknown, msg?: string): void; warn(obj: unknown, msg?: string): void } | null;
  ttlMs?: number;
  /** See CODE_STEP_UP_MIN_FACTOR_AGE_MS (default: from the environment). */
  minFactorAgeMs?: number;
}): CodeStepUpGate {
  const ttlMs = d.ttlMs ?? CODE_CONTROL_STEP_UP_TTL_MS;
  const minFactorAgeMs = d.minFactorAgeMs ?? minFactorAgeMsFromEnv();
  const record = async (e: StepUpAuditEntry) => {
    (e.outcome === "blocked" ? d.log?.warn : d.log?.info)?.call(d.log, { event: "code_control_step_up", ...e }, `code_control_step_up_${e.outcome}`);
    if (d.audit) await d.audit(e).catch((error) => d.log?.warn({ error: String(error) }, "code_control_step_up_audit_failed"));
  };
  return {
    async fresh(req, user) {
      if (!d.security) return false;
      const sessionHash = sessionHashOf(req as unknown as { headers: Record<string, unknown> });
      return !!(await d.security.freshStepUp(user.userId, sessionHash, ttlMs).catch(() => null));
    },
    async check(req, user, what) {
      const sessionHash = sessionHashOf(req as unknown as { headers: Record<string, unknown> });
      const base = { userId: user.userId, session: sessionHash ? sessionHash.slice(0, 16) : null, scope: what.scope, action: what.action, agentId: what.agentId ?? null };
      // iPhone builds before the step-up sheet (they talk through CFNetwork and don't send
      // STEP_UP_CLIENT_HEADER) can't confirm it's you: say where it can be done.
      const ua = typeof req.headers?.["user-agent"] === "string" ? req.headers["user-agent"] : "";
      const iphone = /CFNetwork|EdgeCoderIOS/i.test(ua) && req.headers?.[STEP_UP_CLIENT_HEADER] !== "1";
      const refuse = async (reason: NonNullable<StepUpAuditEntry["reason"]>, methods: SecondFactorMethod[], atMs: number): Promise<CodeStepUpResult> => {
        await record({ ...base, outcome: "blocked", factor: null, atMs, reason });
        const message =
          iphone && reason === "step_up_missing_or_expired"
            ? `To ${WHAT[what.scope]}, confirm it's you first. The iPhone app can't do that yet: use the web or the desktop app.`
            : reason === "no_second_factor"
            ? `To ${WHAT[what.scope]} from here, add a passkey or an authenticator app in Settings > Profile first.`
            : reason === "factor_too_new"
            ? `Your passkey or authenticator app was added less than ${Math.round(minFactorAgeMs / 3_600_000)} hours ago. To ${WHAT[what.scope]} from here, confirm with an older one, try again later, or do it on the Mac.`
            : reason === "unavailable"
              ? `Confirming it's you isn't available on this server, so you can't ${WHAT[what.scope]} from here.`
              : `Confirm it's you (passkey or authenticator code) to ${WHAT[what.scope]}. It lasts ${Math.round(ttlMs / 60_000)} minutes.`;
        return { ok: false, status: 403, body: { error: "step_up_required", scope: what.scope, methods, stepUpSeconds: Math.round(ttlMs / 1000), message } };
      };
      if (!d.security || !d.store) return refuse("unavailable", [], Date.now());
      const fresh = await d.security.freshStepUp(user.userId, sessionHash, ttlMs);
      const atMs = d.security.now();
      if (fresh && minFactorAgeMs > 0) {
        // Rows without the factor's age (made before it was kept): a passkey step-up counts as the newest passkey.
        let since = fresh.factorSinceMs;
        if (since === null && fresh.factor === "passkey") {
          const created = (await d.store.listPasskeysByUserId(user.userId)).map((p) => (p as { createdAtMs?: unknown })?.createdAtMs).filter((t): t is number => typeof t === "number");
          since = created.length ? Math.max(...created) : null;
        }
        if (since !== null && atMs - since < minFactorAgeMs) {
          const [state, passkeys] = await Promise.all([d.security.load(user.userId), d.store.listPasskeysByUserId(user.userId)]);
          return refuse("factor_too_new", d.security.methods(state, passkeys.length), atMs);
        }
      }
      if (fresh) {
        await record({ ...base, outcome: "elevated", factor: fresh.factor, atMs });
        return { ok: true, factor: fresh.factor };
      }
      const [state, passkeys] = await Promise.all([d.security.load(user.userId), d.store.listPasskeysByUserId(user.userId)]);
      const methods = d.security.methods(state, passkeys.length);
      return refuse(methods.length ? "step_up_missing_or_expired" : "no_second_factor", methods, atMs);
    },
  };
}
