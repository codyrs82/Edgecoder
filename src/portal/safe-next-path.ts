// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/*
 * ?next= after signing in (the terminal sign-in page, routes/cli-login.ts, sends people to
 * /portal?next=/portal/cli). Only a path under /portal on this site is accepted. The checks run
 * on the normalized URL as well as the raw string: "/.//evil.com" passes a raw "no //" check but
 * normalizes to "//evil.com", which a browser treats as another host.
 *
 * The sign-in page (pages/home.ts) has its own copy in browser JS; keep the two in step.
 */
const BASE = "https://edgecoder.invalid";

export function safePortalNextPath(next: unknown): string | null {
  if (typeof next !== "string" || !next || next.length > 512) return null;
  if (next.charAt(0) !== "/" || next.charAt(1) === "/" || next.includes("\\") || /\s/.test(next)) return null;
  let u: URL;
  try {
    u = new URL(next, BASE);
  } catch {
    return null;
  }
  if (u.origin !== BASE) return null;
  const out = u.pathname + u.search + u.hash;
  if (out.startsWith("//") || out.includes("\\")) return null;
  if (u.pathname !== "/portal" && !u.pathname.startsWith("/portal/")) return null;
  return out;
}
