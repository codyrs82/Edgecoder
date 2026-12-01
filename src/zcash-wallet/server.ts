// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The Zcash wallet service (docs/plans-design.md "Built: step 4"): the API in
 * src/economy/zcash-wallet-client.ts over a viewing-key-only wallet (backend.ts). It never sees a
 * spending key or seed, and has no call that sends funds.
 *
 *   GET  /health                   liveness (no token)
 *   GET  /v1/status                { network, synced, height }
 *   POST /v1/addresses             { label, meta } -> a fresh Orchard address (same label: same address)
 *   GET  /v1/addresses/:label      the address, its meta and the notes paid to it
 *
 * Run: node dist/zcash-wallet/server.js (deploy/fly/fly.zcash.toml). Fly private network only.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import { safeTokenEqual } from "../common/crypto-utils.js";
import { validShieldedAddress } from "../economy/direct/zcash.js";
import { noteKey, type WalletNote } from "../economy/zcash-payments.js";
import { validWalletLabel } from "../economy/zcash-wallet-client.js";
import type { ZcashWalletBackend } from "./backend.js";
import type { AddressRegistry } from "./registry.js";

export interface ZcashWalletServerDeps {
  token: string;
  network: "main" | "test";
  registry: AddressRegistry;
  backend: ZcashWalletBackend;
  now?: () => number;
  logger?: boolean;
}

export function buildZcashWalletServer(d: ZcashWalletServerDeps): FastifyInstance {
  const app = Fastify({ logger: d.logger ?? false, bodyLimit: 32 * 1024 });
  const now = d.now ?? Date.now;
  // One address derivation at a time (the index is reserved before the wallet is asked).
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = chain.then(fn, fn);
    chain = p.catch(() => undefined);
    return p;
  };

  app.addHook("onRequest", async (req, reply) => {
    if (req.url === "/health") return;
    const auth = String(req.headers.authorization ?? "");
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!token || !safeTokenEqual(token, d.token)) return reply.code(401).send({ error: "unauthorized" });
  });

  app.get("/health", async () => ({ ok: true }));

  app.get("/v1/status", async (_req, reply) => {
    try {
      const s = await d.backend.status();
      return { network: d.network, ...s };
    } catch {
      return reply.code(502).send({ error: "wallet_unreachable" });
    }
  });

  app.post("/v1/addresses", async (req, reply) => {
    const parsed = z.object({ label: z.string().refine(validWalletLabel), meta: z.record(z.string(), z.unknown()).default({}) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request" });
    const { label, meta } = parsed.data;
    try {
      const entry = await serial(async () => {
        const cur = d.registry.get(label);
        if (cur) return cur;
        const index = d.registry.reserveIndex();
        const address = await d.backend.deriveAddress(index);
        if (!validShieldedAddress(address, d.network)) throw new Error("zcash_wallet_bad_address");
        const e = { label, address, index, meta, createdAtMs: now(), seen: {} };
        d.registry.put(e);
        return e;
      });
      return { label, address: entry.address, createdAtMs: entry.createdAtMs };
    } catch (err) {
      req.log.warn({ err: (err as Error).message }, "zcash_wallet_derive_failed");
      return reply.code(502).send({ error: "wallet_unreachable" });
    }
  });

  app.get("/v1/addresses/:label", async (req, reply) => {
    const label = String((req.params as { label?: string }).label ?? "");
    const entry = validWalletLabel(label) ? d.registry.get(label) : null;
    if (!entry) return reply.code(404).send({ error: "unknown_label" });
    let raw;
    try {
      raw = await d.backend.received(entry.address);
    } catch {
      return reply.code(502).send({ error: "wallet_unreachable" });
    }
    const t = now();
    const fresh: Record<string, number> = {};
    for (const n of raw) if (entry.seen[noteKey(n)] === undefined) fresh[noteKey(n)] = t;
    if (Object.keys(fresh).length) d.registry.markSeen(label, fresh);
    const seen = { ...fresh, ...entry.seen };
    const notes: WalletNote[] = raw.map((n) => ({
      txid: n.txid,
      index: n.index,
      zat: n.zat,
      confirmations: n.confirmations,
      // The earlier of when this service first saw it and its block time.
      firstSeenMs: Math.min(seen[noteKey(n)] ?? t, n.blockTimeMs ?? Number.POSITIVE_INFINITY),
    }));
    return { label, address: entry.address, meta: entry.meta, createdAtMs: entry.createdAtMs, notes };
  });

  return app;
}

const invokedDirectly = process.argv[1] && /zcash-wallet[\\/]server\.(js|ts)$/.test(process.argv[1]);
if (invokedDirectly) {
  const { loadConfigOrExit } = await import("../common/config.js");
  const { zcashWalletConfigSchema } = await import("../config/zcash-wallet.js");
  const { RpcZcashWalletBackend } = await import("./backend.js");
  const { FileAddressRegistry } = await import("./registry.js");
  const c = loadConfigOrExit("zcash-wallet", zcashWalletConfigSchema);
  const app = buildZcashWalletServer({
    token: c.ZCASH_WALLET_TOKEN,
    network: c.ZCASH_NETWORK,
    registry: new FileAddressRegistry(c.ZCASH_WALLET_DATA_DIR),
    backend: RpcZcashWalletBackend.fromConfig(c),
    logger: true,
  });
  await app.listen({ host: "::", port: c.ZCASH_WALLET_PORT });
}
