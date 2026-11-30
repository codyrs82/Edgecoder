// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The Fly Machines API for the workspaces app (docs/cloud-workspaces.md, Phase 2): create, wait,
 * suspend, start and destroy one machine per workspace. Authenticated with FLY_WORKSPACES_TOKEN, a
 * deploy token for that app only. The token is never logged or put in an error message.
 *
 * https://fly.io/docs/machines/api/machines-resource/
 */

import { WORKSPACE_GUEST, WORKSPACE_PORT, WORKSPACE_ROOTFS_GB } from "./logic.js";

export const FLY_MACHINES_API = "https://api.machines.dev/v1";

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export interface FlyMachine {
  id: string;
  state: string;
  region?: string;
}

export class FlyApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface CreateMachineInput {
  name: string;
  region: string;
  image: string;
  env: Record<string, string>;
  metadata: Record<string, string>;
}

export class FlyMachines {
  private readonly fetch: FetchLike;
  private readonly base: string;

  constructor(private readonly opts: { app: string; token: string; fetch?: FetchLike; baseUrl?: string; timeoutMs?: number }) {
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init) as never);
    this.base = `${(opts.baseUrl ?? FLY_MACHINES_API).replace(/\/$/, "")}/apps/${encodeURIComponent(opts.app)}/machines`;
  }

  toJSON(): string {
    return "[FlyMachines]";
  }

  private async call(method: string, path: string, body?: unknown, okStatuses: number[] = [200]): Promise<unknown> {
    const res = await this.fetch(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.opts.token}`, "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
    });
    if (!okStatuses.includes(res.status)) {
      // Fly's error text names the machine or the app at most; cut it short anyway.
      const text = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
      throw new FlyApiError(res.status, `fly ${method} ${path.split("?")[0] || "/"}: ${res.status}${text ? ` ${text}` : ""}`);
    }
    return res.json().catch(() => ({}));
  }

  /**
   * A new machine for one workspace: shared-cpu-2x, 2 GB, 10 GB rootfs, no volume; behind Fly's
   * proxy on 443 (TLS to the executor's port) so only requests through the proxy reach it; started
   * again by the proxy when suspended; never restarted on exit (a crashed workspace is made anew).
   */
  async create(input: CreateMachineInput): Promise<FlyMachine> {
    const out = (await this.call("POST", "", {
      name: input.name,
      region: input.region,
      config: {
        image: input.image,
        env: input.env,
        metadata: input.metadata,
        guest: { ...WORKSPACE_GUEST },
        rootfs: { size_gb: WORKSPACE_ROOTFS_GB },
        restart: { policy: "no" },
        auto_destroy: false,
        services: [
          {
            protocol: "tcp",
            internal_port: WORKSPACE_PORT,
            autostart: true,
            autostop: "off",
            ports: [{ port: 443, handlers: ["tls", "http"] }],
          },
        ],
        checks: { executor: { type: "http", port: WORKSPACE_PORT, path: "/health", interval: "15s", timeout: "5s", grace_period: "10s" } },
      },
    })) as Partial<FlyMachine>;
    if (typeof out?.id !== "string") throw new FlyApiError(502, "fly create: no machine id");
    return { id: out.id, state: String(out.state ?? "created"), region: out.region };
  }

  async get(id: string): Promise<FlyMachine | null> {
    try {
      const m = (await this.call("GET", `/${encodeURIComponent(id)}`)) as Partial<FlyMachine>;
      return { id, state: String(m?.state ?? "unknown"), region: m?.region };
    } catch (err) {
      if (err instanceof FlyApiError && err.status === 404) return null;
      throw err;
    }
  }

  /** Wait for a state (Fly holds the request up to the timeout, at most 60 s). */
  async waitFor(id: string, state: "started" | "stopped" | "suspended" | "destroyed", timeoutS = 60): Promise<void> {
    await this.call("GET", `/${encodeURIComponent(id)}/wait?state=${state}&timeout=${Math.max(1, Math.min(60, Math.floor(timeoutS)))}`);
  }

  async start(id: string): Promise<void> {
    await this.call("POST", `/${encodeURIComponent(id)}/start`);
  }

  async suspend(id: string): Promise<void> {
    await this.call("POST", `/${encodeURIComponent(id)}/suspend`);
  }

  /** Destroy (forced: a running machine goes too). A machine that's already gone is fine. */
  async destroy(id: string): Promise<void> {
    try {
      await this.call("DELETE", `/${encodeURIComponent(id)}?force=true`);
    } catch (err) {
      if (err instanceof FlyApiError && err.status === 404) return;
      throw err;
    }
  }
}
