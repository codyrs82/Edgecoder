// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * `edgecoder login` / `edgecoder logout`: the terminal's own sign-in to the account (docs/terminal.md).
 *
 * login: asks the portal for a device code (POST /portal/api/cli/login), shows a short code and the
 * page to approve it on (<portal>/portal/cli, signed in on the web), polls until approved and saves
 * the scoped token it gets in ~/.edgecoder/cli-auth.json (0600).
 * When the EdgeCoder desktop app is installed it approves instead: the terminal writes the pending
 * code to ~/.edgecoder/cli-login-pending.json (0600) and opens edgecoder://cli-approve?code=...; the
 * app (desktop/src-tauri/src/cli_approve.rs) acts only on a code that matches that file, shows an
 * approve screen and writes <pending>.ack. No ack within APP_ANSWER_MS (app missing, signed out,
 * or signed in to another portal): the terminal opens the browser page instead. With it, `edgecoder code` relays its
 * sessions to the account when no desktop app is doing so (account-relay.ts). The token only works
 * for that relay: it can't open the wallet, settings or anything else on the account.
 * logout: revokes the token on the portal and deletes the file.
 */

import { spawn } from "node:child_process";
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

/**
 * Where a waiting `edgecoder login` leaves its code for the desktop app. The app reads the same
 * default (~/.edgecoder/cli-login-pending.json) or EDGECODER_CLI_LOGIN_PENDING_FILE; with only
 * EDGECODER_CLI_AUTH_FILE set it sits next to that file (the app then won't see it: browser page).
 */
export function cliLoginPendingPath(env: NodeJS.ProcessEnv = process.env): string {
  const own = env.EDGECODER_CLI_LOGIN_PENDING_FILE?.trim();
  if (own) return own;
  const auth = env.EDGECODER_CLI_AUTH_FILE?.trim();
  return auth ? join(dirname(auth), "cli-login-pending.json") : join(homedir(), ".edgecoder", "cli-login-pending.json");
}

/** How long the terminal waits for the desktop app to show the approve screen before opening the browser page. */
export const APP_ANSWER_MS = 15_000;

/** The link that asks the desktop app to approve a terminal sign-in. */
export function cliApproveLink(userCode: string): string {
  return `edgecoder://cli-approve?code=${encodeURIComponent(userCode)}`;
}

/** The command that opens a URL (or an edgecoder:// link) with the system's handler. */
export function openCommand(url: string, platform: NodeJS.Platform = process.platform): [string, string[]] {
  if (platform === "darwin") return ["open", [url]];
  if (platform === "win32") return ["rundll32", ["url.dll,FileProtocolHandler", url]];
  return ["xdg-open", [url]];
}

/** Opens `url`; false when nothing could (no handler for the scheme, no opener). */
function systemOpen(url: string): Promise<boolean> {
  // Never from a test run: it would open the real app or browser on the machine running the tests.
  if (process.env.VITEST) return Promise.resolve(false);
  const [cmd, args] = openCommand(url);
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: "ignore", detached: process.platform !== "win32" });
      const t = setTimeout(() => resolve(true), 10_000);
      child.once("error", () => { clearTimeout(t); resolve(false); });
      child.once("exit", (code) => { clearTimeout(t); resolve(code === 0); });
      child.unref();
    } catch {
      resolve(false);
    }
  });
}

/** True where opening the app or a browser would show on someone's screen (not over SSH, not headless Linux). */
export function canOpenHere(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): boolean {
  if (env.SSH_CONNECTION || env.SSH_TTY) return false;
  if (platform === "linux") return !!(env.DISPLAY || env.WAYLAND_DISPLAY);
  return true;
}

