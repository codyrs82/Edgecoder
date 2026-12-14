// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Where the portal sends its control-plane calls (credit accounts, the welcome plan-grant, balances
 * and history for the dashboard, agent links, network summaries, ops). In production the control plane runs inside each seed (all-in-one) and shares their
 * database; its public port is IPv4 only, so the portal reaches it over Fly's private network at the
 * seeds' CONTROL_PLANE_ADMIN_LISTEN_PORT (CONTROL_PLANE_ADMIN_URLS). CONTROL_PLANE_URL, when set,
 * still wins, as before.
 */
import { request } from "undici";

export function controlPlaneAdminUrls(controlPlaneUrl: string | undefined, env: Record<string, string | undefined> = process.env): string[] {
  const raw = controlPlaneUrl?.trim() ? controlPlaneUrl : env.CONTROL_PLANE_ADMIN_URLS ?? "";
  const urls = raw.split(",").map((u) => u.trim().replace(/\/+$/, "")).filter((u) => /^https?:\/\//i.test(u));
  return [...new Set(urls)];
}

export interface ControlPlaneAdminResult {
  status: number;
  body: any;
  /** Set when no URL answered with a usable status: "not_configured", "http_<status>" or "network_error". */
  reason?: string;
}

type Requester = (url: string, init: { method: string; headers: Record<string, string>; body?: string; headersTimeout: number; bodyTimeout: number }) => Promise<{ statusCode: number; body: { json(): Promise<unknown> } }>;

export interface ControlPlaneAdminRequest {
  urls: string[];
  token: string | undefined;
  path: string;
  /** Sent as JSON (with content-type) when given. */
  body?: unknown;
  /** Extra headers (the portal service token); the admin token is always sent as Bearer. */
  headers?: Record<string, string>;
  timeoutMs?: number;
  /**
   * Default true. false (a call that must not run twice, e.g. an install trigger): only a URL that
   * could not be reached (connection refused, DNS, connect timeout) or answered 404 moves on; a 5xx
   * or a timeout after the request went out is returned as is.
   */
  idempotent?: boolean;
  request?: Requester;
}

/** Errors that mean the request never reached the server, so trying the next URL cannot repeat it. */
const UNREACHABLE_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
function unreachable(err: unknown): boolean {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  return UNREACHABLE_CODES.has(String(e?.code ?? "")) || UNREACHABLE_CODES.has(String(e?.cause?.code ?? ""));
}

/**
 * Call `path` with the admin token, trying each URL in order. A network error, 404 (not a control
 * plane) or 5xx moves on to the next URL; any other answer is returned. The seeds share one
 * database, so any of them answers the same reads and idempotent writes (see `idempotent`).
 */
export async function requestControlPlaneAdmin(method: "GET" | "POST", opts: ControlPlaneAdminRequest): Promise<ControlPlaneAdminResult> {
  if (!opts.urls.length || !opts.token) return { status: 503, body: null, reason: "not_configured" };
  const send = opts.request ?? (request as unknown as Requester);
  const timeout = opts.timeoutMs ?? 7000;
  const idempotent = opts.idempotent !== false;
  const hasBody = opts.body !== undefined;
  const headers: Record<string, string> = { ...(opts.headers ?? {}), authorization: `Bearer ${opts.token}` };
  if (hasBody) headers["content-type"] = "application/json";
  let last: ControlPlaneAdminResult = { status: 503, body: null, reason: "network_error" };
  for (const base of opts.urls) {
    try {
      const res = await send(`${base}${opts.path}`, {
        method,
        headers,
        ...(hasBody ? { body: JSON.stringify(opts.body) } : {}),
        headersTimeout: timeout,
        bodyTimeout: timeout,
      });
      let json: unknown = null;
      try { json = await res.body.json(); } catch {}
      if (res.statusCode === 404 || (idempotent && res.statusCode >= 500)) {
        last = { status: res.statusCode, body: json, reason: `http_${res.statusCode}` };
        continue;
      }
      return res.statusCode >= 200 && res.statusCode < 300
        ? { status: res.statusCode, body: json }
        : { status: res.statusCode, body: json, reason: `http_${res.statusCode}` };
    } catch (err) {
      last = { status: 503, body: null, reason: "network_error" };
      if (!idempotent && !unreachable(err)) return last;
    }
  }
  return last;
}

/** POST `body` to `path` (requestControlPlaneAdmin). The credit-account routes are idempotent (upsert, keyed plan grant). */
export function postControlPlaneAdmin(opts: ControlPlaneAdminRequest & { body: unknown }): Promise<ControlPlaneAdminResult> {
  return requestControlPlaneAdmin("POST", opts);
}

/** GET `path` (requestControlPlaneAdmin): balances, history, wallets, catalog, summaries. */
export function getControlPlaneAdmin(opts: Omit<ControlPlaneAdminRequest, "body">): Promise<ControlPlaneAdminResult> {
  return requestControlPlaneAdmin("GET", opts);
}
