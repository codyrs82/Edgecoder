# BLE Local Mesh

EdgeCoder agents on nearby devices form a Bluetooth Low Energy mesh when internet connectivity drops. This allows task routing, credit tracking, and model discovery to continue offline.

## How It Works

When an agent fails 3 consecutive heartbeats (45 seconds), it enters offline mode:

1. BLE scanning activates — discovers nearby EdgeCoder devices
2. Each device advertises capabilities via BLE GATT characteristics
3. The cost-based router selects the best peer for each task
4. Credit transactions are recorded in an offline ledger
5. When connectivity returns, the offline ledger syncs to the coordinator

## BLE GATT Service Profile

EdgeCoder uses a custom BLE service with these characteristics:

| Characteristic | UUID Suffix | Purpose |
|---|---|---|
| Peer Identity | `0002` | Agent ID, mesh token hash, `sealKey` (X25519 public key for sealed requests) |
| Capabilities | `0003` | Model, param size, memory, battery, load, device type |
| Task Request | `0004` | Chunked task payload (prompt, language, context) |
| Task Response | `0005` | Chunked result (generated code, output, CPU seconds) |
| Ledger Sync | `0006` | Credit transaction batch |

Service UUID: `E0D6EC00-0001-4C3A-9B5E-00ED6EC0DE00`

The mesh token hash in the identity characteristic is public: it tells peers which mesh a node belongs to, and it is not a credential. A provider admits a plain task request only when it carries `requesterIssuedAtMs` and `requesterProof`, an HMAC-SHA256 keyed with the mesh token itself over the request id, requester id, task hash and issue time (`src/mesh/ble/ble-request-guard.ts`). Proofs older or newer than two minutes are refused, each proof is accepted once, and per-requester and global rate limits apply. Task responses are capped at 1 MiB. A Mac also admits sealed requests from devices its user allowed, without the mesh token (below).

Payloads exceeding the 512-byte MTU are chunked with a 4-byte header (2-byte sequence number + 2-byte total count, big-endian).

## Sealed requests (Network only failover for bits)

When a bit on **Network only** can't reach the network and this computer can't run the call either
(no local model, Ollama not running, or the local run failed), the desktop app sends the call over
Bluetooth to a nearby device the user allowed, before falling back to the bit's own retry. Source:
`src/inference-api/bluetooth-failover.ts`, `src/mesh/ble/ble-seal.ts`,
`src/mesh/ble/ble-offline-consent.ts`, `src/mesh/ble/ble-sealed-responder.ts`.

- **Seal key.** Each device derives a static X25519 seal key from its agent signing key (HKDF), so it
  stays the same across restarts, and publishes the public half as `sealKey` in the identity
  characteristic.
- **Allowing a device.** Desktop **Settings → General → Use my nearby devices over Bluetooth when
  offline** (on by default, no device allowed until the user adds one) lists nearby devices. **Allow**
  pins `{ agentId, name, sealKey }` in `~/.edgecoder/ble-offline.json` (`EDGECODER_BLE_OFFLINE_FILE`
  overrides the path). A device without a seal key (an older version) can't be allowed.
- **Pairing code** (`src/mesh/ble/ble-pair.ts`, Swift `BLEPair`). Allow first runs two sealed
  requests, so each step is bound to both seal keys. B commits to a fresh 16-byte `Nb`
  (`cb = SHA-256("edgecoder-ble-pair-commit-v1" || pkB || pkA || Nb)`), A sends a fresh `Na`, and B
  reveals `Nb`. A checks `cb` and aborts if it doesn't match. The code is
  `uint32_be(SHA-256("edgecoder-ble-pair-v2" || k1 || k2 || Na || Nb)[0..4]) mod 1e6`, where k1 and
  k2 are the two keys sorted. Both screens show it, and each user allows the other device on their
  own screen, which saves the key the exchange proved. An impostor gets one 1-in-a-million guess per
  attempt. Limits: 60 s per pairing, 3 a minute per device, 4 open at once, and pair ids are never
  reused. A device advertises `pair: 2` in its identity when it supports this. Without it, the device
  can't be allowed until it updates. Vectors: `tests/security/fixtures/ble-pair-code-vectors.json`.