function writePending(path: string, p: { userCode: string; portalUrl: string; expiresAtMs: number }): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    rmSync(`${path}.ack`, { force: true });
    writeFileSync(path, `${JSON.stringify(p)}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
    return true;
  } catch {
    return false;
  }
}

/** The desktop app answered: it wrote this code to <pending>.ack. */
function appAnswered(path: string, userCode: string): boolean {
  try {
    return readFileSync(`${path}.ack`, "utf8").trim() === userCode;
  } catch {
    return false;
  }
}

/** Removes the pending file and its ack, unless another `edgecoder login` has replaced them since. */
function clearPending(path: string, userCode: string): void {
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as { userCode?: unknown };
    if (j.userCode !== userCode) return;
  } catch {
    /* gone or unreadable: still drop a stale ack */
  }
  rmSync(path, { force: true });
  rmSync(`${path}.ack`, { force: true });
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
  /** Opens a URL or an edgecoder:// link; false when nothing could. Defaults to the system opener. */
  open?: (url: string) => Promise<boolean>;
  /** The OS to decide for (whether anyone would see the app or browser open). Defaults to this one. */
  platform?: NodeJS.Platform;
}

export async function runLogin(argv: string[], deps: LoginDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const out = deps.out ?? ((s: string) => process.stdout.write(`${s}\n`));
  const f = deps.fetch ?? fetch;
  const wait = deps.sleep ?? sleep;
  const now = deps.now ?? Date.now;
  if (argv.includes("--help") || argv.includes("-h")) {
    out("Usage: edgecoder login [--portal <url>] [--browser | --no-open]\nSigns this terminal in to your EdgeCoder account, so `edgecoder code` sessions show on the web, the app and your iPhone.\nApproves in the EdgeCoder app when it's installed; --browser uses the web page, --no-open only prints the code.");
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
  const userCode = start.userCode;
  const deviceCode = start.deviceCode;
  const pageUrl = `${portalUrl}${start.verificationPath ?? "/portal/cli"}`;
  const until = now() + Math.min(15 * 60, Math.max(30, Number(start.expiresIn) || 600)) * 1000;
  const every = Math.min(10, Math.max(1, Number(start.interval) || 3)) * 1000;
  const opener = deps.open ?? systemOpen;
  const mayOpen = !argv.includes("--no-open") && env.EDGECODER_LOGIN_NO_OPEN !== "1" && canOpenHere(env, deps.platform);
  const pendingPath = cliLoginPendingPath(env);
  // The app first; the browser page when it isn't installed or doesn't answer in time.
  let appWaitUntil = 0;
  if (mayOpen && !argv.includes("--browser") && writePending(pendingPath, { userCode, portalUrl, expiresAtMs: until })) {
    if (await opener(cliApproveLink(userCode)).catch(() => false)) appWaitUntil = now() + APP_ANSWER_MS;
    else clearPending(pendingPath, userCode);
  }
  const openPage = async () => {
    if (mayOpen && (await opener(pageUrl).catch(() => false))) out(`Opened ${pageUrl} in your browser.`);
  };
  if (appWaitUntil) {
    out(`Approve this sign-in in the EdgeCoder app, or open ${pageUrl} (signed in) and enter this code:\n\n    ${userCode}\n`);
  } else {
    out(`Open ${pageUrl} (signed in) and enter this code:\n\n    ${userCode}\n`);
    await openPage();
  }
  out("Waiting for approval…");
  try {
    let appState: "waiting" | "answered" | "gave_up" = appWaitUntil ? "waiting" : "gave_up";
    while (now() < until) {
      await wait(every);
      if (appState === "waiting") {
        if (appAnswered(pendingPath, userCode)) {
          appState = "answered";
          out("Approve it in the EdgeCoder app.");
        } else if (now() >= appWaitUntil) {
          appState = "gave_up";
          clearPending(pendingPath, userCode);
          out("The EdgeCoder app didn't answer.");
          await openPage();
        }
      }
      let status = 0;
      let j: { token?: unknown; accountId?: unknown; email?: unknown; error?: unknown } = {};
      try {
        const r = await f(`${portalUrl}/portal/api/cli/login/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deviceCode }) });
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
  } finally {
    if (appWaitUntil) clearPending(pendingPath, userCode);
  }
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
