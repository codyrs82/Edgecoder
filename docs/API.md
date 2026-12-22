# EdgeCoder API Reference

This document lists the HTTP endpoints for each EdgeCoder service. All services use JSON request/response bodies unless noted otherwise.

## Table of Contents

- [Coordinator (port 4301)](#coordinator-port-4301)
- [Inference Service (port 4302)](#inference-service-port-4302)
- [Control Plane (port 4303)](#control-plane-port-4303)
- [Portal (port 4310)](#portal-port-4310)
- [Hosted API (portal, port 4310)](#hosted-api-portal-port-4310)

---

## Coordinator (port 4301)

Most coordinator endpoints require the `x-mesh-token` header matching `MESH_AUTH_TOKEN`.

### Agent Lifecycle

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `POST` | `/register` | Register a worker agent with the coordinator | mesh token, portal node approval |
| `POST` | `/heartbeat` | Agent heartbeat with power telemetry and model status | mesh token, signed request |
| `POST` | `/agent/diagnostics` | Submit agent diagnostic data | mesh token |
| `GET` | `/agent/diagnostics/:agentId` | Retrieve diagnostics for a specific agent | mesh token |

### Task Queue

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `POST` | `/submit` | Submit a new task for decomposition and execution | mesh token |
| `POST` | `/pull` | Pull the next available subtask for execution | mesh token |
| `POST` | `/result` | Submit a subtask execution result | mesh token, signed request |
| `GET` | `/status` | Get current queue status (pending, active, completed counts) | mesh token |
| `POST` | `/portal/chat` | Submit a task from the portal chat interface | portal service token |
| `POST` | `/debug/enqueue` | Debug: directly enqueue a subtask | mesh token |

### Escalation

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `POST` | `/escalate` | Escalate a failed task to parent coordinator or cloud | mesh token |
| `GET` | `/escalate/:taskId` | Get escalation status for a task | mesh token |
| `POST` | `/escalate/:taskId/result` | Submit an escalation result | mesh token |

### Health and Capabilities

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/health/runtime` | Health. Anyone: `{ ok: true }` (`503 { ok: false, draining: true }` while draining). Loopback, mesh token or portal (signature or service token): also queue/agent counts and the coordinator's own model server (`ollama`: reachable, modelCount, host, version, error) | none (detail: loopback, mesh token or portal) |
| `GET` | `/features` | Feature flags | mesh token |
| `GET` | `/models/available` | List available models across agents | mesh token |
| `GET` | `/capacity` | Swarm capacity summary (agents, GPU/CPU, queue depth) | mesh token |
| `GET` | `/identity` | Coordinator peer identity (peerId, publicKey, URL) | mesh token |
| `GET` | `/inference/models` | The models agents on the network can run now, with agent counts (machines heard from in the last 2 minutes that can take a call: not cooling down after failures, and taking model calls on their power state), classes, prices and free hosts (cloud models included). The portal builds its model list from it (`src/portal/network-models.ts`, `GET /portal/api/models`), which is what web chat, the desktop app and the iOS app let users pick from. Restricted models are listed only to entitled accounts | agent signature (signed GET) or portal |
| `GET` | `/network/registry` | Relay of the portal's signed coordinator registry (cached 30 s; the last good copy while the portal is down) | none |
| `GET` | `/network/world` | The anonymized network world view for the app's Network page: coordinators (with `registryStatus`), agents, round trips | agent signature (signed GET) or portal |

### Economy and Payments

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/economy/price/current` | Current dynamic price epoch | mesh token |
| `GET` | `/economy/price/quote` | Get a sats quote for a given resource class | mesh token |
| `GET` | `/economy/credits/:accountId/quote` | Credit-to-sats conversion quote | mesh token |
| `POST` | `/economy/price/propose` | Propose a price update (approved coordinators only; 422 `price_out_of_bounds` outside the configured band or max step) | mesh token + admin token |
| `POST` | `/economy/price/consensus` | Median price over signed quotes from allowlisted coordinators; 409 `price_quorum_not_met` without a quorum; result clamped to the max step | mesh token + admin token |
| `POST` | `/economy/payments/intents` | Create a BTC/Lightning payment intent | mesh token + admin token |
| `GET` | `/economy/payments/intents/:intentId` | Get payment intent status | mesh token |
| `POST` | `/economy/payments/intents/:intentId/confirm` | Confirm payment settlement and mint credits | mesh token + admin token |
| `POST` | `/economy/payments/webhook` | Webhook for external payment notifications | webhook secret |
| `POST` | `/economy/payments/reconcile` | Poll pending intents for settlement/expiry | mesh token + admin token |
| `POST` | `/account/plan/invoice` | Plans: a Lightning invoice for a plan price `{ accountId, amountSats ≤ 20,000,000 }`; no fee, no cSats quoted (state: `/account/intent`) | portal only |
| `POST` | `/account/plan/grant` | Plans: grant the monthly allowances a payment funds `{ accountId, funding: { kind: invoice \| balance, id }, grants: [{ m, paidCredits, bonusCredits, expiresAtMs }] }`; once per month; refused `funding_not_paid` (409), `over_funding`, `unknown_funding`, `not_a_plan_invoice` (422) | portal only |
| `POST` | `/account/zcash/invoice` | Zcash (`ZCASH_PAYMENTS_ENABLED`): a quote and a fresh shielded address `{ accountId, purpose: plan \| topup, usd }` → `{ invoiceId, address, uri, quote: { zat, usd, usdPerZec, btcUsd, sats, expiresAtMs }, confirmations }`; 503 `price_unavailable` without two agreeing price sources | portal only |
| `POST` | `/account/zcash/settle` | Zcash: credit what the invoice's address received, with fixed intent ids (`zcash:<invoice>:plan`, `:main`, `:n:<txid>:<i>`) → `{ status: waiting \| partial \| confirming \| settled \| underpaid \| late \| expired, receivedZat, confirmations, required, plan: { intentId, sats } \| null, boughtCSats }`; a plan payment is granted through `/account/plan/grant` | portal only |
| `POST` | `/account/plan/renew` | Plans: auto-renew from bought cSats `{ accountId, key, amountCSats }` → `{ status: renewed \| duplicate \| insufficient, boughtCSats, paidCSats }`; once per key | portal only |

### Treasury and Issuance

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `POST` | `/economy/treasury/policies` | Create a treasury custody policy | mesh token + admin token |
| `POST` | `/economy/treasury/policies/:policyId/activate` | Activate a treasury policy | mesh token + admin token |
| `GET` | `/economy/treasury` | Get current treasury state | mesh token |
| `POST` | `/economy/issuance/recalculate` | Trigger issuance recalculation | mesh token + admin token |
| `GET` | `/economy/issuance/current` | Current issuance epoch | mesh token |
| `GET` | `/economy/issuance/history` | Issuance epoch history | mesh token |
| `GET` | `/economy/issuance/rolling/:accountId` | Rolling issuance totals for an account | mesh token |
| `POST` | `/economy/issuance/quorum/vote` | Submit quorum vote for an issuance epoch | mesh token + admin token |
| `GET` | `/economy/issuance/quorum/:epochId` | Get quorum votes for an epoch | mesh token |
| `POST` | `/economy/issuance/anchor` | Anchor current issuance epoch to Bitcoin (spends sats) | admin token |
| `GET` | `/economy/issuance/anchors` | Anchoring status (`anchoring.mode`: disabled, simulated, enabled) and anchor records; pre-#46 simulated rows have `status: "simulated"` | mesh token |
| `POST` | `/economy/issuance/reconcile` | Reconcile issuance across peers | mesh token |

### Mesh Networking

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/mesh/peers` | List known mesh peers | mesh token |
| `POST` | `/mesh/register-peer` | Register a peer coordinator | mesh token + allowlisted peer signature |
| `POST` | `/mesh/ingest` | Ingest a gossip message | mesh token |
| `GET` | `/mesh/ws` | WebSocket endpoint for persistent mesh connections | mesh token |
| `GET` | `/mesh/capabilities` | Aggregated capability summary across agents | mesh token |
| `GET` | `/mesh/reputation` | Peer reputation scores | mesh token |

### Agent Mesh (Peer-to-Peer)

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/agent-mesh/peers/:agentId` | Get peer info for an agent | mesh token |
| `GET` | `/agent-mesh/models/available` | List models available in the agent mesh | mesh token |
| `POST` | `/agent-mesh/connect` | Initiate a peer tunnel connection | mesh token + agent signature (the named agent) |
| `POST` | `/agent-mesh/accept` | Accept a peer tunnel invitation | mesh token + agent signature (the named agent) |
| `POST` | `/agent-mesh/relay` | Relay a message through a peer tunnel | mesh token + agent signature (the named agent) |
| `POST` | `/agent-mesh/close` | Close a peer tunnel | mesh token + agent signature (the named agent) |
| `POST` | `/agent-mesh/close-ack` | Acknowledge tunnel close | mesh token + agent signature (the named agent) |
| `POST` | `/agent-mesh/direct-work/offer` | Offer direct work to a peer | mesh token + agent signature (the named agent) |
| `POST` | `/agent-mesh/direct-work/accept` | Accept a direct work offer | mesh token + agent signature (the named agent) |
| `POST` | `/agent-mesh/direct-work/result` | Submit result for direct work | mesh token + agent signature (the named agent) |
| `GET` | `/agent-mesh/direct-work/audit` | Audit log of direct work exchanges | mesh token |
| `POST` | `/agent-mesh/models/request` | Request model transfer from a peer | mesh token + agent signature (the named agent) |
| `GET` | `/agent-mesh/models/request/:offerId` | Get model transfer request status | mesh token |

### Orchestration

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `POST` | `/orchestration/coordinator/ollama-install` | Install/update Ollama model on coordinator | mesh token + admin token |
| `GET` | `/orchestration/coordinator/status` | Coordinator orchestration status | mesh token |
| `POST` | `/orchestration/agents/:agentId/ollama-install` | Install Ollama model on a specific agent | mesh token + admin token |
| `POST` | `/orchestration/agents/:agentId/status` | Update agent orchestration status | mesh token + agent signature (the named agent) |
| `POST` | `/orchestration/agents/:agentId/ack` | Acknowledge orchestration command | mesh token + agent signature (the named agent) |
| `GET` | `/orchestration/rollouts` | List rollout state across agents | mesh token |

### Security and Audit

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/security/blacklist` | List active blacklist entries | mesh token |
| `GET` | `/security/blacklist/audit` | Blacklist audit log | mesh token |
| `POST` | `/security/blacklist` | Report a node for blacklisting (with evidence) | mesh token |

### Ledger and Stats

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/ledger/snapshot` | Full ordering chain snapshot | mesh token |
| `GET` | `/ledger/verify` | Verify ordering chain integrity; with `x-admin-token`, reconcile the credits ledger in Postgres (read-only, #115; `?max=` discrepancies, default 20) | mesh token (+ admin token for reconciliation) |
| `GET` | `/stats/ledger/head` | Latest stats ledger record | mesh token |
| `GET` | `/stats/ledger/range` | Stats ledger range query | mesh token |
| `POST` | `/stats/ledger/ingest` | Ingest stats ledger records from peers | mesh token |
| `POST` | `/stats/anchors/anchor-latest` | Anchor latest stats to Bitcoin (spends sats) | admin token |
| `GET` | `/stats/anchors/verify` | Whether a checkpoint has a real anchor tx at the required confirmations, plus anchoring status | mesh token |
| `GET` | `/stats/projections/summary` | Projected network stats summary | mesh token |

### Ledger Service (seeds)

EdgeCoder's seeds bill network calls for outside coordinators (`src/ledger-service/`, docs/discovery.md "Billing for outside coordinators"). Served only with `LEDGER_SERVICE_ENABLED=true`. Each request is a signed peer request by the calling coordinator's key; nonces are single-use across seeds. Callers must be community members of the verified signed registry that are `active`, have `billingEnabled`, and are not suspended on the seeds.

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `POST` | `/ledger/v1/reserve` | Set aside msat from a buyer for one task (or top it up). A new task needs the buyer's proof: the portal's signed request for that member, naming the account, usable once | signed peer request (billing member) |
| `POST` | `/ledger/v1/settle` | Charge one execution: host earning, fee pool and routing share (`LEDGER_SERVICE_ROUTING_SHARE_BPS`, default 40 % of the fee) in one transaction. Needs the agent-signed work claim. Peer work carries `peerWork: { executorPeerId }` | signed peer request (billing member) |
| `POST` | `/ledger/v1/refund` | Close a task; what it set aside and did not use goes back to the buyer | signed peer request (billing member) |
| `POST` | `/ledger/v1/balance` | Admission check: whether the buyer holds at least an amount (with the buyer's proof) | signed peer request (billing member) |
| `GET` | `/admin/ledger-service/members/:peerId` | One member's billing state, caps and disputes | admin token |
| `POST` | `/admin/ledger-service/members/disable` | Stop a member's billing on every seed: `{ peerId, reason? }` | admin token |
| `POST` | `/admin/ledger-service/members/enable` | Resume a member's billing: `{ peerId }` | admin token |

#### Portal charges (seeds)

`POST /ledger/v1/portal-charge` takes cSats from an account's wallet for something the portal runs itself; today only cloud workspace time (docs/cloud-workspaces.md, "Costs"). Served by every coordinator that holds the ledger (not one billing through `LEDGER_SERVICE_URL`: `503 ledger_not_here`), whatever `LEDGER_SERVICE_ENABLED` says.

- **Auth**: the portal's signed request for this coordinator (`PORTAL_ACTION_SIGNING_KEY`, verified against the registry's `portalActionKeys` or `PORTAL_ACTION_VERIFY_KEYS`: audience, body hash, single-use nonce), naming the account in `x-edgecoder-account`, which must equal `accountId`. The legacy `x-portal-service-token` alone is refused (`401 portal_signature_required`); a different account is `403 account_mismatch`.
- **Body**: `{ accountId, amountCSats, reason: "cloud_workspace", ref, idempotencyKey }`. `amountCSats` must be above 0 and at most 1,000 (`400 amount_too_large`); `ref` (the workspace id) and `idempotencyKey` (8 to 200 characters of `A-Za-z0-9_.:-`) are required. An account with no ledger rows at all is `404 unknown_account`.
- **Idempotent** on (`accountId`, `idempotencyKey`): the spend row's tx id is derived from both, so a repeat answers `duplicate` with what the first call took, on any seed sharing the database.
- **Short balance**: charged down to 0, never below (the time was already used, as a job's overflow is taken up to what the buyer holds). `200 { status, chargedCSats, requestedCSats, shortCSats, balanceCSats, txId }`, `status` one of `charged`, `partial` (some taken, the wallet is now empty), `empty` (nothing taken, nothing written) or `duplicate`. On `partial` or `empty` the portal suspends the workspace and the session says the balance is spent.
- **Row**: an ordinary `spend` in `credit_transactions` with `reason = cloud_workspace` and `related_task_id = ref`; the wallet's activity shows it as "Cloud workspace time".

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `POST` | `/ledger/v1/portal-charge` | Charge an account's wallet for portal-run work (cloud workspace time), idempotent on a key, charged down to 0 when short | portal-signed request (`x-edgecoder-account` = `accountId`) |

### BLE Credits

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `POST` | `/credits/ble-sync` | Sync offline BLE credit transactions | mesh token |

---

## Inference Service (port 4302)

Protected by optional `INFERENCE_AUTH_TOKEN` (via `x-inference-token` header) and optional signed coordinator request verification.

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `POST` | `/decompose` | Decompose a prompt into subtasks | inference token, optional signed request |
| `POST` | `/escalate` | Escalate failed code for LLM-assisted improvement | inference token, optional signed request |
| `GET` | `/health` | Health check | none |
| `GET` | `/metrics` | Service metrics (request counts, latency) | none |
| `GET` | `/dashboard` | Inference service dashboard (HTML) | none |
| `GET/POST` | `/models/*` | Model swap routes (list, swap, status, pull) | inference token |

### POST /decompose

**Request body:**

```json
{
  "taskId": "uuid",
  "prompt": "Write a function that...",
  "snapshotRef": "sha256-of-repo-snapshot",
  "language": "python"
}
```

**Response:**

```json
{
  "subtasks": [
    {
      "taskId": "uuid",
      "kind": "micro_loop",
      "input": "Implement the helper function...",
      "language": "python",
      "timeoutMs": 30000,
      "snapshotRef": "sha256-of-repo-snapshot"
    }
  ]
}
```

### POST /escalate

**Request body:**

```json
{
  "task": "Original task description",
  "failedCode": "def broken():\n  ...",
  "errorHistory": ["TypeError: ...", "AssertionError: ..."],
  "language": "python"
}
```

**Response:**

```json
{
  "improvedCode": "def fixed():\n  ...",
  "explanation": "Escalated to larger model for improved solution."
}
```

---

## Control Plane (port 4303)

Protected by `ADMIN_API_TOKEN` (via `x-admin-token` header or `Authorization: Bearer <token>`; `ADMIN_API_TOKEN_PREVIOUS` is also accepted until `TOKEN_PREVIOUS_UNTIL`). Portal internal requests are authenticated via `x-portal-service-token` (reads only). Like the coordinator's admin routes, requests must come from loopback or the private network (Fly 6PN on Fly, plus `ADMIN_ALLOWED_CIDRS`) without proxy headers. Optional IP allowlist via `ALLOWED_ADMIN_IPS` (applies to portal reads too).

### Agent Management

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/agents` | List all registered agents | admin |
| `GET` | `/agents/catalog` | Agent catalog with capabilities | admin |
| `POST` | `/agents/upsert` | Create or update an agent record | admin |
| `POST` | `/agents/:agentId/mode` | Change agent mode (swarm-only/ide-enabled) | admin |
| `POST` | `/agents/:agentId/local-model` | Set agent local model | admin |
| `POST` | `/agents/:agentId/approval` | Approve or reject an agent | admin |
| `GET` | `/agents/:agentId/manifest` | Get agent model manifest | admin |
| `POST` | `/coordinators/:coordinatorId/approval` | Approve or reject a coordinator | admin |

### Network

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/network/mode` | Current network mode | admin |
| `POST` | `/network/mode` | Set network mode (public_mesh / enterprise_overlay) | admin |
| `GET` | `/network/summary` | Network status (capacity, jobs, pricing) | admin |
| `GET` | `/network/coordinators` | Coordinator discovery (known coordinator URLs and peerIds; result cached 30 s) | none (public bootstrap) |
| `GET` | `/mesh/peers` | Mesh peer listing (via coordinator) | admin |
| `GET` | `/deployment/plan` | Current deployment plan | admin |

### Health

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/health/runtime` | Proxies the coordinator's `/health/runtime` with the mesh token (full detail) | admin |

### Rollouts

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/rollouts` | List all rollouts | admin |
| `GET` | `/rollouts/:rolloutId` | Get rollout details | admin |
| `POST` | `/rollouts` | Create a new rollout (canary, percentage, full) | admin |
| `POST` | `/rollouts/:rolloutId/promote` | Promote rollout to next stage | admin |
| `POST` | `/rollouts/:rolloutId/rollback` | Rollback a rollout | admin |
| `POST` | `/rollouts/:rolloutId/agents/:agentId/status` | Update agent rollout status | admin |

### Credits

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/credits/:accountId/balance` | Account credit balance: `balance` (total), `planCSats`, `boughtCSats`, `nextPlanExpiry` (`{ atMs, credits }` or null) | admin |
| `GET` | `/credits/:accountId/history` | Get account transaction history | admin |
| `POST` | `/credits/:accountId/faucet` | Grant faucet credits (development) | admin |
| `POST` | `/credits/:accountId/plan-grant` | Plans rollout: grant plan cSats by hand. Body `{ credits, expiresInDays? (default 60), key? }`; idempotent on `key`. Spent before bought cSats; what is left lapses to `network:plan_breakage`. Postgres only (503 `postgres_required`) | admin |
| `POST` | `/credits/accounts` | Create a credit account | admin |
| `POST` | `/credits/accounts/:accountId/members` | Add members to a credit account | admin |
| `POST` | `/credits/accounts/:accountId/agents/link` | Link agents to a credit account | admin |
| `GET` | `/credits/accounts/:accountId/agents` | List agents linked to account | admin |
| `GET` | `/credits/users/:userId/accounts` | List credit accounts for a user | admin |

### Economy

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/economy/price/current` | Current price epoch | admin |
| `GET` | `/economy/issuance/current` | Current issuance epoch | admin |
| `GET` | `/economy/issuance/history` | Issuance epoch history | admin |
| `GET` | `/economy/credits/:accountId/quote` | Credit-to-sats quote | admin |
| `POST` | `/economy/price/propose` | Propose price update | admin |
| `POST` | `/economy/price/consensus` | Trigger price consensus | admin |
| `POST` | `/economy/wallets/register` | Register wallet for account | admin |
| `GET` | `/economy/wallets/:accountId` | Get wallet details | admin |
| `POST` | `/economy/payments/intents` | Create payment intent | admin |
| `GET` | `/economy/payments/intents/:intentId` | Get payment intent | admin |
| `POST` | `/economy/payments/intents/:intentId/confirm` | Confirm payment | admin |
| `POST` | `/economy/payments/reconcile` | Reconcile pending payments | admin |
| `POST` | `/economy/treasury/policies` | Create treasury policy | admin |
| `POST` | `/economy/treasury/policies/:policyId/activate` | Activate policy | admin |
| `GET` | `/economy/treasury` | Get treasury state | admin |

### Security

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/security/blacklist` | List blacklist entries | admin |
| `GET` | `/security/blacklist/audit` | Blacklist audit log | admin |
| `POST` | `/security/blacklist` | Report a node for blacklisting | admin |
| `GET` | `/agent-mesh/direct-work/audit` | Direct work audit log | admin |
| `GET` | `/agent-mesh/models/available` | Available models in agent mesh | admin |

### Orchestration

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `POST` | `/orchestration/install-model` | Install model across agents | admin |
| `GET` | `/orchestration/rollouts` | Orchestration rollout status | admin |

### Wallets

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/wallets/:accountId` | Get wallet details | admin |

### Bootstrap

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `POST` | `/bootstrap/coordinator` | Bootstrap coordinator (initial setup) | admin |

### UI

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/ui` | Admin dashboard HTML | IP allowlist |
| `GET` | `/ui/data` | Dashboard data payload | admin |
| `GET` | `/ops/summary` | Operations summary | admin |
| `POST` | `/ops/coordinator-ollama` | Coordinator Ollama actions | admin |
| `POST` | `/ui/actions/coordinator-ollama` | UI-triggered Ollama actions | admin |
| `POST` | `/ui/actions/node-approval` | UI-triggered node approval | admin |

---

## Portal (port 4310)

Public-facing. Auth routes are unauthenticated; most other routes require a valid session cookie.

### Authentication

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/auth/capabilities` | Auth capabilities (passkey, SSO providers) | none |
| `POST` | `/auth/signup` | Email/password signup (`displayName` is optional; the portal's form no longer asks for it). The verification email goes out at once. | none |
| `POST` | `/auth/login` | Email/password login | none |
| `POST` | `/auth/logout` | End the session presented by cookie and/or `Authorization: Bearer` (both are revoked server-side) | session |
| `GET` | `/auth/verify-email` | The emailed link: shows a confirmation page and changes nothing | none |
| `POST` | `/auth/verify-email` | Confirm the address: body `{ token, password? }`. A proven address grants welcome cSats once when `WELCOME_GRANT_CSATS` is set (`src/portal/welcome-grant.ts`). Succeeds only with the account's own session (cookie or Bearer) or its password (`401 verify_password_required`, or `verify_sign_in_required` for an account without a password). On success the account's earlier sessions, API keys and passkeys are revoked (and, on a password account, linked providers and the GitHub token), and a new session is returned as `{ ok, sessionToken }`. Someone who did not create the account uses Forgot password instead. | none |
| `POST` | `/auth/resend-verification` | Resend the verification email: body `{ email }`. Always answers `{ ok, message }` the same way (unknown, verified or capped addresses included); at most 4 verification emails per account per hour. | none |
| `GET` | `/auth/oauth/:provider/start` | Start OAuth flow (google, microsoft, github). `appRedirect` is at most 512 characters. Rate limited with the other sign-in routes (10 per minute per IP). | none |
| `GET` | `/auth/oauth/:provider/callback` | OAuth callback (GET). A new account the provider didn't prove the email for (personal Microsoft accounts) gets the verification email at once. When the provider sends `error` instead of `code` (the person pressed Cancel, or it refused), the state is used up and the browser goes to `/portal?sso=cancelled` (or `failed`) `&provider=…`; the app flow's redirect gets `status=error&error=oauth_cancelled` (or `oauth_provider_error`). | none |
| `POST` | `/auth/oauth/:provider/callback` | OAuth callback (POST), same as GET | none |
| `POST` | `/auth/oauth/mobile/complete` | Complete native-app OAuth: `{ token, verifier? }`; a token from a start with `appChallenge` (base64url sha256 of `verifier`) needs that verifier | none |
| `POST` | `/auth/password/forgot` | Request a password reset link by email | none |
| `POST` | `/auth/password/reset` | Set a new password with a reset token | none |

### Password Reset

`POST /auth/password/forgot`

- Body: `{ "email": "<address>" }` (valid email, up to 320 characters). A malformed address gets `400 { "error": "invalid_email" }`.
- Always answers `200 { "ok": true, "message": "If an account exists for that email, we sent a link to reset its password. Check your inbox." }`, whether or not the address has an account. The email is sent in the background, so the response time does not reveal whether the account exists.
- An account with a password gets a reset link valid for 30 minutes. An account without a password (OAuth- or passkey-only) gets an email pointing it to its sign-in provider instead, so a reset never adds a password to an SSO account.
- At most 3 reset emails per account per hour (requests beyond that are silently dropped).

`POST /auth/password/reset`

- Body: `{ "token": "<token from the link>", "password": "<new password>" }`. The password must be 8 to 256 characters (same rule as signup).
- `200 { "ok": true }` on success. The token is single use; on success all other reset tokens for the account are invalidated, all of its sessions are signed out, and its email is marked verified (the link proved the inbox).
- `400 { "error": "reset_link_invalid", "message": ... }` for an unknown, expired or used token; `400 { "error": "weak_password", "message": ... }` for a password outside the length rule.

Both routes share a rate limit of 5 requests per 15 minutes per client IP. Both return `503 { "error": "portal_database_not_configured" }` when the portal has no database.

### Passkey (WebAuthn)

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `POST` | `/auth/passkey/register/options` | Generate passkey registration options (`403 email_not_verified` until the email is verified) | session |
| `POST` | `/auth/passkey/register/verify` | Verify passkey registration response | session |
| `POST` | `/auth/passkey/login/options` | Generate passkey authentication options | none |
| `POST` | `/auth/passkey/login/verify` | Verify passkey authentication response | none |

### User Profile

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/me` | Get current user profile | session |
| `POST` | `/me/theme` | Set user theme preference | session |
| `POST` | `/me/profile` | Set display name (`{ "displayName" }`, up to 80 characters, plain text; empty clears it) | session |

### API Keys

Keys for the [Hosted API](#hosted-api-portal-port-4310). Keys start with `eck_`; only a SHA-256 hash and a short prefix are stored.

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/portal/api/keys` | List your API keys (metadata only, never the key) | session |
| `POST` | `/portal/api/keys` | Create a key: body `{ "name" }` (1 to 60 characters); returns `{ keyId, name, key }`. The key is shown only in this response. At most 20 keys per user (`409 too_many_keys`); `403 email_not_verified` until the account's email is verified. | session |
| `DELETE` | `/portal/api/keys/:keyId` | Revoke a key (`404 unknown_key` if it is not yours) | session |

### Agent Signup

Signup by key for AI agents: no email, no password. Used by the [MCP server](../packages/mcp-server/README.md); see [mcp.md](mcp.md) for the design.

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `POST` | `/agents/challenge` | Get a one-time challenge for a public key | none |
| `POST` | `/agents/signup` | Prove the key by signing the challenge; returns an API key | none (signature) |

`POST /agents/challenge`

- Body: `{ "keyType": "secp256k1" | "ed25519", "publicKey": "<64 hex>" }`. For `secp256k1` the public key is the 32-byte x-only key (a Nostr public key in hex).
- Returns `{ "nonce", "challenge", "expiresAtMs", "sign": "sha256(utf8(challenge))" }`. The challenge text names the key it was issued for, lives 5 minutes and can be used once.

`POST /agents/signup`

- Body: `{ "keyType", "publicKey", "nonce", "signature": "<128 hex>", "name"? }`. The signature is over `sha256(utf8(challenge))`: BIP-340 Schnorr for `secp256k1`, Ed25519 for `ed25519`. `name` is optional (1 to 60 characters, no markup or control characters).
- Returns `{ "accountId": "acct-<userId>", "apiKey": "eck_...", "created": true | false, "revokedKeys": <n> }`.
- The first signup for a key creates an agent account. Signing up again with the same key rotates its API key: every earlier key of that account is revoked (`revokedKeys`) and a new one is returned. The API key is shown only in this response.
- Errors: `400 invalid_key` / `invalid_signup` (malformed body); `401 unknown_challenge`, `challenge_expired`, `challenge_key_mismatch`, `signature_invalid`; `429 agent_signups_paused` when the per-instance cap on new agent accounts is reached (`AGENT_SIGNUPS_PER_HOUR`, default 500). The challenge is consumed by the signup attempt whether or not it succeeds.

Both routes share the auth rate limit (10 requests per minute per client IP).

### Nodes

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `POST` | `/nodes/enroll` | Enroll a new node | session |
| `DELETE` | `/nodes/:nodeId` | Remove an enrolled node | session |
| `GET` | `/nodes/me` | List user's enrolled nodes | session |

### Dashboard

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/dashboard/summary` | User dashboard summary | session |
| `GET` | `/dashboard/network-insights` | Network insights for user | session |

### Wallet

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/wallet/payout-destination` | Where payouts go, and whether one is needed | session |
| `PUT` | `/wallet/payout-destination` | Set the Lightning address for payouts; a change returns 202 and needs the emailed code (`{ destination, challengeId, emailCode }`). On-chain addresses are validated but refused (422) until on-chain payouts exist | session, 5/min |
| `GET` | `/wallet/onboarding` | Deprecated status for older clients; no wallet or seed is created | session |
| `GET` | `/wallet/send/requests` | List pending send requests | session |
| `POST` | `/wallet/send/mfa/start` | Start MFA for wallet send | session |
| `POST` | `/wallet/send/mfa/confirm` | Confirm MFA for wallet send | session |

### iOS

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/ios/dashboard` | iOS summary: user, nodes, job count, network summary (no earnings) | session |
| `GET` | `/ios/agents/:agentId/contribution` | Job count, recent task IDs and runtime state of one of your agents (no earnings) | session |

### Coordinator Operations

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/coordinator/ops/summary` | Coordinator operations summary | session (admin) |
| `GET` | `/coordinator/ops/agent-diagnostics` | Agent diagnostics view | session (admin) |
| `POST` | `/coordinator/ops/node-approval` | Approve/reject a node | session (admin) |
| `POST` | `/coordinator/ops/coordinator-ollama` | Coordinator Ollama management | session (admin) |
| `POST` | `/coordinator/ops/agents-model` | Set model across agents | session (admin) |

### Chat API

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/portal/api/conversations` | List conversations, newest first. Archived chats are left out; `?archived=1` lists only the archived ones. Each item has `archivedAtMs` (null when not archived). | session |
| `POST` | `/portal/api/conversations` | Create a conversation: body `{ title? }`, at most 200 characters (`400 invalid_title`). Shares the chat rate limit. | session |
| `GET` | `/portal/api/conversations/:id/messages` | Get the latest 500 messages of a conversation, oldest first | session |
| `PATCH` | `/portal/api/conversations/:id` | Rename and/or archive: body `{ title?, archived? }`. `title` is 1 to 200 characters (`400 invalid_title`); `archived: true` hides the chat from the main list, `false` restores it. At least one field is required (`400 invalid_update`). | session |
| `DELETE` | `/portal/api/conversations/:id` | Delete a conversation | session |
| `GET` | `/portal/api/conversations/index` | Desktop chat sync: every conversation of the account (id, title, `source` `chat`/`editor`/null for web chats, times), up to 5,000, with `complete` | session |
| `PUT` | `/portal/api/conversations/:id/sync` | Desktop chat sync: create the conversation if needed (`source`, `title?`, `meta?`, `createdAtMs?`) and upsert `messages` by `messageId` (`role`, `content`, `createdAtMs`, `updatedAtMs`, `inProgress?`, `extra?` for tool events). A write applies only when its `updatedAtMs` is newer (last writer wins per message). At most 100 messages per call, 200,000 characters of content and 256,000 of `extra` per message, 5,000 messages per conversation (`413`). Another account's conversation is `404`. Returns `{ applied, skipped, updatedAtMs }` | session |
| `GET` | `/portal/api/conversations/:id/sync` | Desktop chat sync: the conversation (with `meta`) and its messages with `extra`, oldest first, 500 per page; pass `next` back as `?afterMs=&afterId=` | session |
| `GET` | `/portal/api/share-inbox` | iOS share sheet: the files shared to EdgeCoder from other apps, waiting for the app: `{ items: [{ id, createdAtMs, chatId, note, attachments }] }`, oldest first. Items expire after 7 days. Each account sees only its own. | session or `Authorization: Bearer <session token>` |
| `POST` | `/portal/api/share-inbox` | iOS share extension: body `{ chatId: string \| null, note, attachments: [{ name, size, kind, text?, note? }] }` with `kind` one of `image`, `text`, `pdf`, `archive`, `document` (the file's text is read on the phone). At most 5 attachments (`400 too_many_attachments`); the note and the files' text together at most 32,000 characters, like one chat message (`413 message_too_long`); at most 20 items waiting per account (`409 inbox_full`). Sealed at rest with `PORTAL_CHAT_KEY`. Returns `201 { id, createdAtMs }` | session or Bearer |
| `DELETE` | `/portal/api/share-inbox/:id` | The app took the item (put it on a chat's composer): `{ ok, removed }` | session or Bearer |
| `POST` | `/portal/api/chat` | Send a chat message (submits task). `message` is at most 32,000 characters (`413 message_too_long`). Only the latest 40 messages, up to 120,000 characters, are sent as context. Rate limit: 20 per minute per user, shared with creating conversations (`429 rate_limited`). | session |

### Reviews

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/portal/api/reviews` | List pending reviews | operator session |
| `GET` | `/portal/api/reviews/:taskId` | Get review details | operator session |
| `POST` | `/portal/api/reviews/:taskId/decision` | Submit review decision | operator session |

### Escalations

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/portal/api/escalations` | List human escalations | session |
| `GET` | `/portal/api/escalations/pending-count` | Count pending escalations | session |
| `GET` | `/portal/api/escalations/:id` | Get escalation details | session |
| `POST` | `/portal/api/escalations/:id/respond` | Respond to a human escalation | session |

### Internal APIs

Used by coordinators for node validation during agent registration. A coordinator authenticates by signing the call with its own key (`COORDINATOR_PRIVATE_KEY_PEM`); the portal trusts that key per coordinator (`src/portal/coordinator-credentials.ts`, `src/portal/internal-auth.ts`): an active credential row, a listing in the signed registry (probation or active, current key), or the coordinator's first call carrying its `COORDINATOR_REGISTRATION_TOKEN`, which binds the key to its enrolment. A coordinator credential has the scopes `nodes:validate`, `nodes:lookup:self` and `stats:read`; every other `/internal` route refuses it. EdgeCoder's own services use `PORTAL_SERVICE_TOKEN`. The shared `PORTAL_COORDINATOR_TOKEN` is legacy: retired in production, accepted only where it is still set and `PORTAL_COORDINATOR_TOKEN_ACCEPTED` is on.

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `POST` | `/internal/nodes/validate` | Validate a node registration | service token, or coordinator signature (`nodes:validate`: agents registering to it, and its own node; answers carry no owner email, IP or country) |
| `POST` | `/internal/nodes/:nodeId/approval` | Approve/reject a node | service token + `CONTROL_PLANE_ADMIN_TOKEN` |
| `POST` | `/internal/nodes/lookup` | Lookup node details (batch) | service token, or coordinator signature (`nodes:lookup:self`: only nodes it validated) |
| `GET` | `/internal/nodes/pending` | List pending node approvals | service token, or coordinator signature (`nodes:lookup:self`: only nodes it validated) |
| `GET` | `/internal/stats/counts` | Network user and node counts | service token, or coordinator signature (`stats:read`) |
| `GET` | `/internal/coordinator-credentials` | List coordinator credentials (`?coordinatorNodeId=`) | service token + `CONTROL_PLANE_ADMIN_TOKEN` |
| `POST` | `/internal/coordinator-credentials` | Enrol a coordinator key: `{ coordinatorNodeId, publicKeyPem? \| publicKeyFingerprint?, scopes?, operatorUserId? }` | service token + `CONTROL_PLANE_ADMIN_TOKEN` |
| `POST` | `/internal/coordinator-credentials/revoke` | Revoke by `coordinatorNodeId` or `credentialId` (`reason?`). A revoked coordinator cannot bind a new key itself | service token + `CONTROL_PLANE_ADMIN_TOKEN` |

### Coordinator Registry

The signed coordinator registry and its pool (docs/discovery.md, "Signed registry and steering").

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/network/registry` | The signed registry document (members, status, `billingEnabled`, `portalActionKeys`) | none |
| `GET` | `/network/registry/public-key` | The registry signing key's public half | none |
| `GET` | `/network/portal-keys` | The portal's action public keys (current, then previous during a rotation); the same list as `portalActionKeys` | none |
| `POST` | `/portal/api/coordinators/registry/apply` | Apply to list a community coordinator: `{ nodeId, publicKeyFingerprint, urls, region, contact, operatorName }` (verified email and a passkey; key challenge at every URL) | session |
| `POST` | `/portal/api/coordinators/registry/rotate-key` | Rotate a member's key, signed by the old key | session (operator) |
| `GET` | `/portal/api/coordinators/registry/mine` | The operator's own members | session |
| `GET` | `/admin/network/registry` | The pool, every status | session (system admin) |
| `GET` | `/admin/network/registry/audit` | The append-only audit trail, with chain check | session (system admin) |
| `POST` | `/admin/network/registry/passkey-options` | Passkey challenge for approval or billing | session (system admin) |
| `POST` | `/admin/network/registry/approve` | Approve (or reinstate) a member onto probation, with a passkey assertion | session (system admin) |
| `POST` | `/admin/network/registry/suspend` | Suspend a member: `{ nodeId, reason }` (clears `billingEnabled`) | session (system admin) |
| `POST` | `/admin/network/registry/billing` | Turn ledger-service billing on (passkey assertion required) or off: `{ nodeId, enabled }` | session (system admin) |

### Portal Pages (HTML)

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/` | Marketing home page |
| `GET` | `/portal` | Main portal app |
| `GET` | `/portal/chat` | Chat interface |
| `GET` | `/portal/dashboard` | Dashboard |
| `GET` | `/portal/nodes` | Node management |
| `GET` | `/portal/coordinator-ops` | Coordinator operations |
| `GET` | `/portal/wallet` | Wallet |
| `GET` | `/portal/settings` | User settings |
| `GET` | `/portal/download` | Download page |
| `GET` | `/portal/reviews` | Code reviews |

### Miscellaneous

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/health` | Health check | none |
| `GET` | `/.well-known/apple-app-site-association` | iOS app association | none |

---

## Hosted API (portal, port 4310)

OpenAI- and Anthropic-compatible model endpoints served by the portal (`https://<your-portal>/v1`), for tools that cannot reach a local port and for machines without the desktop app. Requests run on the network through a coordinator and are billed to the key's account in cSats.

**Auth:** an `eck_` API key, sent as `Authorization: Bearer eck_...` (OpenAI clients, Claude Code's auth token) or `x-api-key: eck_...` (Anthropic SDKs). If both are present, `Authorization: Bearer` wins. Keys come from [API Keys](#api-keys) (signed-in users) or [Agent Signup](#agent-signup). An invalid or missing key gets `401`.

Requests carrying a browser `Origin` that is not the portal's own get `403 cross_site_request_forbidden` (the portal's CSRF check); server-side clients that send no `Origin` are unaffected.

### Model Endpoints

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/v1/models` | Models you can run: `auto` plus the network's models (OpenAI list shape, `data[].id`) | API key |
| `POST` | `/v1/chat/completions` | Chat completion, OpenAI format | API key |
| `POST` | `/v1/messages` | Chat completion, Anthropic Messages format | API key |
| `POST` | `/v1/messages/count_tokens` | Estimated input tokens for an Anthropic-format request (`{ input_tokens }`) | API key |

- **Models.** `model` may be left out (or `default`), which means `auto`; or `auto`, `network/<model>[@cpu|apple|gpu|gpu.dc]` (or a bare `<model>`, treated as `network/<model>`), `mine/<model>` (your own machines) or `reserved/<reservationId>/<model>` (a machine you reserved).
- **`auto`** runs a request on a reservation you hold (already paid) or your own machines (free) when one fits it. Otherwise the coordinator routes it across the network (best-fit routing, `src/swarm/coordinator/best-fit.ts`): it describes the job (type, a complexity score from 0 to 1 and the signals behind it, tools, context and reply length), scores every model and class available now on capability, expected latency (wait for a slot, prefill and decode from measured speed, RTT), price and reliability, keeps a conversation on the machine that holds its prompt while that is faster than re-reading it elsewhere, and prefers the chosen machine for a moment before any eligible one may take it. Best fit never places a call on the requester's own machines (that would bill you to pay yourself, less the fee); run on them for free with `mine/<model>`. When the best fit is on another coordinator the portal sends the request there. With an older coordinator the portal plans on its side as before (the cheapest place that fits). The final piece's `edgecoder.where` says "routed to <model> on <class> because <reason>", and the usage page shows the same line.
- **Default model per client.** Every client leaves the model to the network (`auto`, best-fit routing on the coordinator) unless the user pins one. A pick of a model, a class, your machines or a reservation stays pinned and skips routing; "This computer" stays on this computer; frontier models (`frontier/...`, your own key) are never `auto` and never reach the network.

  | Client | Nothing pinned | Network leg |
  |---|---|---|
  | Hosted `/v1/chat/completions` and `/v1/messages` | no `model`, `default` or `auto` → `auto` | a reservation or your machines when one fits (free), else coordinator best fit |
  | Local provider `localhost:4304/v1` (the app) | no `model`, `default` or `auto` → Auto; `edgecoder-local` pins this computer | free places first, then coordinator best fit |
  | Portal chat | Auto → network best fit | when the network can't take it (no cSats, nothing fits) the coordinator's own chat answers, free |
  | App chat and Code view (ComputePicker) | "Auto · This computer only" (local, free) | the "Auto" row: free places first, then coordinator best fit |
  | `edgecoder code` and IDE sessions | `auto` | free places first, then coordinator best fit (hosted `auto` without an enrolled agent) |
  | Bits | Auto (Local first is a choice) | agent steps want a 14B or larger model: free places that have one first, else coordinator best fit (sent as job `agentic`), within the bit's budget left (the UTC day's, and the run's: a quarter of the day, at least 25 cSats; sent as the `maxCSats` ceiling); "This computer only" and "My machines only" never use the network. "Network only" uses the network alone, except when the network can't be reached: then the call runs on this computer's models, or else over Bluetooth on a nearby device the user allowed (sealed, free), and the next call tries the network again |
  | Tentacle helpers | `auto` | low-complexity pieces on this computer's model first when one can take them (tools, size, context; free), then coordinator best fit; medium and harder pieces and every retry go to best fit |

  These calls are what fill Settings → Network → "Routing decisions" (kept across restarts for `NETWORK_HISTORY_DAYS`).
- **Routing hints** (optional, for `auto`): an `edgecoder` object in the request body, or headers. `job` (`x-edgecoder-job`): `chat`, `code_edit`, `code_review`, `tests`, `refactor`, `summarize`, `extract`, `classify`, `long_context` or `agentic`; `quality` (`x-edgecoder-quality`): `fast`, `balanced` or `best`; `maxCSats` (`x-edgecoder-max-csats`): price ceiling for the call (any model: the reply is capped at what the ceiling pays for, and a ceiling below the prompt plus a short reply is refused with `409 price_ceiling_too_low`, reason `price`, `neededCSats`, before anything is charged); `latency` (`x-edgecoder-latency`): `interactive` or `batch`; `needsTools` (`x-edgecoder-needs-tools`); `minContext` (`x-edgecoder-min-context`, tokens); `minParamsB` (`x-edgecoder-min-params-b`): the smallest model the call may run on, in billions of parameters, a hard floor (best fit takes a cloud model when nothing else on the network is that big, else answers `no_route_fits` with reason `size`); `complexity` (`x-edgecoder-complexity`): 0 to 1 or `low`, `medium`, `high`, `very_high` (it cannot take a clearly complex request, such as an agent loop several steps in or a change across many files, below 0.55). The session for affinity is `x-session-id`, else the OpenAI `user` field (Anthropic `metadata.user_id`), else a hash of the conversation's first turns. Without hints the job is inferred: tools mean an agent turn, then cues in the last user turn and the system prompt, then the prompt's size.
- **Streaming.** Set `"stream": true` for server-sent events in the client's format (OpenAI `data:` chunks ending in `data: [DONE]`, or Anthropic `message_*` events). Without it, the whole reply is returned at once.
- **Cost.** Responses include `edgecoder: { cSatsSpent, where }` (in the final chunk / `message_delta` event when streaming).
- **Errors** use each API's error shape (OpenAI `{ error: { message, type, code } }`, Anthropic `{ type: "error", error: { type, message } }`). `400` for a missing `messages` array or an unrecognized model name (a missing model is `auto`); `401` invalid key; `402` not enough cSats for the request (Anthropic type `billing_error`; top up and retry); `404` no machine has the model (or `auto` found no model that fits); `503` no capacity: every machine that runs the model is busy and none started the call within the coordinator's claim bound (`INFERENCE_CLAIM_TIMEOUT_MS`, 45 s by default); nothing is charged and the response carries `Retry-After` (OpenAI type `no_capacity`, Anthropic type `overloaded_error`); `502` network failure; `504` when the network does not finish within 6 minutes. A streamed call that has no first piece after 15 s starts the event stream and sends SSE comments (`: keepalive`) while it waits, so proxies in front do not cut it; errors after the stream has started (including no capacity) arrive as an error event in the stream. On the hosted endpoint, a non-streamed call (`stream: false`) still running after 20 s commits `200 application/json` and sends a space every 15 s until the reply is ready (JSON allows leading whitespace; Cloudflare in front cuts a response with no first byte after 100 s with a 524). An error after that point is the same error object as the body, with status 200 and no `Retry-After`: read `error` (OpenAI) or `type: "error"` (Anthropic) in the body. Tune with `PORTAL_NONSTREAM_KEEPALIVE_AFTER_MS` (`0` = off) and `PORTAL_NONSTREAM_KEEPALIVE_MS`.
- Request bodies may be up to 16 MB.

### Account Endpoints

The account behind the key, for AI agents and scripts. A caller can only reach its own key's account. Coordinator failures are relayed with the coordinator's status, or `502 coordinator_unreachable`.

| Method | Path | Description | Auth |
|--------|------|-------------|------|
| `GET` | `/v1/account` | Balance: `{ accountId, cSats, earnedSats, recent, usage: { days: 30, totals, recent } }` | API key |
| `GET` | `/v1/account/usage` | Usage by day and model; query `days` (1 to 90, default 30) | API key |
| `POST` | `/v1/account/topup` | Lightning top-up invoice: body `{ "amountSats" }` (whole sats, 100 to 1,000,000; `400 invalid_amount` otherwise). Returns `{ intentId, invoice, amountSats, cSats, feeSats, network, expiresInSeconds }`. Rate limited to 10 per minute per client IP. | API key |
| `GET` | `/v1/account/topup/:intentId` | Whether a top-up was paid and credited | API key |
| `GET` | `/v1/account/reservations` | Your reservations and what can be reserved now per class | API key |
| `POST` | `/v1/account/reservations` | Reserve a machine: body `{ "computeClass": "cpu" \| "apple" \| "gpu" \| "gpu.dc", "minutes": 5..1440, "model"? }` (`400 invalid_reservation` otherwise) | API key |
| `POST` | `/v1/account/reservations/cancel` | Cancel a reservation: body `{ "reservationId" }` (`400 reservation_required` if missing); unused time is refunded | API key |

Pay the top-up invoice from any Lightning wallet; the account is credited when the coordinator's node sees the payment.