- **Sealing** (`edgecoder-ble-seal/v1`): an ephemeral key plus the requester's seal key against the
  pinned responder key, HKDF-SHA256 to a request key and a reply key, AES-256-GCM with the request
  id and requester id as associated data. Only the pinned device can open the request, and only a
  reply sealed with the matching reply key is used, so a plain-text reply is never taken as an
  answer. A device advertising a different key is skipped (logged once) and nothing is sent.
- **Mac responders** admit a sealed request without `MESH_AUTH_TOKEN` when the sender's seal key is
  the one this Mac's user pinned for that agent id, so two Macs must each allow the other. Plain
  requests still need the mesh token. Requests older than 2 minutes and replays are refused; the
  usual size and rate limits apply.
- **No charge.** Sealed requests make no credit record (`cSatsSpent` 0).
- **Limits.** Text only (one prompt in, text out; no tool calls). Prompts up to 15 KB for phones and
  60 KB for Macs. The agent scans only while it is disconnected from the coordinator.
- **iPhone.** The iOS side ships in the next iOS build. iOS 1.0.3 publishes no seal key, so a Mac
  skips it and never sends it plain text. A hosting iPhone answers only sealed requests from devices
  its user allowed; a plain request is refused (`not_allowed`).
- **Local routes.** The agent's forwarder serves `GET /forward/ble/nearby` (every nearby device,
  marked whether it is allowed), `GET /forward/ble/peers` (allowed ones) and `POST /forward/ble/run`
  (`{ agentId, prompt }`, prompt up to 64 KiB; `403 not_allowed` or `key_mismatch` before anything is
  sent). They work while the agent is unregistered and need the forwarder's token. The desktop app
  reads and saves the setting through the IDE provider: `GET`/`POST /v1/ide/bluetooth/offline` and
  `GET /v1/ide/bluetooth/nearby`.

## Cost-Based Routing

The router scores each peer and selects the lowest-cost option:

```
cost = modelPreferencePenalty + loadPenalty + batteryPenalty + signalPenalty
```

| Factor | Formula | Notes |
|---|---|---|
| Model preference | `max(0, (7 - paramSize) * 8)` | Larger models preferred, never rejected |
| Load | `currentLoad * 20` | Busy peers cost more |
| Battery (phones) | `(100 - batteryPct) * 0.5` | Low-battery phones deprioritized |
| Signal | `min(30, max(0, (-RSSI - 30) * 0.5))` | Weak signal penalized |

Peers with cost >= 200 are skipped. Stale peers (>60s since last seen) are evicted.

## Model Quality Multiplier

Credit earnings scale with model capability:

| Model Size | Multiplier |
|---|---|
| 7B+ | 1.0x |
| 3B-7B | 0.7x |
| 1.5B-3B | 0.5x |
| < 1.5B | 0.3x |

## Offline Credit Ledger

Every completed task generates a dual-signed credit transaction:

- Requester signs before sending the task
- Provider counter-signs after returning results
- Transaction includes: task hash, CPU seconds, credit amount, timestamps

Transactions persist to device storage (UserDefaults on iOS, in-memory on Node.js).

### Batch Sync

When connectivity returns, the agent sends all pending transactions to `POST /credits/ble-sync`. The coordinator deduplicates by `txId` and records them in the ordering chain.

## Integration Points

- **iOS**: `BLEMeshManager.swift` uses CoreBluetooth (CBCentralManager + CBPeripheralManager)
- **Node.js**: `ble-mesh-manager.ts` uses `@abandonware/noble` (scanning) and `@abandonware/bleno` (advertising)
- **Coordinator**: `POST /credits/ble-sync` ingests offline transactions
