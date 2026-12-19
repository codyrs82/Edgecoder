# Credits, Pricing, and Issuance

A summary of how compute is priced and paid for. The canonical, current model, with every formula,
its source file and worked examples, is
[docs/economy-math.md](https://github.com/codyrs82/Edgecoder/blob/main/docs/economy-math.md); if
this page and that one disagree, that one is right.

## Units

| Unit | What it is |
|---|---|
| **cSat** | Prepaid compute balance. **1 cSat = 1 sat.** Bought with sats, spent on model calls, jobs and reservations, earned by running them. The code still calls ledger rows "credits". |
| **sat** | Bitcoin: paid in over Lightning for cSats, paid out to hosts. |
| **credit** (order book) | A unit of work: one server-measured second on a compute class's base tier. Its price is quoted in msat per credit. |
| **token** | Issuance accounting unit from the daily pool. Recorded, not credited or paid out. |

## Who pays and who earns

- Buying cSats is free (`COORDINATOR_FEE_BPS` = 0): 1 sat buys 1 cSat.
- On every compute payment (model call, job, reservation) the host gets **95 %** and EdgeCoder keeps
  **5 %** as the network fee (`NETWORK_FEE_BPS`, default 500).
- Work on your own machines is not charged.
- **Plan cSats and bought cSats.** A [plan](/guide/plans) grants plan cSats each month (the price in
  sats plus 5 %), spent before bought cSats and expiring after one more month; bought cSats never
  expire. Hosts are paid the same for either. Cloud workspace time is 0.4 cSats per vCPU-minute
  ([Code in the Cloud](/guide/cloud-code)).
- Earning for other people's work needs an approved host: hosting is by request
  (`HOST_APPROVAL_REQUIRED`, on by default; apply at `/host` on the portal).
- Earned sats are paid out over Lightning; on-chain funding and payouts are behind
  `ONCHAIN_ENABLED`. See [Settlement Lifecycle](/economy/settlement-lifecycle).

## Pricing

- **Model calls: per token, by model size.** A USD price per million input and output tokens for
  each model-size band, converted to sats at the live BTC price, with a power floor per compute
  class so a host never earns less than the electricity the seconds cost.
- **Cloud models: per token, at cost plus margin.** Models a cloud host serves through a hosted API
  (`glm-5.3`, `deepseek-v4.1-flash` on Fireworks; class `cloud`) are priced at the provider's USD
  price per million input, cached-input and output tokens times `1 + CLOUD_MARGIN_PCT` (default
  30 %), converted at the live BTC price, never below the provider's cost. A model that machines
  also run (`muse-glimmer-1.5:30b`, also on OpenRouter) has one price: the higher of its size band
  and cost plus margin. See
  [the cloud host doc](https://github.com/codyrs82/Edgecoder/blob/main/docs/cloud-host.md).
- **Code jobs and reservations: per second, by compute class.** Four classes (`cpu`, `apple`,
  `gpu`, `gpu.dc`), each with one reference price recalibrated daily from public BTC quotes and a
  per-class USD/hour reference. Faster tiers inside a class (for example `gpu.c24`, `gpu.dc80`) earn
  more credits per second, and a tier above the class base is paid only after the agent passes the
  coordinator's hardware verification.
- **Order book.** Agents post an ask per class, tasks carry a bid; a task is claimed only when the
  ask clears the bid, and it trades at the ask, clamped to a band around the class reference.

## Token issuance

The coordinator computes a daily token pool from network load and allocates it hourly by each
account's weighted contribution over the last 24 hours. Allocations are written to
`issuance_allocations` and shown on the portal dashboard, but **no code converts them into cSats or
any balance yet**. Issuance parameters are in [Issuance Parameters](/reference/issuance-economy-params).

## Ledger and integrity

- Every claim, result and earning is an append-only, hash-chained ledger record; `/ledger/verify`
  checks the chain.
- Bitcoin OP_RETURN anchoring of checkpoints is implemented but not enabled yet on EdgeCoder's
  coordinators, which run on Bitcoin mainnet. See [Bitcoin Anchoring](/economy/bitcoin-anchoring).

## BLE offline credits

When agents work over the BLE mesh (offline), each transaction is recorded locally with both
parties' signatures and synced to the coordinator via `POST /credits/ble-sync` on reconnection.
A BLE task is worth its CPU seconds (1 credit per second) times a model quality multiplier
(`src/credits/ble-tx-v3.ts`):

- 7B+ parameters: 1.0x
- 3B-7B: 0.7x
- 1.5B-3B: 0.5x
- < 1.5B: 0.3x

This multiplier applies only to BLE offline credits, not to network pricing.

## Related references

- [Economy math](https://github.com/codyrs82/Edgecoder/blob/main/docs/economy-math.md) (canonical)
- [Going to mainnet](https://github.com/codyrs82/Edgecoder/blob/main/docs/going-to-mainnet.md)
- [Public Mesh Operations](/operations/public-mesh-operations)
