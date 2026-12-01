// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * A terminal on its own syncs: while `edgecoder code` runs and no desktop app has said who is
 * signed in on the provider it uses, the terminal tells that provider (PUT /v1/ide/app/identity,
 * kind "terminal", its CLI token from `edgecoder login`), and the provider's own app relay
 * (src/apps/ide/app-relay-client.ts) sends the account its sessions and runs the commands sent to
 * them, exactly as for the desktop app.
 *
 * One relay per provider: the identity lives on the provider, so
 *   - the desktop app signed in there wins: the terminal leaves it alone, and when the app takes
 *     over from a terminal the relay client takes the terminal's device off the account's lists;
 *   - several terminals sharing one provider share one device id (this computer's, from login),
 *     so they never list the same sessions twice;
 *   - a terminal with its own provider on another port (--standalone --port) is its own device
 *     ("<id>-p<port>"), and terminals on several computers each relay their own: all at once.
 * The terminal checks every few seconds and takes the relay back when nobody holds it (the app
 * signed out, the provider restarted); on exit it hands it back (DELETE) if it still holds it.
 */

import { hostname } from "node:os";
import type { CliAuth } from "./login.js";

export const DEFAULT_PROVIDER_PORT = 4304;
export const RELAY_CHECK_MS = 10_000;

export type IdentityState = { accountId: string | null; deviceId: string | null };
/** A call to the provider's identity route (with the IDE token). */
export type IdentityCall = (method: "GET" | "PUT" | "DELETE", body?: unknown) => Promise<{ status: number; json: unknown }>;

export function terminalDeviceId(auth: Pick<CliAuth, "deviceId">, providerPort: number): string {
  return providerPort === DEFAULT_PROVIDER_PORT ? auth.deviceId : `${auth.deviceId}-p${providerPort}`;
}

export function fetchIdentityCall(baseUrl: string, ideToken: string, f: typeof fetch = fetch): IdentityCall {
  return async (method, body) => {
    const r = await f(`${baseUrl.replace(/\/+$/, "")}/v1/ide/app/identity`, {
      method,
      headers: { authorization: `Bearer ${ideToken}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await r.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: r.status, json };
  };
}

export type RelayState = "relaying" | "app" | "signed-out" | "unsupported";

export class TerminalRelay {
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  state: RelayState = "signed-out";
  readonly deviceId: string | null;

  constructor(
    private readonly opts: {
      call: IdentityCall;
      auth: CliAuth | null;
      providerPort: number;
      machineName?: string;
      checkMs?: number;
      onState?: (s: RelayState) => void;
    },
  ) {
    this.deviceId = opts.auth ? terminalDeviceId(opts.auth, opts.providerPort) : null;
  }

  private set(s: RelayState): void {
    if (s !== this.state) {
      this.state = s;
      this.opts.onState?.(s);
    }
  }

  /** One check: take the relay when nobody holds it, leave it to the app when the app does. */
  async check(): Promise<RelayState> {
    const auth = this.opts.auth;
    if (!auth || !this.deviceId) {
      this.set("signed-out");
      return this.state;
    }
    const got = await this.opts.call("GET").catch(() => null);
    if (!got || got.status === 404) {
      // An older provider without the app relay.
      this.set("unsupported");
      return this.state;
    }
    const now = (got.json ?? {}) as IdentityState;
    if (now.accountId && now.deviceId !== this.deviceId) {
      this.set("app");
      return this.state;
    }
    if (now.accountId && now.deviceId === this.deviceId) {
      // Ours (or another terminal's here, the same device): said again in case the token changed.
      if (this.state === "relaying") return this.state;
    }
    const put = await this.opts
      .call("PUT", { portalUrl: auth.portalUrl, token: auth.token, accountId: auth.accountId, deviceId: this.deviceId, machineName: (this.opts.machineName ?? defaultMachineName()).slice(0, 80), kind: "terminal" })
      .catch(() => null);
    this.set(put && put.status === 200 ? "relaying" : put && put.status === 404 ? "unsupported" : this.state);
    return this.state;
  }

  async start(): Promise<RelayState> {
    const s = await this.check();
    if (this.opts.auth) this.loop();
    return s;
  }

  private loop(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.check()
        .catch(() => undefined)
        .finally(() => this.loop());
    }, this.opts.checkMs ?? RELAY_CHECK_MS);
    this.timer.unref?.();
  }

  /** The terminal is closing: hand the relay back if this device still holds it. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    if (!this.deviceId) return;
    const got = await this.opts.call("GET").catch(() => null);
    const now = (got?.json ?? {}) as IdentityState;
    if (now.deviceId === this.deviceId) await this.opts.call("DELETE").catch(() => undefined);
  }
}

export function defaultMachineName(): string {
  return `Terminal on ${hostname().replace(/\.local$/, "")}`;
}

/** What the terminal says about syncing when it starts (one short line, or nothing). */
export function relayNote(s: RelayState, ownProvider: boolean): string | null {
  if (s === "relaying") return "Syncing this terminal's sessions to your account.";
  if (s === "signed-out") return ownProvider ? "Run `edgecoder login` to see these sessions on the web and your phone." : null;
  return null;
}
