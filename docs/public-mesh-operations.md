# Public Mesh Operations

This document explains public-node onboarding and enterprise overlay controls for EdgeCoder mesh deployments.

## Endpoints

Examples use placeholders. Replace them with your deployment's hosts:

- Portal: `https://<your-portal>/portal`
- Coordinator operations dashboard: `https://<your-portal>/portal/coordinator-ops` (system admins only)
- Coordinator API base: `https://<your-coordinator>` (mesh token required)

## First Coordinator Placement

- Coordinator operations home: `portal` at `GET /portal/coordinator-ops`
- First coordinator runtime: an all-in-one seed app on Fly.io (`<prefix>-seed`, see `scripts/fly-bootstrap-org.sh`)
- SQL backend for coordinator/control-plane state: Fly Postgres (postgres-flex 18.1, one node; see [DEPLOYMENT.md](DEPLOYMENT.md#database-current-state)) via `DATABASE_URL`
- Deployment defaults endpoint: `GET /deployment/plan`
- Fly bootstrap guide: `docs/flyio-bootstrap.md`

## Node Join (Public Mesh)

- Clone repo, run `npm install`.
- Start coordinator + inference + control-plane + portal services.
- Create user account in portal, verify email, then enroll node and capture `registrationToken`.
- Start worker process with unique `AGENT_ID`, `AGENT_OS=macos`, and `AGENT_REGISTRATION_TOKEN=<portal token>`.
- For iOS swarm workers, run `AGENT_ID=<iphone-id> AGENT_REGISTRATION_TOKEN=<portal token> npm run dev:worker:ios`. Coordinators give an iOS agent work only while its telemetry says it is on external power, so set `IOS_ON_EXTERNAL_POWER=true` to get jobs.
  - Optional iOS telemetry controls:
    - `IOS_ON_EXTERNAL_POWER=true|false`
    - `IOS_BATTERY_LEVEL_PCT=0..100`
    - `IOS_LOW_POWER_MODE=true|false`
- Node remains dormant until coordinator admin explicitly approves node in control-plane UI/API.
- External runtimes (OpenClaw / local Claude-style agents) can join by calling coordinator APIs directly and setting:
  - `clientType` on `/register` (for example `openclaw`, `claude-local`, `edgecoder-native`)
  - `os` as any descriptive string (for example `macos`, `linux-arm64`, `windows`)
- Register peer identities between coordinators with `POST /mesh/register-peer`.
- Agents run a small mesh server of their own (`src/mesh/mesh-http-server.ts`). A `POST /mesh/register-peer`
  to an agent cannot replace an existing entry (the coordinator's included), is recorded as role
  `agent`, is capped at 256 entries, and never becomes a gossip target. An agent gossips, and sends the
  mesh token, only to its coordinator and the peers that coordinator listed. It queues a `task_offer`
  only when the message is signed with the key its coordinator proved at verification, and the queue
  is bounded (32 offers).
- Monitor peer reputation with `GET /mesh/reputation`.
- For installer/runtime bootstrap, fetch coordinator candidates from `GET /network/coordinators` on control plane.
- Full install runbook (self-hosted agents + extra coordinators): `docs/agent-and-coordinator-install.md`.
- Linux managed service templates: `scripts/linux/systemd/`.

## Coordinator Mesh APIs

All coordinator APIs are mesh-internal and require `x-mesh-token`.
Public unauthenticated requests are rejected with `401 mesh_unauthorized`.

Control-plane discovery API:

- `GET /network/coordinators` (public) returns coordinator URLs collected from bootstrap + live mesh peers.

- `GET /identity` - local coordinator mesh identity.
- `GET /mesh/peers` - known coordinator peers.
- `POST /mesh/register-peer` - bootstrap peer discovery.
- `POST /mesh/ingest` - signed gossip ingress.
- `GET /features` - mode flags (`public_mesh`, `enterprise_overlay`).
- `GET /capacity` - total capacity, connected agents, mode counts, and tunnel count (includes per-agent `powerPolicy` decision; owner email and network location are not included).
- `GET /agent-mesh/peers/:agentId` - peer candidates for reverse-tunnel links.
- `POST /agent-mesh/connect` - create secure reverse-tunnel token.
- `POST /agent-mesh/accept` - accept reverse-tunnel invite.
- `POST /agent-mesh/relay` - relay encrypted payloads through coordinator over TLS.
- `POST /agent-mesh/close` - explicitly close a tunnel and notify peer.
- `POST /agent-mesh/close-ack` - peer acknowledges close notice removal.
- `POST /agent-mesh/direct-work/offer` - offer idle peer-direct work to another agent.
- `POST /agent-mesh/direct-work/accept` - receiving agent accepts peer direct work and notifies coordinator.
- `POST /agent-mesh/direct-work/result` - receiving agent posts completion result to coordinator.
- `GET /agent-mesh/direct-work/audit` - latest peer-direct offer/accept/result timeline.
- `GET /agent-mesh/models/available` - discover model-capable agents currently advertising local providers.
- `POST /agent-mesh/models/request` - route a model inference prompt to a target agent's local model.
- `GET /agent-mesh/models/request/:offerId` - poll model request status/result.
- `GET /orchestration/rollouts` - latest coordinator/agent model rollout audit records.

Peer-direct workflow:

- Agent A checks coordinator queue.
- If no coordinator task is assigned, Agent A offers low-cost direct work to Agent B.
- Agent B accepts offer and immediately notifies coordinator (`/agent-mesh/direct-work/accept`).
- Agent B runs the work and posts completion (`/agent-mesh/direct-work/result`).

## Ledger and Credit Integrity

- `GET /ledger/snapshot` - append-only queue event records.
- `GET /ledger/verify` - hash/signature verification status.
- `POST /credits/:accountId/faucet` - demo credit seeding.
- `GET /credits/:accountId/balance` - current credits.
- `GET /credits/:accountId/history` - credit transaction history.
- `POST /credits/accounts` - create pooled credit account.
- `POST /credits/accounts/:accountId/members` - add owner/admin/member user to account.
- `POST /credits/accounts/:accountId/agents/link` - map an agent machine to pooled account.
- `GET /credits/accounts/:accountId/agents` - list pooled machines in account.
- `GET /credits/users/:userId/accounts` - list pools a user belongs to.
- `GET /agents/catalog` - agent catalog with ownership and reward account balances.

## Bitcoin + Credit Economy

EdgeCoder uses a two-layer economy:

- Settlement: Bitcoin/Lightning (sats).
- Runtime accounting: internal credits for task submission/consumption.

Core APIs:

- `GET /economy/price/current` - current signed price epochs (CPU/GPU sats per compute unit).
- `POST /economy/price/propose` - approved coordinators propose demand/supply metrics to negotiate new epochs.
- `POST /economy/price/consensus` - computes the median price epoch over quotes signed by `MESH_PEER_ALLOWLIST` coordinators (one vote each). Needs a quorum (majority of the allowlist plus self, `PRICE_CONSENSUS_QUORUM` can raise it); the result is clamped to `PRICE_EPOCH_{CPU,GPU}_{MIN,MAX}_SATS` and `PRICE_EPOCH_MAX_CHANGE_BPS` (default 2500 = 25% per epoch).
- `POST /economy/wallets/register` - attach a wallet identity to a credit account.
- `POST /economy/payments/intents` - create purchase intent and invoice reference.
- `POST /economy/payments/intents/:intentId/confirm` - settle intent and mint credits to the account.
- `GET /economy/payments/intents/:intentId` - inspect settlement state.
- `POST /economy/payments/reconcile` - anti-fraud/expiry sweep for stale invoices and late settlements.
- `POST /economy/payments/webhook` - provider callback ingestion for settlement.
- `GET /economy/credits/:accountId/quote` - estimate BTC sats value of earned credits using current CPU price epoch.
- `POST /economy/treasury/policies` / `GET /economy/treasury` - federated multisig custody policy and signed key events.
- `POST /economy/issuance/recalculate` - recompute rolling 24h issuance epoch immediately.
- `GET /economy/issuance/current` - current issuance epoch and per-account allocations.
- `GET /economy/issuance/history` - historical issuance epochs.
- `GET /economy/issuance/rolling/:accountId` - rolling 24h contribution share for an account.
- `GET /economy/issuance/quorum/:epochId` - quorum records for issuance proposal/vote/commit/checkpoint.
- `POST /economy/issuance/anchor` (admin token; spends sats) / `GET /economy/issuance/anchors` (mesh token) - Bitcoin anchor lifecycle for finalized checkpoints.
- `POST /economy/issuance/reconcile` - payout drift scan between settled intents and issuance payout records.
- `GET /network/summary` - control-plane aggregate of current capacity, jobs, and pricing.

Persisted tables:

- `wallet_accounts`
- `payment_intents`
- `price_epochs`
- `coordinator_fee_events`

Fee and governance env vars:

- `BITCOIN_NETWORK` (`bitcoin`, `testnet`, `signet`)
- `COORDINATOR_FEE_BPS` (coordinator operator fee in basis points)
- `COORDINATOR_FEE_ACCOUNT` (separate fee wallet account id)
- `APPROVED_COORDINATOR_IDS` (comma-separated peer ids allowed to propose price epochs)
- `LIGHTNING_PROVIDER` (`mock`, `lnd`, `cln`)
- `PAYMENT_INTENT_TTL_MS` (created intents auto-expire after this window)
- `PAYMENT_WEBHOOK_SECRET` (optional webhook shared secret)

## Enterprise Overlay

Set or update network mode:

- `NETWORK_MODE=enterprise_overlay npm run dev:coordinator`
- `POST /network/mode` payload:
  - `{"networkMode":"enterprise_overlay"}`

Overlay mode should be paired with stricter identity controls, private peering allowlists, and attestation requirements.

## Ollama Install Flow for Coordinator and Agents

When `LOCAL_MODEL_PROVIDER=ollama-local`:

- Coordinator process starts local `ollama serve` bound to `127.0.0.1:11434`.
- Worker startup runs `ollama pull $OLLAMA_MODEL` before polling tasks.
- Optional remote host support via `OLLAMA_HOST`.
- If `ollama` is not installed, startup exits with an explicit actionable error.
- Fly production recommendation: keep `OLLAMA_AUTO_INSTALL=false` and pre-pull models during maintenance windows.
- Central trigger in control-plane:
  - `POST /orchestration/install-model`
    - target `coordinator` or `agent` (with `agentId`).

### Does the agent download the model itself? Where from?

Yes. When `LOCAL_MODEL_PROVIDER=ollama-local` and `OLLAMA_AUTO_INSTALL=true`, each node (agent or coordinator) runs `ollama pull <model>` on its own machine via the Ollama CLI. The download source is the **public Ollama registry** (https://ollama.com/library, served by registry.ollama.ai). There is no custom model server in EdgeCoder; the agent uses the same `ollama pull` that any Ollama user runs. Orchestration from the portal or control-plane only triggers *which* model to pull and whether to enable auto-install; the actual download is performed locally by Ollama on that host.

### Model sizes by platform

| Platform | Default model (env) | Typical download size |
|----------|--------------------|------------------------|
| **iOS** | `qwen3.5:0.8b` (`IOS_OLLAMA_MODEL` / ios-agent) | ~1.0 GB (0.8B instruct) |
| **Workstations / laptops** (macOS, Linux, Windows) | `qwen3.5:9b` (`OLLAMA_MODEL`) | ~6.6 GB (9B variant) |
| **Coordinator server** | `qwen3.5:9b` | ~6.6 GB (9B variant) |

- iOS agents default to a small model (`qwen3.5:0.8b`) for on-device constraints; desktop and coordinator default to `qwen3.5:9b` (9B general-purpose model with 256K context). You can override with `OLLAMA_MODEL` (or `IOS_OLLAMA_MODEL` for iOS) and choose other tags (e.g. `qwen3.5:2b`, ~2.7 GB; `qwen3.5:27b`, ~17 GB). Exact sizes depend on the tag and quantization; see Ollama library pages for each model.

Model access boundary:

- Coordinator does not expose Ollama endpoints publicly.
- Model usage is mediated by authenticated agents and coordinator mesh APIs.
- IDE workflows require a local authenticated agent (IDE does not call coordinator model endpoints directly).

## Admin and Mesh Security

- UI access allowlist: `ALLOWED_UI_IPS`
- Control-plane legacy `/ui*` endpoints are retired and return redirect/410 responses.
- Coordinator model election and approval actions are exposed through authenticated portal coordinator operations pages.
- Admin API allowlist: `ALLOWED_ADMIN_IPS`
- Admin API token: `ADMIN_API_TOKEN` (header: `Authorization: Bearer <token>`)
- Mesh auth token: `MESH_AUTH_TOKEN` (header: `x-mesh-token`)
- Inference auth token: `INFERENCE_AUTH_TOKEN` (header: `x-inference-token` for `/decompose`)
- Coordinator -> inference target: `INFERENCE_URL`
- Optional signed coordinator -> inference auth:
  - `INFERENCE_REQUIRE_SIGNED_COORDINATOR_REQUESTS`
  - `INFERENCE_COORDINATOR_PEER_ID`
  - `INFERENCE_COORDINATOR_PUBLIC_KEY_PEM`
  - or `INFERENCE_TRUSTED_COORDINATOR_KEYS_JSON`
- Control-plane UI includes pending node approval actions for coordinators and agents.
- Portal internal auth token: `PORTAL_SERVICE_TOKEN` (header: `x-portal-service-token`), between the portal and EdgeCoder's own coordinators only
- Coordinator to portal: each coordinator signs its `/internal` calls with `COORDINATOR_PRIVATE_KEY_PEM`; the portal trusts that key per coordinator (`src/portal/coordinator-credentials.ts`). No shared token; `PORTAL_COORDINATOR_TOKEN` is legacy and retired in production
- Portal to coordinator: requests signed with the portal's `PORTAL_ACTION_SIGNING_KEY` for that coordinator's origin, verified against the keys in the signed registry (`portalActionKeys`) or `PORTAL_ACTION_VERIFY_KEYS`
- Portal service URL from coordinator/control-plane: `PORTAL_SERVICE_URL`
- Non-UI admin endpoints require valid admin token when configured.
- Runtime discovery defaults:
  - Worker failover order: `registry -> cache -> bootstrap`
  - Coordinator peer bootstrap order: `registry -> cache -> bootstrap`
- Coordinator signing identity (for durable blacklist signatures across restarts):
  - `COORDINATOR_PEER_ID`
  - `COORDINATOR_PRIVATE_KEY_PEM`
  - `COORDINATOR_PUBLIC_KEY_PEM` (optional when private key is provided)
- Coordinator discovery/join env:
  - `CONTROL_PLANE_URL`
  - `COORDINATOR_DISCOVERY_URL`
  - `COORDINATOR_PUBLIC_URL`
  - `COORDINATOR_BOOTSTRAP_URLS`
  - `COORDINATOR_REGISTRATION_TOKEN`
- Tunnel abuse limits:
  - `RELAY_RATE_LIMIT_PER_10S`
  - `TUNNEL_MAX_RELAYS_PER_MIN`
  - `DIRECT_WORK_OFFERS_PER_10S`

## User Portal and Node Activation

- Portal app runs on its own server and Postgres: `PORTAL_DATABASE_URL`.
- Users can sign up with email/password or SSO (Google, Microsoft work, school or personal accounts, GitHub).
- Passkeys are supported for portal and iOS login (`/auth/passkey/*` endpoints).
- Email verification is required (Resend integration with `RESEND_API_KEY`, `RESEND_FROM_EMAIL`).
- First-time signup bootstraps a starter wallet onboarding record and returns seed-protection guidance.
- Payout destination: `GET`/`PUT /wallet/payout-destination` (a Lightning address from the user's own wallet; the server never generates wallet keys).
- iOS/mobile summary endpoint: `GET /ios/dashboard` (account, job counts and network; no earnings).
- Unverified accounts with enrolled agents/coordinators remain dormant and cannot register.
- Even after email verification, nodes require coordinator approval to become active.
- Coordinator UI surfaces node owner email, source IP, VPN/proxy detection, and country code.
- Portal UI route: `GET /portal` (signup/login, OAuth starts, verification status, node enrollment, credits/wallet panels).
- Portal users can pick System, Light or Dark (Settings → General, or the theme button in the top bar). The choice is stored in the browser (`localStorage` key `edgecoder-theme`, the same key the desktop app uses) and defaults to Dark.

## Coordinator Stats Ledger Rollout

Use staged rollout to avoid operational regressions while enabling decentralized coordinator-backed stats.

- Phase 1 (dual-write shadow mode):
  - Coordinators append signed stats events (`node_validation`, `node_approval`, `earnings_accrual`) to `stats_ledger_records`.
  - Coordinators maintain `node_status_projection` and `coordinator_earnings_projection`.
  - Existing coordinator ops views remain available.
- Phase 2 (federated read + fallback):
  - Portal reads coordinator stats through coordinator federation (`/stats/projections/summary`) using portal service token.
  - Portal keeps fallback behavior when coordinator federation is stale or partially unavailable.
- Phase 3 (quorum-enforced views):
  - Require checkpoint consistency across coordinators before treating federated stats as final.
  - Keep stale-state indicators in UI and block privileged actions on inconsistent views.

### Finality policy and anchor verification

- Soft finality:
  - `soft_finalized` means the checkpoint is quorum-committed by coordinators. With anchoring disabled (no `BITCOIN_ANCHOR_PROVIDER`, the default) this is the final state.
- Anchor transition:
  - `anchored_pending` means quorum finalized and either a real anchor tx is waiting for confirmations or anchoring is enabled and the tx has not been broadcast yet.
- Hard finality:
  - `anchored_confirmed` means a real anchor tx has `BITCOIN_ANCHOR_CONFIRMATIONS` confirmations (default 6). A reorg moves it back to `anchored_pending`.
- Stale state:
  - `stale_federation` means coordinators disagree on checkpoint/finality and operators should treat stats as advisory.

Verifier and anchor APIs on coordinator:

- `POST /stats/anchors/anchor-latest` (admin token, `x-admin-token`; it spends sats): creates/updates the latest stats checkpoint anchor record.
- `GET /stats/anchors/verify?checkpointHash=<hash>` (mesh-auth or portal service token): verifies whether checkpoint has reached configured hard-finality threshold.

Finality and anchor responses carry an `anchoring` block (`mode`: `disabled` | `simulated` | `enabled`, `provider`, `network`, `requiredConfirmations`, `detail`, and the poll loop's `tracker` state). Anchor rows are returned as views: `status` is `broadcasting`, `pending`, `anchored`, `failed`, `needs_admin` or `simulated`. A `simulated` row (written by the old simulation or the mock provider) has no `txRef`, 0 confirmations and never verifies; what was stored is in `simulatedTxRef`.

## Abuse Blacklist Coordination

- `POST /security/blacklist` on control-plane sends an abuse blacklist event to coordinator.
- Coordinator gossips `blacklist_update` across coordinator mesh, so all coordinators converge on the same blacklist.
- Coordinators push blacklist snapshots to agents on heartbeat.
- Agents stop peer meshing/offering/accepting work with blacklisted agents immediately.
- Blacklisted agents are blocked from registering, claiming work, posting results, and mesh relays.
- `GET /security/blacklist/audit` provides tamper-evident audit chain.
- Blacklist events are persisted in Postgres (`blacklist_events`) and restored on coordinator startup.
- Independent verifier CLI:
  - `npm run verify:blacklist-audit`
  - Uses control-plane audit endpoint + coordinator identity to verify hash chain and coordinator signatures.

Required blacklist evidence fields:

- `reasonCode` taxonomy: `abuse_spam`, `abuse_malware`, `policy_violation`, `credential_abuse`, `dos_behavior`, `forged_results`, `manual_review`
- `evidenceHashSha256` (64-char SHA-256)
- `reporterId`
- optional `reporterPublicKeyPem` + `reporterSignature` (required for non-`manual_review` reason codes)
- Coordinator appends hash-chained event metadata (`prevEventHash`, `eventHash`, `coordinatorSignature`) for cross-coordinator tamper evidence.
