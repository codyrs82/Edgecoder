// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

import "./security/pq-tls-init.js"; // hybrid post-quantum TLS before any connection (docs/security/post-quantum.md)
import { inferenceService } from "./inference/service.js";
import { coordinatorServer, initCoordinator, installCoordinatorShutdown, startCoordinatorAlerting, startCoordinatorAdminListener } from "./swarm/coordinator.js";
import { controlPlaneServer } from "./control-plane/server.js";
import { startAdminListener } from "./swarm/coordinator/admin-listener.js";
import { fork } from "node:child_process";
import { SELF_AGENT_SECRET } from "./swarm/self-agent-secret.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { hostname } from "node:os";
import { LISTEN_HOST } from "./common/env-guard.js";
import { createLogger, setProcessName } from "./common/logger.js";
import { loadConfigOrExit } from "./common/config.js";
import { allInOneConfigSchema } from "./config/all-in-one.js";

const logger = createLogger("unified-agent");
setProcessName("unified-agent");

// #15: the three services above validated their own configuration when they were imported.
const C = loadConfigOrExit("all-in-one", allInOneConfigSchema);

const INFERENCE_PORT = C.INFERENCE_PORT || 4302;
const COORDINATOR_PORT = C.COORDINATOR_PORT || 4301;
const CONTROL_PLANE_PORT = C.CONTROL_PLANE_PORT || 4303;
const LOCAL_FORWARD_PORT = C.LOCAL_FORWARD_PORT || 4305;
// The worker joins the network coordinator once the desktop app has enrolled this machine.
const NETWORK_COORDINATOR_URL = C.AGENT_NETWORK_COORDINATOR_URL ?? "";

function isEaddrInUse(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === "object" && err !== null && "code" in err && (err as NodeJS.ErrnoException).code === "EADDRINUSE";
}

function helpForPorts(): string {
  return `One of the EdgeCoder ports is already in use (inference: ${INFERENCE_PORT}, coordinator: ${COORDINATOR_PORT}, control-plane: ${CONTROL_PLANE_PORT}).\nStop other EdgeCoder processes (e.g. another "npm run dev" or separate dev:inference/coordinator/control) or free the port:\n  lsof -i :${INFERENCE_PORT} -i :${COORDINATOR_PORT} -i :${CONTROL_PLANE_PORT}\n  kill <pid>`;
}

/**
 * Provider for the embedded worker when LOCAL_MODEL_PROVIDER is unset: Ollama if it answers on
 * this machine, else the edgecoder-local stub (which only echoes the task, so a stub worker
 * cannot do real swarm work). Decided once at boot.
 */
let workerModelProvider: string | undefined = C.LOCAL_MODEL_PROVIDER;
async function detectWorkerModelProvider(): Promise<void> {
  if (workerModelProvider) return;
  const host = C.OLLAMA_HOST.replace(/\/$/, "");
  try {
    const res = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(3000) });
    workerModelProvider = res.ok ? "ollama-local" : "edgecoder-local";
  } catch {
    workerModelProvider = "edgecoder-local";
  }
  if (workerModelProvider === "edgecoder-local") {
    logger.warn({ host }, "Ollama not reachable; the worker uses the edgecoder-local stub and cannot do real swarm work");
  }
}

