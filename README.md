# EdgeCoder

AI coding platform built on local LLMs: your own machines first, and a mesh of approved hosts behind EdgeCoder's coordinators when you need more.

EdgeCoder is a coding assistant that runs models on your own machines with Ollama or llama.cpp, so local work never leaves them. When a task exceeds local capacity you can send it to the network: it goes through a coordinator (on the public network, EdgeCoder's seeds on Fly.io) to agents on approved hosts, who earn sats for running it. The coordinator sees network work in plaintext; see [Security](#security). Frontier models are used only with your own API key ([docs/frontier-keys.md](docs/frontier-keys.md)).

## Architecture

EdgeCoder is composed of five backend services, a desktop app, and an iOS app. Each service is independently deployable, or all can run in a single "all-in-one" process via `npm run dev`.

```
 User
  |
  v
Portal (4310)  <----->  Control Plane (4303)
  |                           |
  v                           v
Coordinator (4301) <--> Coordinator peers (mesh)
  |           \
  v            v
Workers     Inference (4302)
```

- **Portal** -- user-facing web app with passkey/SSO auth, chat, code reviews, wallet, and coordinator operations dashboard.
- **Coordinator** -- task queue, swarm orchestration, P2P gossip mesh, BLE local mesh, agent lifecycle, economy APIs.
- **Inference Service** -- LLM-powered task decomposition and escalation. Breaks large prompts into subtasks.
- **Control Plane** -- admin API for agent management, rollouts, network mode, cSat balances, and economy operations.
- **Worker Runner** -- swarm agent that registers with a coordinator, pulls subtasks, executes code in a sandbox, and returns results.
- **Desktop App** -- Tauri + Svelte desktop client (`desktop/`): Chat and Code views, bits, models and the agent.
- **iOS App** -- native SwiftUI client (`ios/`): chat, Code from your phone, bits, machines and the cSats wallet.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for a detailed walkthrough of data flows, mesh networking, and the cSat economy.

## Production URLs

| Service | URL |
|---------|-----|
| Portal | `https://edgecoder.io` (web app at `/portal`) |
| Hosted API | `https://edgecoder.io/v1` (OpenAI- and Anthropic-compatible, `eck_` API keys; see [docs/API.md](docs/API.md)) |
| Coordinators | `https://coordinator.edgecoder.io` (US, Fly app `edgecoder-seed`) and `https://coordinator-eu.edgecoder.io` (EU, Fly app `edgecoder-seed-eu`); mesh-auth required. The control plane runs inside these all-in-one seeds. |
| Docs | `https://docs.edgecoder.io` (GitHub Pages) |

## The cSat economy

Compute is priced in **cSats**: 1 cSat = 1 sat. Model calls are priced per token by model size,
with a power floor per compute class so a machine's owner never runs at a loss, converted at a
live BTC price. Code jobs and reservations are priced per second by compute class. Agents earn
what requesters pay, minus the network fee. The maths is in
[docs/economy-math.md](docs/economy-math.md), the canonical, current model.

Hosts earn sats: on every compute payment the host gets 95 % and EdgeCoder keeps 5 % as the
network fee (`NETWORK_FEE_BPS`, default 500). Buying cSats is free. Earned sats are paid out over
Lightning (on request or automatically to a Lightning address); on-chain funding and batched
on-chain payouts are behind `ONCHAIN_ENABLED`. Value sits with the coordinator between a purchase
and a payout (custodial).

New here? [docs/getting-started.md](docs/getting-started.md) takes you from zero to taking part:
your machines, models, funds and tools (the same steps as the Getting started guide in the app
and at `/portal/welcome`).

To use compute from the desktop app or point Claude Code, Cursor and other tools at it, see
[docs/using-compute.md](docs/using-compute.md). AI agents can sign up and use compute through the
MCP server ([docs/mcp.md](docs/mcp.md), [packages/mcp-server](packages/mcp-server/README.md)).

## Hosting by request

Anyone signed in can run their own work on their own machines for free. Running other people's
work, and earning for it, needs an approved host (`HOST_APPROVAL_REQUIRED`, on by default,
`src/portal/host-requests.ts`): apply at `/host` on the portal, and a system admin approves the
request in Settings > Admin > Host requests. Until then a coordinator gives your agents only your
own work.

## Quick Start

### Prerequisites

- **Node.js 22+** and npm
- **Ollama** (optional; auto-installed when `OLLAMA_AUTO_INSTALL=true`)
- **Docker** (optional; required for Docker sandbox mode)

### Install and Run

```bash
npm install
npm run dev
```

This boots coordinator (`:4301`), inference (`:4302`), control plane (`:4303`), and an embedded worker in a single process.

If the default ports are in use, run on alternate ports:

```bash
npm run dev:alt
```

### Run Services Individually

```bash
npm run dev:inference     # :4302
npm run dev:coordinator   # :4301
npm run dev:control       # :4303
npm run dev:portal        # :4310
npm run dev:ide           # :4304
npm run dev:worker        # standalone worker
```

Start workers with explicit identity:

```bash
AGENT_ID=node-1 AGENT_OS=macos AGENT_REGISTRATION_TOKEN=<token> npm run dev:worker
AGENT_ID=iphone-1 AGENT_REGISTRATION_TOKEN=<token> npm run dev:worker:ios
```

### Local Endpoints

| Service | URL |
|---------|-----|
| Coordinator | `http://localhost:4301` |
| Inference | `http://localhost:4302` |
| Control Plane | `http://localhost:4303` |
| IDE Provider | `http://localhost:4304` (bearer token: `~/.edgecoder/ide-token`) |
| Portal | `http://localhost:4310` |
| Docs (VitePress) | `http://localhost:5173` (`npm run docs:dev`) |

### Using EdgeCoder from Cursor, Zed and other IDEs

The IDE provider server needs a bearer token on every route except `/health`.

- In Cursor, Zed, Continue, JetBrains and other OpenAI-compatible clients, set the base URL to `http://127.0.0.1:4304/v1`.
- Paste the contents of `~/.edgecoder/ide-token` into the **API key** field. The server creates this file on first start; if `IDE_PROVIDER_TOKEN` is set, use that value instead.
- Any other API key gets 401.

See [IDE Integration](site-docs/guide/ide-integration.md).

### Full Local Stack with Docker

```bash
docker compose up --build   # starts postgres, seed-node, ide-provider
docker compose down         # tear down
```

### Configuration

Key environment variables (see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for the full reference):

| Variable | Default | Description |
|----------|---------|-------------|
| `COORDINATOR_PORT` | `4301` | Coordinator listen port |
| `INFERENCE_PORT` | `4302` | Inference service listen port |
| `CONTROL_PLANE_PORT` | `4303` | Control plane listen port |
| `MESH_AUTH_TOKEN` | | Shared secret for coordinator mesh authentication |
| `LOCAL_MODEL_PROVIDER` | `edgecoder-local` | Model backend (`edgecoder-local` or `ollama-local`) |
| `OLLAMA_MODEL` | `qwen3.5:9b` | Ollama model name |
| `OLLAMA_AUTO_INSTALL` | `false` | Auto-install Ollama if missing |
| `AGENT_ID` | `worker-1` | Unique agent identifier |
| `AGENT_MODE` | `swarm-only` | Agent mode (`swarm-only` or `ide-enabled`) |
| `AGENT_OS` | auto-detected | Operating system (`macos`, `linux`, `windows`, `ios`) |
| `SANDBOX_MODE` | `docker` | Sandbox mode (`docker`, `none`, `vm`). Anything else is treated as `none` (node registers but pulls no swarm tasks). |
| `DATABASE_URL` | | PostgreSQL connection string |
| `BITCOIN_NETWORK` | `testnet` | Bitcoin network (`bitcoin`, `testnet`, `signet`, `regtest`) |

## Components

### Portal (port 4310)

User-facing web application serving the signup/login flow, chat interface, code reviews, wallet management, and coordinator operations dashboard.

**Key features:**
- Email/password signup with email verification
- SSO via Google, Microsoft (work, school and personal accounts) and GitHub (OAuth 2.0)
- Welcome cSats once a new account's email is proven (`WELCOME_GRANT_CSATS`, off unless set)
- Passkey (WebAuthn) enrollment and login
- Chat interface that submits tasks to the coordinator, with a Chat / Code switch in the sidebar
- Code page (`/portal/code`): drive coding sessions on computers running the desktop app (Code from your phone)
- Bits page: desktop and cloud bits, with where each reply ran
- Code review queue with approve/reject decisions
- Human escalation handling for tasks that exceed swarm capacity
- Node enrollment and token issuance
- cSat wallet with BTC/Lightning purchase intents
- User-selectable themes (Midnight, Emerald, Light Pro)
- Coordinator operations dashboard (node approval, model rollouts, diagnostics)
- Account and network summary API for the iOS app (`/ios/dashboard`: account, job counts and network, no earnings); the iPhone hosts only while charging: network jobs and Bluetooth requests from nearby machines

### Coordinator (port 4301)

Central task queue and swarm orchestrator. Manages agent registration, task submission, decomposition via the inference service, subtask assignment, result collection, and cSat accounting.

**Key features:**
- Agent registration with portal-based node approval
- Task submission, decomposition, and subtask pull/result cycle
- P2P gossip mesh with WebSocket and HTTP transports
- Peer exchange, capability announcement, and peer scoring
- BLE mesh for local device-to-device task routing
- Agent-mesh direct work offers for lightweight peer collaboration
- cSat economy: per-token and per-second pricing, payment intents, Lightning settlement
- Issuance system: daily token pool, load-curve allocation, quorum voting
- Treasury policy management; Bitcoin OP_RETURN anchoring (implemented, off in production, planned for mainnet)
- Tamper-evident ordering chain (hash-chain ledger)
- Blacklist propagation and security audit log
- Power policy enforcement (iOS battery, desktop thermal)
- Robot queue for long-running automation tasks

### Inference Service (port 4302)

Handles LLM-powered task decomposition and escalation. When a coordinator receives a task, it calls the inference service to break it into subtasks. When a worker fails, the escalation endpoint generates improved code using a larger model context.

**Endpoints:**
- `POST /decompose` -- break a prompt into subtasks
- `POST /escalate` -- reflect on failed code and produce improved output
- `GET /health` -- health check
- `GET /metrics` -- request counters and latency

### Control Plane (port 4303)

Admin API and dashboard for operators. Provides agent management, network mode control, rollout orchestration, cSat account management, and economy APIs.

**Key features:**
- Agent catalog with mode, model, and approval management
- Canary/percentage/full rollout orchestration with promote/rollback
- cSat accounts, faucet, and balance queries
- Economy APIs: pricing, issuance, wallets, payment intents, treasury
- Network summary (capacity, jobs, pricing)
- Coordinator discovery and mesh peer listing
- Security blacklist management
- Admin auth via `ADMIN_API_TOKEN` and IP allowlist

### Worker Runner

Swarm agent process that registers with a coordinator, enters a poll loop, pulls subtasks, executes code in a sandbox, and posts results.

**Key features:**
- Coordinator discovery with failover and cache
- Concurrent task execution (configurable via `MAX_CONCURRENT_TASKS`)
- Sandbox enforcement: Docker (required for swarm compute) or none (node registers but pulls no swarm tasks)
- Offline resilience with exponential backoff and reconnect probes
- BLE mesh participation for local peer discovery
- Agent-mesh HTTP server for direct peer-to-peer work
- Power-aware scheduling (battery, thermal, AC power detection)
- Model swap via Ollama integration
- Request signing (Ed25519) and task envelope encryption (X25519 + AES-256-GCM) between the coordinator and this agent

### Desktop App

Tauri + Svelte desktop client in `desktop/`, with its own UI (not the portal's). Chat and Code views
(switch at the top of the sidebar), permission modes up to Full access, helper agents, your own
frontier key, bits, model management, and the agent that connects this computer to the network.
See [IDE integration](site-docs/guide/ide-integration.md).

### iOS App

Native SwiftUI client in `ios/`: chat, Code mode (drives a coding session on one of your computers),
bits, your machines, the cSats balance, and the network map. See [iOS app](site-docs/guide/ios-app.md).

## Deployment

### Fly.io

Fly.io configurations in `deploy/fly/`:

| Config | App | Description |
|--------|-----|-------------|
| `fly.seed-node.toml` | `edgecoder-seed` | US all-in-one node (coordinator + inference + control-plane) |
| `fly.seed-eu.toml` | `edgecoder-seed-eu` | EU all-in-one node |
| `fly.portal.toml` | `edgecoder-portal` | Centralized portal (web UI, auth, wallet) |
| `fly.anchor-proxy.toml` | `edgecoder-anchor-proxy` | Bitcoin OP_RETURN broadcast proxy. **Not deployed**; anchoring is off in production. |

Each seed runs `node dist/cli/edgecoder.js all-in-one` (coordinator, inference and control plane in one process); the portal runs `node dist/cli/edgecoder.js portal`. `edgecoder-seed` (`ord`) is coordinator-only (`SKIP_OLLAMA`); `edgecoder-seed-eu` (`cdg`) also runs Ollama.

Other Fly apps: `edgecoder-pg` (Postgres, postgres-flex 18.1, one node), the Lightning nodes `edgecoder-lnd-test` (regtest), `edgecoder-lnd-signet` and `edgecoder-lnd` (mainnet, not live) from `deploy/lnd-*/`, and `edgecoder-agents` (test agents), `edgecoder-loadgen` and `edgecoder-probe`.

EdgeCoder operates the portal, both coordinators, the database and the Lightning nodes, so the public network depends on EdgeCoder-run services today. Agents run on hosts' own machines, and anyone can run their own coordinator.

Deploy with:

```bash
fly deploy -c deploy/fly/fly.seed-node.toml   # US seed node
fly deploy -c deploy/fly/fly.portal.toml       # portal
```

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for detailed Fly.io, Docker, systemd, and self-hosted instructions.

### Self-Hosted (Linux)

```bash
sudo bash deploy/linux/bootstrap-host.sh <agent|coordinator|seed> <repo_url> [branch] [install_dir]
```

This installs Node.js, clones the repo, builds, and installs a systemd service. Edit `/etc/edgecoder/<role>.env` and restart the service.

### Installers

- **macOS:** `npm run build:macos-installer` -- produces `build/EdgeCoder-<version>-macos-installer.pkg`
- **Linux:** `npm run build:linux-deb` -- produces a `.deb` package
- **Windows:** `npm run build:windows-msi` -- produces a `.msi` installer (requires WiX Toolset)

## Security

- **Passkey authentication** (WebAuthn) with challenge TTL and replay protection
- **OAuth 2.0 SSO** via Google, Microsoft and GitHub, with `state` bound to the browser by a signed `__Host-` cookie (PKCE is tracked in #137)
- **Mesh authentication** via shared `MESH_AUTH_TOKEN` on all coordinator routes
- **Request signing** (Ed25519) on agent-to-coordinator communication with nonce and timestamp validation
- **Task envelope encryption** (X25519 ECDH + AES-256-GCM), on by default, between the coordinator and the agent that runs a subtask. Not end to end: the coordinator decrypts and sees the task and stores queue payloads in Postgres, and iOS agents don't use it yet ([details](site-docs/security/trust-and-security.md#envelope-encryption))
- **Sandbox enforcement** -- Docker isolation (default and required for swarm workers); remote tasks are never executed on the host
- **Blacklist propagation** with evidence hashing, reporter signature verification, and gossip broadcast
- **Tamper-evident audit ledger** (hash-chain), checked by `/ledger/verify`. Bitcoin OP_RETURN anchoring is implemented but off in production (planned for mainnet)
- **Rate limiting** per agent with configurable window
- **Admin access control** via API tokens and IP allowlists
- **Portal node approval** -- agents must be enrolled and approved before participating; running other people's work also needs an approved host ([Hosting by request](#hosting-by-request))
- **IDE mode** requires a locally running authenticated agent (no direct public model access)

## Testing

```bash
npm test            # run all tests (vitest)
npm run test:watch  # watch mode
npm run build       # type-check and compile (tsc)
```

Other useful scripts:

- `npm run bootstrap:coordinator` -- DB/schema and readiness bootstrap
- `npm run verify:blacklist-audit` -- verify the tamper-evident blacklist chain
- `npm run docs:dev` / `docs:build` / `docs:preview` -- the VitePress docs site (`site-docs`, `:5173`)

## Developer Guide

This section was merged in from the old `README.dev.md` (#21). See [CONTRIBUTING.md](CONTRIBUTING.md) for how to send changes.

### Useful checks

- `GET /status` on the coordinator (requires `x-mesh-token`); `GET /health/runtime` is public but answers only `{ "ok": true }` unless the caller is loopback, a peer (`x-mesh-token`) or the portal
- `GET /health` on inference; `POST /decompose` requires `x-inference-token` when `INFERENCE_AUTH_TOKEN` is set
- `GET /models` on the IDE provider
- `GET /network/summary` and `GET /network/coordinators` (public discovery feed) on the control plane
- `GET /portal/coordinator-ops` in the portal (authenticated coordinator-owner operations page)

### Portal routes

- `GET /portal` -- portal frontend
- `POST /auth/signup`, `POST /auth/login`, `POST /auth/logout`
- `GET /auth/oauth/:provider/start` for `google`, `microsoft`, `github`
- `GET /auth/verify-email` (confirmation page) + `POST /auth/verify-email` (needs the account's session or password), `POST /auth/resend-verification`
- `POST /auth/passkey/register/options` + `/verify`, `POST /auth/passkey/login/options` + `/verify`
- `POST /nodes/enroll`, `GET /dashboard/summary`, `POST /me/theme`
- `GET /ios/dashboard`; `GET`/`PUT /wallet/payout-destination`

The full list is in [API endpoints](site-docs/reference/api-endpoints-detailed.md).

### Coordinator exposure model

- Coordinator APIs are mesh-internal and require `x-mesh-token`; the public internet can't call them without mesh auth.
- Inference routes can be token-gated with `INFERENCE_AUTH_TOKEN` (the coordinator forwards `x-inference-token`), and coordinator-to-inference requests can be signature-gated with timestamp and nonce replay protection.
- The Ollama daemon listens on `127.0.0.1:11434` inside the coordinator runtime and isn't a public API.
- IDE integrations go through the local agent runtime, not directly to coordinator model endpoints.
- The control plane's legacy `/ui*` routes are retired; use the portal's coordinator operations pages.

### Coordinator discovery and failover

- Agents resolve coordinators in this order: discovery registry, then local cache, then bootstrap URL.
- Coordinators find mesh peers in this order: discovery registry, then local cache, then `COORDINATOR_BOOTSTRAP_URLS`.
- Keep DNS or static config only for bootstrap and control-plane endpoints; don't ship hard-coded coordinator IPs.

### Configuration

The full reference is [Environment variables](site-docs/reference/environment-variables.md). Self-hosters should also read [Self-hosting](site-docs/operations/self-hosting.md). In production the portal refuses to start when a required secret or https URL is missing; #127 (#15) extends startup validation to every service.

### Native iOS app

```bash
xcodebuild -project "ios/EdgeCoderIOS/EdgeCoderIOS.xcodeproj" \
  -scheme "EdgeCoderIOS" \
  -sdk iphonesimulator \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' \
  build
```

### Design principles

- Keep the split between the interactive agent path and the worker path.
- Keep the coordinator and inference services separate.
- Keep security and audit behavior explicit and testable.
- Update docs when adding endpoints, env vars or startup scripts.

## Repository Structure

```
src/
  agent/          - interactive and worker agent loops
  apps/ide/       - IDE provider endpoint (OpenAI-compatible)
  audit/          - ledger verifier, security event log, pruning
  bluetooth/      - Swift BLE proxy
  bootstrap/      - coordinator bootstrap and audit verification
  cli/            - `edgecoder` dispatcher (agent, coordinator, all-in-one, portal, code, ...)
  common/         - shared types, logger, platform detection, legal notices
  config/         - per-role config schemas
  control-plane/  - admin APIs, rollouts, dashboard
  credits/        - credit engine, pricing, store, BLE offline transactions
  db/             - PostgreSQL and SQLite stores
  discovery/      - coordinator discovery (registry, DNS, Nostr)
  economy/        - rate oracle, order book, job pricing, issuance, Lightning, payouts, on-chain, launch gate
  escalation/     - escalation resolver, human escalation store
  executor/       - safe code execution (sandbox, Docker, AST validation)
  handshake/      - cloud review handshake protocol
  inference/      - decomposition and escalation service
  inference-api/  - hosted /v1 API, auto-routing, frontier keys
  install/        - `edgecoder-install` (hardware detection, services, Ollama pins)
  ledger/         - hash-chain ordering, verification, quorum
  mesh/           - peer registration, gossip, model transfer
  mesh/ble/       - Bluetooth Low Energy transport and routing
  model/          - Ollama installer, model router, prompts, swap
  portal/         - user-facing auth, chat, reviews, wallet, host requests
  receipts/       - signed work receipts and epochs
  security/       - blacklist, envelope encryption, request signing, rate limiting
  swarm/          - coordinator, queue, worker runner, hardware verification, power policy
  terminal/       - `edgecoder code` terminal agent
  trust/          - identity challenges, pinned keys, response signing
deploy/
  docker/         - agent and server images
  fly/            - Fly.io configs (seeds, portal, anchor proxy)
  gpu-agent/      - GPU host runbook and images
  infra/          - infrastructure host compose (bitcoind, LND, electrs, Postgres)
  linux/          - Linux host bootstrap script
  lnd-test/ lnd-signet/ lnd-mainnet/ - Lightning nodes on Fly.io
  install.sh install.ps1 - one-line agent installers
scripts/          - installers (macos, linux, windows), release, Fly bootstrap, e2e, loadgen
packages/         - MCP server and design tokens
extensions/vscode/ - VS Code extension
desktop/          - Tauri + Svelte desktop app
ios/              - native Swift iOS app
docs/             - operational docs
site-docs/        - VitePress documentation site
tests/            - test suites
```

## Docs

- **Using compute (connections, Auto, reservations, bits):** [docs/using-compute.md](docs/using-compute.md)
- **API reference:** [docs/API.md](docs/API.md)
- **Economy maths:** [docs/economy-math.md](docs/economy-math.md)
- **Installing agents:** [docs/install.md](docs/install.md)
- **Terminal (`edgecoder code`):** [docs/terminal.md](docs/terminal.md)
- **Bring your own frontier key:** [docs/frontier-keys.md](docs/frontier-keys.md)
- **Security research tier:** [docs/security-research-tier.md](docs/security-research-tier.md)
- **Going to mainnet:** [docs/going-to-mainnet.md](docs/going-to-mainnet.md)
- **Legal documents** (Terms of Service, Privacy Policy, Acceptable Use Policy, Host Agreement): [docs/legal/](docs/legal/)
- **MCP server for AI agents:** [docs/mcp.md](docs/mcp.md) · [packages/mcp-server](packages/mcp-server/README.md)
- **Packages:** [docs/packages.md](docs/packages.md)
- **Architecture:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- **Deployment:** [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- **Contributing:** [CONTRIBUTING.md](CONTRIBUTING.md) · **Security:** [SECURITY.md](SECURITY.md) · **Code of conduct:** [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **Public mesh operations:** [docs/public-mesh-operations.md](docs/public-mesh-operations.md)
- **Agent install runbook:** [docs/agent-and-coordinator-install.md](docs/agent-and-coordinator-install.md)
- **macOS deployment:** [docs/macos-installer.md](docs/macos-installer.md)
- **Fly.io bootstrap:** [docs/flyio-bootstrap.md](docs/flyio-bootstrap.md)
- **iOS release guide:** [docs/ios-app-store-release.md](docs/ios-app-store-release.md)
- **VitePress docs site:** `npm run docs:dev` (serves at `http://localhost:5173`)

## License

Business Source License 1.1 ([LICENSE](LICENSE)), SPDX `BUSL-1.1`, for everything in this repository: the services, the desktop app, the iOS app, the VS Code extension and the packages under `packages/`. You may copy, modify and run it, except to offer a competing hosted service. On 2030-02-25 each version converts to Apache-2.0. The decision is recorded in [docs/adrs/0003-license-busl-1.1.md](docs/adrs/0003-license-busl-1.1.md).
