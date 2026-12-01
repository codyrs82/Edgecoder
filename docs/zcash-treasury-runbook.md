# Zcash treasury runbook

Zcash plans and top-ups (docs/plans-design.md, "Built: step 4") take shielded ZEC. Host payouts
stay in sats, so the treasury converts the ZEC it receives to BTC, by hand and in batches. This page
covers the receiving node, the keys, going live, and the conversion.

## Keys

| Key | Where | Can |
|---|---|---|
| Seed phrase / unified spending key | Offline with the owner only (hardware wallet or paper, like the registry cold key) | spend |
| Unified full viewing key (UFVK, `uview1…`) | Zallet on the `edgecoder-zcash` Fly app | see payments, derive addresses |
| `ZCASH_WALLET_TOKEN` | Fly secrets on `edgecoder-zcash` and on the seeds | call the wallet service |

The spending key and seed never go on the Fly app, its secrets, its volume, a seed, CI, or a chat.
Anyone with the UFVK can see every payment received (not spend it): keep it private too.

## Set up the receiving node (once)

1. On an offline machine, create the treasury wallet (for example Zashi or zcash-devtool with a
   hardware-backed seed) and export its **unified full viewing key** for account 0.
2. Create the app and volume (no public IP):
   ```
   fly apps create edgecoder-zcash
   fly volumes create zcash_data --app edgecoder-zcash --region ord --size 500
   fly secrets set --app edgecoder-zcash ZCASH_WALLET_TOKEN=$(openssl rand -hex 32) ZCASH_WALLET_RPC_PASSWORD=$(openssl rand -hex 24)
   ```
3. Pin the images in `deploy/zcash/Dockerfile` (build args): `ZEBRA_IMAGE` by digest,
   `ZALLET_TAG` and its `ZALLET_COMMIT`. Deploy: `fly deploy --config deploy/fly/fly.zcash.toml --remote-only`.
4. Wait for zebrad to sync (a day or more on performance-4x). `fly logs` shows the height;
   `GET /v1/status` on the wallet service says `synced: true` when it is done.
5. Import the viewing key in Zallet over `fly ssh console` (the UFVK only, with the wallet's birthday
   height so the scan starts there), note the account id it prints, and set it:
   `fly secrets set --app edgecoder-zcash ZCASH_WALLET_ACCOUNT=<id>` (or edit `[env]`).
6. Check that the address the wallet service derives belongs to the treasury wallet: create one
   (`POST /v1/addresses` with a test label), and confirm the offline wallet shows the same address
   for the same diversifier index, or send a tiny payment to it and see it arrive in both.

### Before go-live

- Zallet's RPC must answer the three calls the wallet service makes, for an account that has only a
  viewing key: `z_getaddressforaccount(account, ["orchard"], index)`, `z_listreceivedbyaddress(address, 0)`
  (with `amountZat`, `actionindex`/`outindex`, `confirmations`, `blocktime`) and `getblockchaininfo`.
  Check this against the pinned release; the entrypoint's `zallet.toml` too.
- Test on testnet first: `ZCASH_NETWORK=test` on the app, `ZCASH_PAYMENTS_ENABLED=on` on a test
  portal and seed, a plan and a top-up paid from a testnet wallet, under-, over- and late payment.

## Go live

1. Seeds (`fly secrets set` on each seed app): `ZCASH_WALLET_URL=http://edgecoder-zcash.internal:4320`,
   `ZCASH_WALLET_TOKEN=<the same token>`, `ZCASH_PAYMENTS_ENABLED=on`.
2. Portal: `ZCASH_PAYMENTS_ENABLED=on`. Zcash shows up on the Plans page and as Fund with Zcash.
3. Watch `zcash_invoice_created`, `zcash_payment_credited`, `zcash_settle_failed` in the seed logs.

To stop taking Zcash: `ZCASH_PAYMENTS_ENABLED=off` on the portal (and the seeds). Open invoices are
no longer watched by the portal; turn it back on to credit them (the seeds' fixed ids make that safe).

## Costs (estimate, Fly ord, December 2026)

| Item | Size | Per month |
|---|---|---|
| Volume | 500 GB (the zebrad mainnet state is about 300 GB and grows; Zallet's wallet is small) | about $75 |
| VM while syncing | performance-4x, 16 GB | about $170 (a few days) |
| VM after sync | shared-cpu-4x, 8 GB (`fly scale vm shared-cpu-4x --memory 8192`) | about $45 |

Steady state about $120 a month. Sync time is the main delay before go-live.

## Converting ZEC to BTC (manual, batched)

The ledger credits cSats at the quote's USD value in sats, so the treasury holds the ZEC/BTC price
risk from payment to conversion. Keep it short.

1. **When**: weekly, or sooner when the received ZEC is worth more than $1,000.
2. **How much**: the total from the seeds' payment intents since the last batch:
   ```sql
   SELECT count(*), sum(amount_sats) AS sats_credited, min(created_at_ms), max(created_at_ms)
   FROM payment_intents WHERE wallet_type = 'zcash' AND created_at_ms > <last batch end ms>;
   ```
   and the ZEC balance shown by the offline wallet (the two should match at the quotes' prices).
3. **Convert**: from the offline wallet, send the ZEC to the exchange you use (shielded withdrawal
   support differs by exchange: use one that accepts a deposit from a shielded address), sell for
   BTC, and withdraw the BTC to the treasury Lightning node's on-chain wallet (or open/loop into
   channels as the LND runbook says).
4. **Record** in the treasury log (date, ZEC sold, BTC received, rate, fee, sats credited for that
   period): the difference between sats credited and BTC received is the treasury's ZEC/BTC gain or loss.
5. Keep a small ZEC float only if a refund case ever needs it (there are no ZEC refunds today).

## Troubleshooting

- **A payment isn't credited**: `POST /account/zcash/settle` (portal does it every minute) returns
  the status. `confirming` with low confirmations: wait (10 needed). `partial`: less than 99% of the
  quote arrived; it is credited as bought cSats once the quote expires. `zcash_wallet_unavailable`:
  the wallet service or Zallet is down (`fly status --app edgecoder-zcash`).
- **The node fell behind**: notes show up once zebrad catches up; nothing is lost. A note first seen
  after its quote expired is credited at the lower of the quote and the price then.
- **A reorg deeper than 10 blocks**: not handled automatically (as for Bitcoin deposits); compare the
  credited intents with the wallet and correct by hand.
