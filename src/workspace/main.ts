// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * Entry points of the cloud workspace image (deploy/docker/Dockerfile.workspace):
 *
 *   node dist/workspace/main.js proxy      the egress proxy (as the `egress` user)
 *   node dist/workspace/main.js executor   the tool executor (as root; the shell runs as `ws`)
 *
 * docker/workspace/entrypoint.sh starts both after nftables is in place. Settings come from the
 * machine's environment, which the portal sets when it creates the machine.
 */

import { createEgressProxy, allowedHosts } from "./egress-proxy.js";
import { createExecutor } from "./executor.js";
import { bubblewrapShell } from "./shell.js";

const env = process.env;
const mode = process.argv[2];
const on = (v: string | undefined) => /^(on|true|1|yes)$/i.test(String(v ?? "").trim());
const proxyPort = Number(env.WORKSPACE_EGRESS_PROXY_PORT) || 3128;

if (mode === "proxy") {
  const server = createEgressProxy({ allowed: allowedHosts({ packages: on(env.WORKSPACE_EGRESS_PACKAGES) }) });
  server.listen(proxyPort, "127.0.0.1");
} else if (mode === "executor") {
  const uid = Number(env.WORKSPACE_SHELL_UID);
  const gid = Number(env.WORKSPACE_SHELL_GID);
  const owner = Number.isInteger(uid) && uid > 0 && Number.isInteger(gid) && gid > 0 ? { uid, gid } : undefined;
  const root = env.WORKSPACE_ROOT || "/workspace/repo";
  const proxy = `http://127.0.0.1:${proxyPort}`;
  const server = createExecutor({
    root,
    tokenSha256: String(env.WORKSPACE_TOKEN_SHA256 ?? "").toLowerCase(),
    workspaceId: env.WORKSPACE_ID,
    git: { proxy },
    owner,
    // Phase 2b: the sandboxed shell, when the portal made the machine with it (WORKSPACE_SHELL=on).
    shell: owner && on(env.WORKSPACE_SHELL) ? bubblewrapShell({ root, owner, proxy, packages: on(env.WORKSPACE_EGRESS_PACKAGES) }) : null,
  });
  server.listen(Number(env.WORKSPACE_PORT) || 8080, "0.0.0.0");
} else {
  console.error("usage: main.js proxy|executor");
  process.exit(2);
}
