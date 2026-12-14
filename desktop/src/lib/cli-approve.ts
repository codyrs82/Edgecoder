// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * `edgecoder login` approved in this app. The terminal opens edgecoder://cli-approve?code=...; the
 * shell (src-tauri/src/cli_approve.rs) keeps the code only when a terminal on this computer is
 * waiting on it, and the page asks for it here. The app answers (ack) only when it is signed in to
 * the same portal the terminal is signing in to; otherwise the terminal opens the browser page.
 * Approving posts the code to the portal's POST /portal/api/cli/approve with this app's session.
 */

import { loadSessionToken } from "./api";
import { portalUrl } from "./endpoints";

export interface CliApprove {
  userCode: string;
  portalUrl: string;
}

export interface CliApproveDeps {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  fetch: typeof fetch;
  portal: string;
  sessionToken: string | null;
}

export type CliAnswer = "ok" | "expired" | "signed_out" | "error";

async function defaultDeps(): Promise<CliApproveDeps | null> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return { invoke, fetch: (...a) => fetch(...a), portal: portalUrl(), sessionToken: loadSessionToken() };
  } catch {
    return null; // Not running inside Tauri (dev / web build).
  }
}

function origin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** The terminal and this app talk to the same portal (so this app's approval reaches its sign-in). */
export function samePortal(a: string, b: string): boolean {
  const x = origin(a);
  return x !== null && x === origin(b);
}

/**
 * The terminal sign-in to show now, if a cli-approve link brought one (taken once). Tells the
 * terminal the app is showing it; null when there is none or it is for another portal.
 */
export async function nextCliApprove(deps?: CliApproveDeps | null): Promise<CliApprove | null> {
  const d = deps === undefined ? await defaultDeps() : deps;
  if (!d || !d.sessionToken) return null;
  let a: CliApprove | null = null;
  try {
    a = await d.invoke<CliApprove | null>("take_cli_approve");
  } catch {
    return null; // An older shell without the command.
  }
  if (!a || typeof a.userCode !== "string" || !samePortal(a.portalUrl, d.portal)) return null;
  try {
    await d.invoke("ack_cli_approve", { code: a.userCode });
  } catch {
    return null; // The terminal stopped waiting meanwhile.
  }
  return a;
}

/** Approve (or deny) the terminal's code on the portal, as the account signed in here. */
export async function answerCliLogin(userCode: string, deny: boolean, deps?: CliApproveDeps | null): Promise<CliAnswer> {
  const d = deps === undefined ? await defaultDeps() : deps;
  const token = d?.sessionToken ?? loadSessionToken();
  const doFetch = d?.fetch ?? fetch;
  const base = (d?.portal ?? portalUrl()).replace(/\/+$/, "");
  if (!token) return "signed_out";
  let res: Response;
  try {
    res = await doFetch(`${base}/portal/api/cli/approve`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
      credentials: "include",
      body: JSON.stringify(deny ? { userCode, deny: true } : { userCode }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return "error";
  }
  if (res.ok) return "ok";
  if (res.status === 401) return "signed_out";
  if (res.status === 404) return "expired";
  return "error";
}

/** What the app says after an answer (a short line; the terminal says the rest). */
export function cliAnswerText(r: CliAnswer, denied: boolean): { text: string; kind: "success" | "info" | "error" } {
  switch (r) {
    case "ok":
      return denied ? { text: "Terminal sign-in denied.", kind: "info" } : { text: "Terminal signed in.", kind: "success" };
    case "expired":
      return { text: "That code expired. Run edgecoder login again.", kind: "error" };
    case "signed_out":
      return { text: "Sign in to the app again, then run edgecoder login.", kind: "error" };
    default:
      return { text: "Couldn't approve right now. Try again.", kind: "error" };
  }
}
