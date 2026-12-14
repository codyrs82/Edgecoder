// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Where the portal sends its credit-account admin calls (POST /credits/accounts, the welcome
 * plan-grant). In production the control plane runs inside each seed (all-in-one) and shares their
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

type Requester = (url: string, init: { method: string; headers: Record<string, string>; body: string; headersTimeout: number; bodyTimeout: number }) => Promise<{ statusCode: number; body: { json(): Promise<unknown> } }>;

/**
 * POST `body` to `path` with the admin token, trying each URL in order. A network error, 404 (not a
 * control plane) or 5xx moves on to the next URL; any other answer is returned. The routes this
 * serves are idempotent (upsert, keyed plan grant), so a retry on another seed is safe.
 */
export async function postControlPlaneAdmin(opts: {
  urls: string[];
  token: string | undefined;
  path: string;
  body: unknown;
  timeoutMs?: number;
  request?: Requester;
}): Promise<ControlPlaneAdminResult> {
  if (!opts.urls.length || !opts.token) return { status: 503, body: null, reason: "not_configured" };
  const send = opts.request ?? (request as unknown as Requester);
  const timeout = opts.timeoutMs ?? 7000;
  let last: ControlPlaneAdminResult = { status: 503, body: null, reason: "network_error" };
  for (const base of opts.urls) {
    try {
      const res = await send(`${base}${opts.path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${opts.token}` },
        body: JSON.stringify(opts.body),
        headersTimeout: timeout,
        bodyTimeout: timeout,
      });
      let json: unknown = null;
      try { json = await res.body.json(); } catch {}
      if (res.statusCode === 404 || res.statusCode >= 500) {
        last = { status: res.statusCode, body: json, reason: `http_${res.statusCode}` };
        continue;
      }
      return res.statusCode >= 200 && res.statusCode < 300
        ? { status: res.statusCode, body: json }
        : { status: res.statusCode, body: json, reason: `http_${res.statusCode}` };
    } catch {
      last = { status: 503, body: null, reason: "network_error" };
    }
  }
  return last;
}
