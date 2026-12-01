// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/** Cloud bots for the portal server (docs/cloud-bots.md): the API service and the runner, or nulls without a database. */

import { LocalSteps } from "./local-steps.js";
import type { Pool } from "pg";
import type { ChatCapacityDirectory } from "../chat-capacity.js";
import { CloudBotService } from "../routes/cloud-bots.js";
import { portalCloudInference, portalCloudWeb } from "./inference.js";
import { CloudBotRunner } from "./runner.js";
import { BotSecrets } from "./secrets.js";
import { PgCloudBotStore } from "./store.js";
import { CloudFailover, failoverConfigFromEnv, type KeyedRows } from "../cloud-failover/service.js";

export function createCloudBots(deps: {
  pool: Pool | null;
  PORTAL_SERVICE_TOKEN: string;
  discoverCoordinatorUrlsForPortal: () => Promise<string[]>;
  capacity: ChatCapacityDirectory;
  ownMachineModels: (userId: string) => Promise<string[]>;
  log: { info: (o: object, msg: string) => void; warn: (o: object, msg: string) => void };
  env?: Record<string, string | undefined>;
  /** Keyed rows (PortalStore) for the failover leases, and the account's GitHub connection. */
  rows?: KeyedRows | null;
  githubToken?: (userId: string) => Promise<string | null>;
  /** Plans: the account's Bits limit by its plan (null: CLOUD_BOTS_MAX_PER_ACCOUNT). */
  bitsLimitFor?: (userId: string) => Promise<number | null>;
}): { service: CloudBotService | null; runner: CloudBotRunner | null; failover: CloudFailover | null; localSteps: LocalSteps | null } {
  if (!deps.pool) return { service: null, runner: null, failover: null, localSteps: null };
  const env = deps.env ?? process.env;
  const store = new PgCloudBotStore(deps.pool);
  // PORTAL_BOT_SECRETS_KEY seals their GitHub tokens; unset: GitHub is off for cloud bots.
  const secrets = BotSecrets.fromEnv(env);
  // Steps that need a computer go to a connected desktop over the code relay (routes/code.ts attaches it).
  const localSteps = new LocalSteps();
  const runner = new CloudBotRunner({
    store,
    local: localSteps,
    secrets,
    inference: portalCloudInference({ PORTAL_SERVICE_TOKEN: deps.PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal: deps.discoverCoordinatorUrlsForPortal, capacity: deps.capacity, ownMachineModels: deps.ownMachineModels }),
    web: portalCloudWeb({ PORTAL_SERVICE_TOKEN: deps.PORTAL_SERVICE_TOKEN, discoverCoordinatorUrlsForPortal: deps.discoverCoordinatorUrlsForPortal }),
    log: { info: (o, m) => deps.log.info(o, m), warn: (o, m) => deps.log.warn(o, m) },
    ...(deps.githubToken ? { accountGithubToken: deps.githubToken } : {}),
  });
  const max = Number(env.CLOUD_BOTS_MAX_PER_ACCOUNT);
  const service = new CloudBotService({ store, secrets, runner, maxBotsPerAccount: max > 0 ? max : 20, ...(deps.githubToken ? { accountGithub: async (userId: string) => !!(await deps.githubToken!(userId)) } : {}), ...(deps.bitsLimitFor ? { bitsLimitFor: deps.bitsLimitFor } : {}) });
  // Desktop bits continue here while their Mac is away (docs/cloud-workspaces.md; CLOUD_FAILOVER_ENABLED).
  const failover = deps.rows
    ? new CloudFailover({ config: failoverConfigFromEnv(env), rows: deps.rows, githubToken: deps.githubToken ?? (async () => null), cloudStore: store, secrets, runner, log: { info: (o, m) => deps.log.info(o, m), warn: (o, m) => deps.log.warn(o, m) } })
    : null;
  return { service, runner, failover, localSteps };
}