function startWorkerProcess(): void {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = dirname(__filename);
  const workerScript = join(__dirname, "swarm", "worker-runner.js");

  const agentId = C.AGENT_ID || `node-${hostname().slice(0, 8)}`;
  // The desktop app sets AGENT_NETWORK_COORDINATOR_URL once the signed-in user has enrolled this
  // machine, so the worker contributes to the network; otherwise it stays on the local coordinator.
  const coordinatorUrl = NETWORK_COORDINATOR_URL || `http://127.0.0.1:${COORDINATOR_PORT}`;

  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    AGENT_ID: agentId,
    COORDINATOR_URL: coordinatorUrl,
    AGENT_MODE: C.AGENT_MODE,
    AGENT_OS: C.AGENT_OS,
    LOCAL_MODEL_PROVIDER: workerModelProvider ?? "edgecoder-local",
    // A networked worker relays the IDE's swarm work (signed, billed to this machine's owner).
    ...(NETWORK_COORDINATOR_URL ? { LOCAL_FORWARD_PORT: String(LOCAL_FORWARD_PORT) } : {}),
    // On this process's own coordinator the worker proves it is the embedded one (self-agent-secret.ts).
    ...(NETWORK_COORDINATOR_URL ? {} : { EDGECODER_SELF_AGENT_SECRET: SELF_AGENT_SECRET }),
  };

  // Forward optional env vars if set
  for (const key of [
    "OLLAMA_MODEL", "OLLAMA_HOST", "OLLAMA_AUTO_INSTALL",
    "AGENT_REGISTRATION_TOKEN", "MESH_AUTH_TOKEN",
    "MAX_CONCURRENT_TASKS", "AGENT_CLIENT_TYPE", "AGENT_DEVICE_ID",
    "CONTROL_PLANE_URL", "COORDINATOR_DISCOVERY_URL"
  ]) {
    if (process.env[key]) env[key] = process.env[key]!;
  }

  const child = fork(workerScript, [], {
    env,
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });

  child.on("exit", (code) => {
    logger.warn({ code }, "worker process exited, restarting in 5s");
    setTimeout(startWorkerProcess, 5000);
  });

  child.unref();
  logger.info({ pid: child.pid, agent: agentId, coordinator: coordinatorUrl }, "worker started");
}

/** The IDE provider (:4304, OpenAI-compatible) the app's IDE and local coding agents talk to. */
function startIdeProvider(): void {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    // Swarm work goes through this machine's own agent rather than to a coordinator directly.
    ...(NETWORK_COORDINATOR_URL ? { SWARM_VIA_LOCAL_AGENT_URL: `http://127.0.0.1:${LOCAL_FORWARD_PORT}` } : {}),
  };
  const child = fork(join(__dirname, "apps", "ide", "provider-server.js"), [], {
    env,
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  child.on("exit", (code) => {
    logger.warn({ code }, "IDE provider exited, restarting in 5s");
    setTimeout(startIdeProvider, 5000);
  });
  child.unref();
  logger.info({ pid: child.pid }, "IDE provider started");
}

async function boot(): Promise<void> {
  try {
    await Promise.all([
      inferenceService.listen({ port: INFERENCE_PORT, host: LISTEN_HOST }),
      coordinatorServer.listen({ port: COORDINATOR_PORT, host: LISTEN_HOST }),
      controlPlaneServer.listen({ port: CONTROL_PLANE_PORT, host: LISTEN_HOST })
    ]);
  } catch (err) {
    if (isEaddrInUse(err)) {
      console.error(helpForPorts());
      process.exit(1);
    }
    throw err;
  }

  logger.info({ coordinator: COORDINATOR_PORT, inference: INFERENCE_PORT, controlPlane: CONTROL_PLANE_PORT }, "services listening");
  // SIGTERM / SIGINT drain the coordinator (running work finishes, agents are told to reconnect), then exit.
  installCoordinatorShutdown();
  // Internal-only operator listener when ADMIN_LISTEN_PORT is set (src/swarm/coordinator/admin-listener.ts).
  await startCoordinatorAdminListener();
  // The same for the control plane (CONTROL_PLANE_ADMIN_LISTEN_PORT): the portal's admin calls reach it over 6PN.
  await startAdminListener(controlPlaneServer, C.CONTROL_PLANE_ADMIN_LISTEN_PORT, C.CONTROL_PLANE_ADMIN_LISTEN_HOST, "control plane");

  // Initialize coordinator background tasks (intervals, peer mesh bootstrap, etc.)
  await initCoordinator();
  startCoordinatorAlerting();

  // Start embedded worker — every node contributes compute to the mesh
  // Set DISABLE_SELF_AGENT=1 to run coordinator-only (e.g. when the self-agent
  // can't execute tasks because Docker/sandbox isn't available on this host).
  if (C.DISABLE_SELF_AGENT) {
    logger.info("self-agent disabled (DISABLE_SELF_AGENT=1)");
  } else {
    await detectWorkerModelProvider();
    startWorkerProcess();
  }
  if (!C.DISABLE_IDE_PROVIDER) startIdeProvider();
}

boot().catch((error) => {
  if (isEaddrInUse(error)) {
    console.error(helpForPorts());
  } else {
    logger.fatal({ err: error }, "unified agent failed to start");
  }
  process.exit(1);
});
