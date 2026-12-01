// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * `edgecoder login` / `edgecoder logout`: the terminal's own sign-in to the account (docs/terminal.md).
 *
 * login: asks the portal for a device code (POST /portal/api/cli/login), shows a short code and the
 * page to approve it on (<portal>/portal/cli, signed in on the web), polls until approved and saves
 * the scoped token it gets in ~/.edgecoder/cli-auth.json (0600). With it, `edgecoder code` relays its
 * sessions to the account when no desktop app is doing so (account-relay.ts). The token only works
 * for that relay: it can't open the wallet, settings or anything else on the account.
 * logout: revokes the token on the portal and deletes the file.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export { DEFAULT_PORTAL_URL as DEFAULT_PORTAL } from "../install/options.js";
import { DEFAULT_PORTAL_URL } from "../install/options.js";

export interface CliAuth {
  portalUrl: string;
  token: string;
  accountId: string;
  email: string;
  /** This computer's terminal device id ("t_" + random), the same for every terminal here. */
  deviceId: string;
  savedAtMs: number;
}

export function cliAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.EDGECODER_CLI_AUTH_FILE?.trim() || join(homedir(), ".edgecoder", "cli-auth.json");
}

export function loadCliAuth(path = cliAuthPath()): CliAuth | null {
  try {
    if (!existsSync(path)) return null;
    const j = JSON.parse(readFileSync(path, "utf8")) as Partial<CliAuth>;
    if (typeof j.portalUrl !== "string" || typeof j.token !== "string" || typeof j.accountId !== "string" || typeof j.deviceId !== "string") return null;
    if (!/^acct-[A-Za-z0-9_.:-]{1,128}$/.test(j.accountId) || !/^[A-Za-z0-9_-]{8,48}$/.test(j.deviceId)) return null;
    return { portalUrl: j.portalUrl, token: j.token, accountId: j.accountId, email: typeof j.email === "string" ? j.email : "", deviceId: j.deviceId, savedAtMs: Number(j.savedAtMs) || 0 };
  } catch {
    return null;
  }
}

export function saveCliAuth(auth: CliAuth, path = cliAuthPath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 });
  // writeFileSync keeps an existing file's mode: tighten it either way.
  chmodSync(path, 0o600);
}

export function newTerminalDeviceId(): string {
  return `t_${randomBytes(12).toString("hex")}`;
}

type Fetch = typeof fetch;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function portalFrom(argv: string[], env: NodeJS.ProcessEnv): string {
  const i = argv.indexOf("--portal");
  const raw = (i >= 0 ? argv[i + 1] : undefined) ?? env.EDGECODER_PORTAL_URL ?? DEFAULT_PORTAL_URL;
  return raw.replace(/\/+$/, "");
}

export interface LoginDeps {
  fetch?: Fetch;
  out?: (s: string) => void;
  env?: NodeJS.ProcessEnv;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export async function runLogin(argv: string[], deps: LoginDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const out = deps.out ?? ((s: string) => process.stdout.write(`${s}\n`));
  const f = deps.fetch ?? fetch;
  const wait = deps.sleep ?? sleep;
  const now = deps.now ?? Date.now;
  if (argv.includes("--help") || argv.includes("-h")) {
    out("Usage: edgecoder login [--portal <url>]\nSigns this terminal in to your EdgeCoder account, so `edgecoder code` sessions show on the web, the app and your iPhone.");
    return 0;
  }
  const portalUrl = portalFrom(argv, env);
  const path = cliAuthPath(env);
  const have = loadCliAuth(path);
  let start: { deviceCode?: string; userCode?: string; verificationPath?: string; expiresIn?: number; interval?: number };
  try {
    const r = await f(`${portalUrl}/portal/api/cli/login`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    start = (await r.json()) as typeof start;
  } catch (err) {
    out(`Couldn't reach ${portalUrl}: ${(err as Error).message}`);
    return 1;
  }
  if (typeof start.deviceCode !== "string" || typeof start.userCode !== "string") {
    out(`${portalUrl} didn't start a sign-in. Is it an EdgeCoder portal?`);
    return 1;
  }
  out(`Open ${portalUrl}${start.verificationPath ?? "/portal/cli"} (signed in) and enter this code:\n\n    ${start.userCode}\n`);
  out("Waiting for approval…");
  const until = now() + Math.min(15 * 60, Math.max(30, Number(start.expiresIn) || 600)) * 1000;
  const every = Math.min(10, Math.max(1, Number(start.interval) || 3)) * 1000;
  while (now() < until) {
    await wait(every);
    let status = 0;
    let j: { token?: unknown; accountId?: unknown; email?: unknown; error?: unknown } = {};
    try {
      const r = await f(`${portalUrl}/portal/api/cli/login/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deviceCode: start.deviceCode }) });
      status = r.status;
      j = (await r.json().catch(() => ({}))) as typeof j;
    } catch {
      continue; // offline for a moment: keep waiting
    }
    if (status === 200 && typeof j.token === "string" && typeof j.accountId === "string") {
      // Another account signing in here revokes the old token (it would otherwise stay valid).
      if (have && have.token !== j.token) await revoke(f, have).catch(() => undefined);
      const auth: CliAuth = { portalUrl, token: j.token, accountId: j.accountId, email: typeof j.email === "string" ? j.email : "", deviceId: have?.deviceId ?? newTerminalDeviceId(), savedAtMs: now() };
      saveCliAuth(auth, path);
      out(`Signed in${auth.email ? ` as ${auth.email}` : ""}. Sessions you run with \`edgecoder code\` now show on your account.`);
      return 0;
    }
    if (status === 400 && j.error === "authorization_pending") continue;
    if (status === 429 || status >= 500) continue;
    out(j.error === "access_denied" ? "The sign-in was denied." : "The code expired. Run `edgecoder login` again.");
    return 1;
  }
  out("The code expired. Run `edgecoder login` again.");
  return 1;
}

async function revoke(f: Fetch, auth: CliAuth): Promise<boolean> {
  const r = await f(`${auth.portalUrl}/portal/api/cli/logout`, { method: "POST", headers: { authorization: `Bearer ${auth.token}`, "content-type": "application/json" }, body: "{}" });
  return r.ok || r.status === 401;
}

export async function runLogout(argv: string[], deps: LoginDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const out = deps.out ?? ((s: string) => process.stdout.write(`${s}\n`));
  const f = deps.fetch ?? fetch;
  if (argv.includes("--help") || argv.includes("-h")) {
    out("Usage: edgecoder logout\nSigns this terminal out of your EdgeCoder account.");
    return 0;
  }
  const path = cliAuthPath(env);
  const auth = loadCliAuth(path);
  if (!auth) {
    out("This terminal isn't signed in.");
    if (existsSync(path)) rmSync(path, { force: true });
    return 0;
  }
  const revoked = await revoke(f, auth).catch(() => false);
  rmSync(path, { force: true });
  out(revoked ? "Signed out." : `Signed out here. ${auth.portalUrl} couldn't be reached to revoke the sign-in; it ends on its own, or sign out everywhere on the web.`);
  return 0;
}
