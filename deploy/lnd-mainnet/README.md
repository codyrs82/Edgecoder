# Mainnet Lightning node (`edgecoder-lnd`)

The coordinators' own Lightning node on Fly: LND in the `edgecoder` org, next to `edgecoder-seed`
in Chicago (`ord`). It holds **real funds**. The keys stay with us: the wallet seed exists only on
paper, and the node runs on machines we control.

Its chain backend is chosen by `BITCOIND_MODE` in `fly.toml`:

- **bundled** (what `fly.toml` sets): this app's own pruned Bitcoin Core in the `bitcoind`
  machine (step 3). Moving the live node back to it from ocean-node is
  [Switching from ocean-node to the bundled node](#switching-from-ocean-node-to-the-bundled-node).
- **external** (used from 2026-11-16 until the switch; now the rollback only, and the
  entrypoint's default when the variable is unset): the owner's fully synced, unpruned node
  `ocean-node` in Azure, reached over the org's private network as a WireGuard peer. See
  [External Bitcoin node](#external-bitcoin-node-ocean-node-over-wireguard); to go back to it, see
  [Switch: rollback](#switch-rollback-back-to-ocean-node).

`fly.toml` keeps the `bitcoind` process group, its volume and its VM size in both modes. If the
group were removed, `fly deploy` would destroy that machine. Deploys that change lnd only run
`fly deploy --process-groups lnd`, which leaves the bitcoind machine (and any sync-time size
set on it with `fly machine update`) alone.

This sets up and funds the node only. The coordinators keep using the regtest node
(`deploy/lnd-test`) until the mainnet switch in [docs/going-to-mainnet.md](../../docs/going-to-mainnet.md),
which is where they are pointed at this one (step 8).

| Machine | Mode | Size | Volume | Reachable on |
| --- | --- | --- | --- | --- |
| `lnd` | both | shared-cpu-2x, 2 GB (shared-cpu-1x, 1 GB proposed for external mode) | `lnddata`, 10 GB, 30-day snapshots | REST/gRPC: private network only. P2P 9735: public |
| `bitcoind` | bundled (may be stopped, and kept, in external) | shared-cpu-4x, 4 GB (performance-4x, 8 GB while syncing) | `btcdata`, 80 GB | private network only |

Cost at Fly's list prices (Chicago is 1.25× Ashburn), external mode: about $14/month for the lnd
machine (about $7 at the proposed smaller size), $2/month for the dedicated IPv4 and $1.50/month
for `lnddata`, plus about $12/month while the stopped machine's `btcdata` volume is kept (a stopped
machine's CPU and memory are not billed). Bundled mode adds
the bitcoind machine: about $28/month at shared-cpu-4x, about $155/month at performance-4x.

All commands run from the repo root with `flyctl` signed in to the `edgecoder` org.

## 1. Create the app and its addresses

```bash
fly apps create edgecoder-lnd --org edgecoder
fly ips allocate-v4 -a edgecoder-lnd     # dedicated IPv4, $2/month: lets peers open channels to us
fly ips allocate-v6 -a edgecoder-lnd
fly ips list -a edgecoder-lnd            # put the v4 address in fly.toml as LND_EXTERNAL_IP
```

## 2. Secrets

Two random values. The wallet password is also written to `~/.config/edgecoder/lnd-wallet-pass`
(mode 600): it is needed in step 4 and for any restore, and Fly will not show it again. Move it
into the password manager, then delete the file.

```bash
umask 077; mkdir -p ~/.config/edgecoder
openssl rand -base64 32 | tr -d '\n' > ~/.config/edgecoder/lnd-wallet-pass   # move into the password manager, then delete
fly secrets set -a edgecoder-lnd --stage BTC_RPC_PASS="$(openssl rand -hex 32)" \
  LND_WALLET_PASS="$(cat ~/.config/edgecoder/lnd-wallet-pass)"
```

## 3. Deploy and sync the chain

For a new app. `fly.toml` already sets `BITCOIND_MODE = "bundled"`. LND waits (and logs
`waiting for bundled bitcoind to sync`) until the bitcoind machine has finished its initial
sync, so step 4 comes after that:

```bash
cd deploy/lnd-mainnet && fly deploy && cd -
# Initial sync on a bigger VM with a bigger cache (hours to a day or two). This changes the
# running machine only; the next deploy puts fly.toml's size and cache back.
B=$(fly machines list -a edgecoder-lnd --json | jq -r '.[] | select(.config.metadata.fly_process_group=="bitcoind") | .id')
fly machine update "$B" -a edgecoder-lnd --vm-size performance-4x --vm-memory 8192 --env BITCOIN_DBCACHE_MB=6000 --yes
fly ssh console -a edgecoder-lnd --machine "$B" -C "bitcoin-cli -conf=/tmp/bitcoin.conf -datadir=/data getblockchaininfo"
#   wait for "initialblockdownload": false, then back to the steady size:
fly machine update "$B" -a edgecoder-lnd --vm-size shared-cpu-4x --vm-memory 4096 --env BITCOIN_DBCACHE_MB=2000 --yes
```

## External Bitcoin node (ocean-node over WireGuard)

> **Historical / rollback only.** This is how LND ran from 2026-11-16 until the switch back to
> the bundled node ([Switching from ocean-node to the bundled node](#switching-from-ocean-node-to-the-bundled-node)).
> Use it now only to roll back, with the steps in
> [Switch: rollback](#switch-rollback-back-to-ocean-node). In a rollback, **do not stop the
> bitcoind machine**: it keeps syncing and is the way back.

In external mode, LND uses `ocean-node` (Bitcoin Core in Azure, fully synced, unpruned) as its backend. `ocean-node`
is a WireGuard peer of the `edgecoder` org (peer `ocean-node-lnd`), so it has an `fdaa:` address on
Fly's private network (6PN) that the lnd machine can reach; nothing about it is public:

| | |
| --- | --- |
| RPC | `[fdaa:ec:ae3e:a7b:9016:7eba:d6ac:1b02]:8332` |
| ZMQ rawblock | `tcp://ocean-node-lnd._peer.internal:28332` |
| ZMQ rawtx | `tcp://ocean-node-lnd._peer.internal:28333` |

ZMQ uses the peer's 6PN DNS name (it resolves to the address above) because LND v0.21.8's ZMQ
client cannot parse a bracketed IPv6 URL: it exits with `dial tcp: address [fdaa:... missing ']' in address`.

If it is unpruned, LND needs none of the pruned-node settings (`routing.assumechanvalid` and the
like) and does not fetch old blocks from peers; the entrypoint warns if it is pruned.

What the entrypoint does in external mode (`entrypoint.sh lnd`): it starts no bitcoind; it waits
until `ocean-node` answers `getblockchaininfo` with the RPC user **and** the user's whitelist
allows every method LND calls (logging `waiting for ocean-node RPC at [fdaa:...]:8332 (...)` and
why: unreachable, 401, 403, or the list of blocked methods), refuses
to start if the node is not on mainnet, warns if ZMQ is unreachable or the node is pruned; then
it writes all `bitcoind.*` settings (rpchost, rpcuser, rpcpass, zmqpubrawblock, zmqpubrawtx,
estimatemode) to `/tmp/lnd.conf` (rootfs, not the volume; the credentials never go on a command
line or into the logs) and starts LND. The wallet unlocks from `LND_WALLET_PASS` as before.

### Prerequisites

- The WireGuard peer for `ocean-node` is up in the `edgecoder` org, and you have its 6PN
  address (`fdaa:...`) or name (`<peer name>._peer.internal`).
- On `ocean-node`, Bitcoin Core binds RPC `8332` and ZMQ `28332` (rawblock) and `28333` (rawtx)
  on that address, with `rpcallowip` covering the lnd machine's 6PN address (`fdaa::/16` or
  narrower), and `zmqpubrawblock=tcp://[fdaa:...]:28332`, `zmqpubrawtx=tcp://[fdaa:...]:28333`.
- The limited RPC user `lnd-edgecoder` exists (`rpcauth`) with an `rpcwhitelist` that covers what
  LND v0.21.8 calls (read from its source and its btcwallet/btcd dependencies):
  `getblockchaininfo,getbestblockhash,getblockcount,getblockhash,getblockheader,getblock,getnetworkinfo,estimatesmartfee,getrawtransaction,gettxout,getmempoolentry,getrawmempool,sendrawtransaction,testmempoolaccept,getzmqnotifications`
  **plus** `getinfo,getdeploymentinfo,getmempoolinfo,gettxspendingprevout,uptime` (20 methods; `getpeerinfo` stays blocked):

  | Method | Why LND needs it | If blocked |
  | --- | --- | --- |
  | `getinfo` | rpcclient detects the backend version by asking `getinfo` first; Core removed it in 0.16, so an allowed `getinfo` answers "method not found" and the client falls back to `getnetworkinfo` | a 403 is not "method not found": `getblockchaininfo`, `sendrawtransaction`, `testmempoolaccept` and `gettxspendingprevout` all fail inside LND |
  | `getdeploymentinfo` | startup taproot check (Core 23+ dropped `softforks` from `getblockchaininfo`) | LND exits: "node backend does not support taproot" |
  | `getmempoolinfo` | fee estimator's minimum mempool fee, at startup and then periodically | LND exits at startup |
  | `uptime` | chain-backend health check | external mode runs LND with `--healthcheck.chainbackend.attempts=0`, so the check (which also calls `getpeerinfo`) never runs; `uptime` is whitelisted anyway |
  | `gettxspendingprevout` | mempool spend lookups (sweeper, contract resolution) on Core 24+ | silently "not found"; no local fallback |

  `getinfo` and `uptime` reveal nothing. `getpeerinfo` is deliberately **not** whitelisted: it would
  show ocean-node's peer addresses to this user. With the health check off, LND's only other use of it
  is the fee-filter manager, which logs the 403 and keeps going. `submitpackage` is only needed for the optional `lncli wallet` package-submit command.
  Changing the whitelist needs a bitcoind restart on `ocean-node`. Until it allows all of these,
  the entrypoint waits (it does not start LND) and logs the blocked methods; `check-backend.sh`
  probes each one (harmlessly) too.
- Its credentials are staged on this app (names only shown by `fly secrets list`):
  `fly secrets set -a edgecoder-lnd --stage BITCOIND_RPC_USER=lnd-edgecoder BITCOIND_RPC_PASS=...`
  (typed by whoever holds the password, not pasted into a chat). `LND_WALLET_PASS` stays as is;
  `BTC_RPC_PASS` must stay: the bitcoind machine and bundled mode use it.
- `BITCOIND_HOST` in `fly.toml` is ocean-node's 6PN address (the entrypoint refuses a
  `REPLACE...` placeholder and adds the IPv6 brackets). `BITCOIND_RPC_PORT` is `8332`;
  `BITCOIND_ZMQ_BLOCK` / `BITCOIND_ZMQ_TX` are set to the `28332` / `28333` URLs (without them they
  default to `tcp://[BITCOIND_HOST]:28332` and `:28333`, which LND cannot dial for an IPv6 host, so
  set them to a DNS name such as `ocean-node-lnd._peer.internal`).

### Pre-flight

`check-backend.sh` runs itself inside the lnd machine over `fly ssh console` and checks DNS, the
RPC port, both ZMQ ports, and (once the secrets are deployed) `getblockchaininfo` and the
whitelist with the limited user. It never prints the credentials.

```bash
fly secrets list -a edgecoder-lnd                             # BITCOIND_RPC_USER, BITCOIND_RPC_PASS: Staged
deploy/lnd-mainnet/check-backend.sh --host fdaa:...           # before the deploy: ports only
```

### Deploy (the lnd machine only)

```bash
cd deploy/lnd-mainnet && fly deploy --process-groups lnd && cd -
```

Only the lnd machine gets the new image, the new env and the staged secrets. The `bitcoind`
machine is not updated. (In November 2026 that machine was then stopped, and later restarted to
sync for the switch back. During a rollback, leave it running.)

### Verify

```bash
fly logs -a edgecoder-lnd --no-tail | grep entrypoint
#   entrypoint: ocean-node RPC at [fdaa:...]:8332 is up: chain=main blocks=... initialblockdownload=false pruned=false
#   entrypoint: starting lnd with the external backend at [fdaa:...]:8332
deploy/lnd-mainnet/check-backend.sh                           # now also checks the RPC user: PASS
fly ssh console -a edgecoder-lnd --select                     # the lnd machine
lnc state          # NON_EXISTING until the wallet is created (step 4), then RPC_ACTIVE/SERVER_ACTIVE
lnc getinfo        # once the wallet exists: synced_to_chain: true, block_height = ocean-node's
```

Compare `block_height` with `bitcoin-cli getblockcount` on `ocean-node` (equal, or one behind
for a few seconds after a new block). `lnc getinfo` needs the wallet, so on a fresh node this
check comes right after step 4; before that, the entrypoint log and `check-backend.sh` show the
backend's height.

Then create the wallet (step 4) as before, by the owner, by hand.

### Back to bundled mode

Superseded: moving LND from ocean-node back to the bundled node is now
[Switching from ocean-node to the bundled node](#switching-from-ocean-node-to-the-bundled-node),
with its preconditions and the entrypoint's sync check.

### The `btcdata` volume

Historical: while LND ran in external mode the stopped bitcoind machine kept `btcdata`
(about $12/month) so that a return to the bundled node would not need a sync from scratch. Since
the switch it is that node's live volume; never delete it.

## Switching from ocean-node to the bundled node

From December 2026 the plan is to move LND off `ocean-node` (Azure) and back to this app's own
pruned Bitcoin Core, so the Azure node and its WireGuard peer can be shut down. The PR that sets
`BITCOIND_MODE = "bundled"` in `fly.toml` is merged and deployed only once the bundled node has
caught up.

What changes: in bundled mode the entrypoint points LND at `bitcoind.process.edgecoder-lnd.internal`
(RPC `:8332`, ZMQ rawblock `:28332`, rawtx `:28333`; a DNS name, so the ZMQ IPv6-bracket problem
above does not arise), with RPC user `edgecoder` and the `BTC_RPC_PASS` secret, which both
machines already have. That bitcoind binds RPC and ZMQ on `[::]` and allows RPC from `fdaa::/16`
only; nothing is public. It is a full RPC user (no whitelist), so LND's chain-backend health
check (`uptime`, `getpeerinfo`) stays on in this mode. The `BITCOIND_HOST`/`BITCOIND_ZMQ_*`/
`BITCOIND_RPC_*` settings are ignored and stay in place for the rollback.

A pruned backend works with LND (it has supported one since 0.15): when LND needs a block the
node has pruned (old channel funding blocks while validating the graph, or a rescan), it asks
bitcoind for its peers with `getpeerinfo` and fetches the block from them over P2P. That needs
outbound internet from the lnd machine, which it has. LND does not need `txindex`.
`estimatemode` stays `ECONOMICAL`. Keep the prune window (50,000 MB, several months of blocks)
well ahead of this node's oldest open channel and its wallet birthday, so normal operation never
reaches pruned blocks.

### Switch: preconditions

- The bundled node has finished its initial sync: `initialblockdownload` is `false` and
  `blocks` equals `headers`, within a few blocks of the public tip, and stays there for a day.
  `check-backend.sh --bundled` (run from the repo root; it runs itself on the lnd machine, using
  that machine's `BTC_RPC_PASS`) checks this from where LND will connect: DNS, RPC and ZMQ ports,
  mainnet, not in initial block download, and `blocks` within 2 of `headers`. It must print `PASS`.
- `estimatesmartfee 6` returns a `feerate` (a fresh node needs some blocks and mempool history
  before it can estimate; without it LND falls back to its default fee rate).
- Disk: at least 10 GB free on `/data` (see Risks).
- `BTC_RPC_PASS` shows `Deployed` in `fly secrets list -a edgecoder-lnd` (it does today).
- The lnd machine is healthy on `ocean-node` (`lnc getinfo`: `synced_to_chain: true`), and the
  newest `channel.backup` is off the node (`scb-watch` log, or `backup-scb.sh`).

```bash
unset FLY_API_TOKEN
B=$(fly machines list -a edgecoder-lnd --json | jq -r '.[] | select(.config.metadata.fly_process_group=="bitcoind") | .id')
fly ssh console -a edgecoder-lnd --machine "$B" -q \
  -C "bitcoin-cli -conf=/tmp/bitcoin.conf -datadir=/data getblockchaininfo" | jq '{blocks, headers, initialblockdownload, pruned, size_on_disk}'
fly ssh console -a edgecoder-lnd --machine "$B" -q -C "bitcoin-cli -conf=/tmp/bitcoin.conf -datadir=/data estimatesmartfee 6"
fly ssh console -a edgecoder-lnd --machine "$B" -q -C "df -h /data"
fly logs -a edgecoder-lnd --machine "$B" --no-tail | grep UpdateTip | tail -1     # progress=1.000000
fly secrets list -a edgecoder-lnd                                                  # names and status only
deploy/lnd-mainnet/check-backend.sh --bundled                                      # PASS
```

Compare `blocks` with a public explorer's height (or `bitcoin-cli getblockcount` on ocean-node).

### Switch: deploy (the lnd machine only)

```bash
unset FLY_API_TOKEN
cd deploy/lnd-mainnet && fly deploy --config fly.toml --process-groups lnd --remote-only --wait-timeout 600 && cd -
```

`--process-groups lnd` matters: a full deploy would also update the bitcoind machine to
`fly.toml`'s shared-cpu-4x, 4 GB and `BITCOIN_DBCACHE_MB=2000` and restart it. Move it to that
steady size only after the switch is verified, with step 3's `fly machine update` line. LND
restarts on the new backend and unlocks itself from `LND_WALLET_PASS`; channels drop for the
restart and reconnect.

If the bundled node is not synced when LND starts (this deploy too early, or any later restart
after the bitcoind machine was rebuilt or reindexed), the entrypoint does not start LND: it logs
`waiting for bundled bitcoind to sync before starting lnd: chain=main blocks=... headers=...`
every 30 s and starts LND once the node is out of initial block download and within
`BITCOIND_MAX_BEHIND` (2) blocks of its headers. It refuses a node that is not on mainnet. Channels
are offline while it waits, so if that will take long, roll back (below) instead of waiting.
`BITCOIND_ALLOW_UNSYNCED=1` on the lnd machine skips the check (emergency only).

### Switch: verify

```bash
L=2870645bd9de18        # the lnd machine
fly logs -a edgecoder-lnd --machine "$L" --no-tail | grep -iE 'bitcoind|chain backend|zmq' | tail
fly ssh console -a edgecoder-lnd --machine "$L" -q -C "lnc getinfo" | jq '{synced_to_chain, synced_to_graph, block_height, num_active_channels, num_inactive_channels}'
fly ssh console -a edgecoder-lnd --machine "$B" -q -C "bitcoin-cli -conf=/tmp/bitcoin.conf -datadir=/data getblockcount"
fly ssh console -a edgecoder-lnd --machine "$L" -q -C "lnc listchannels --active_only" | jq '.channels | length'
fly ssh console -a edgecoder-lnd --machine "$L" -q -C "lnc wtclient towers"   # active_session_candidate: true, sessions > 0
fly ssh console -a edgecoder-lnd --machine "$L" -q -C "lnc wtclient stats"
```

- `synced_to_chain: true`, and `block_height` equals the bundled node's `getblockcount` (or one
  behind for a few seconds after a new block). Check again after the next block to see ZMQ
  delivering it.
- Every channel that was active before is active again (`num_inactive_channels: 0`).
- The watchtower client still has its tower and a session; `wtclient stats` keeps counting
  backups after the next channel update.
- The coordinators' payouts and invoices work (seed logs, `/admin` reconciliation clean).

### Switch: rollback (back to ocean-node)

While ocean-node and its WireGuard peer still exist, rollback is a redeploy of the previous
(external) config: revert this PR on a branch, or set `BITCOIND_MODE = "external"` in
`fly.toml`, and

```bash
unset FLY_API_TOKEN
cd deploy/lnd-mainnet && fly deploy --config fly.toml --process-groups lnd --remote-only --wait-timeout 600 && cd -
```

For a quick revert without a build: `fly machine update 2870645bd9de18 -a edgecoder-lnd --env BITCOIND_MODE=external --yes`
(then make `fly.toml` match, so the next deploy does not switch back). The `BITCOIND_RPC_USER`/
`BITCOIND_RPC_PASS` secrets must still be set. Verify as in
[External Bitcoin node: Verify](#verify) (the external mode one).

### Switch: shutting down ocean-node (after N days)

Only after N days on the bundled node with no rollback (the owner picks N; at least 14 is
suggested), and with the owner's yes:

1. Shut down `ocean-node` in Azure (the owner, in the Azure portal).
2. Remove its WireGuard peer: `unset FLY_API_TOKEN; fly wireguard list edgecoder`, then
   `fly wireguard remove edgecoder ocean-node-lnd`.
3. Then, in a follow-up PR: remove the external-mode settings from `fly.toml`, and unset
   `BITCOIND_RPC_USER`/`BITCOIND_RPC_PASS` (`fly secrets unset -a edgecoder-lnd --stage ...`).

After that the rollback above no longer exists, and there is **no unpruned archive** left: the
bundled node keeps only about the last 50 GB of blocks (`prune=50000`). A full rescan from an
old wallet birthday, or restoring a node whose channels predate the prune window, then depends on
LND fetching those blocks from P2P peers, and rebuilding the bundled node means a new initial
sync (days).

### Switch: risks

- **Sync speed.** On 2026-12-22 the bundled node (performance-4x, 8 GB, `dbcache=6000`) was at
  height about 880,830 of 981,235 and processing a few blocks a minute, so catching up may take
  one to two weeks or more. Check the rate before planning the switch.
- **Memory.** At 8 GB with `dbcache=6000`, bitcoind's resident memory was about 6.4 GB with about
  1.5 GB free and the cache still filling: an OOM restart is possible (it resumes, but loses the
  unflushed cache). If it happens, set `BITCOIN_DBCACHE_MB=4500` on that machine. After the
  sync, fly.toml's steady state (shared-cpu-4x, 4 GB, `dbcache=2000`) has ample headroom.
  Never apply the 6000 cache to a 4 GB machine.
- **Disk.** The `btcdata` volume is 80 GB (79 GB usable). On 2026-12-22: 58 GB used, 17 GB free
  (blocks 44 GB, still growing to the 50,000 MB prune target; chainstate 14 GB). At the target
  that leaves roughly 10 to 15 GB, and the UTXO set grows over time. If free space drops below
  10 GB, extend the volume (`fly volumes extend <btcdata volume id> -s 100`, about $3/month
  more) rather than lowering the prune target.

## 4. Create the wallet (the operator, by hand)

Do this yourself in a terminal; do not paste any of it into a chat, a ticket or a file.

```bash
fly ssh console -a edgecoder-lnd --select     # pick the lnd machine
lnc create
#   password: the wallet password from step 2 (must match LND_WALLET_PASS exactly)
#   "Do you have an existing cipher seed?" n
#   passphrase: optional; if you set one, it is needed for every restore, store it apart from the seed
```

Write the 24 words on paper, twice, and keep the copies in two different places. Never photograph
them or type them into a computer. Anyone with the words (and passphrase) has the funds.

From then on the node unlocks itself on every restart from `LND_WALLET_PASS`. Check:

```bash
lnc getinfo        # synced_to_chain: true once the backend (ocean-node, or the bundled bitcoind) is caught up
lnc walletbalance
```

## 5. Fund it

Keep only what a few days of payouts need here (going-to-mainnet: "Hot wallet holds only what a
few days of payouts need"). Start small and grow it.

```bash
lnc newaddress p2tr        # send on-chain BTC here; wait for confirmations (lnc walletbalance)
```

## 6. Channels and liquidity

The coordinator needs both directions:

- **Outbound** (to pay agents): open channels from this node to two or three large, reliable
  nodes. `lnc openchannel --node_key <pubkey> --connect <host:9735> --local_amt <sats>`.
- **Inbound** (to receive buyers' payments): other nodes must open channels to us, or we buy
  inbound from a liquidity service (an LSP or a liquidity marketplace). The dedicated IPv4 and
  `LND_EXTERNAL_IP` let them connect.

Do this before step 8 if possible. Once the coordinators use this node, any payment it makes that
is not a coordinator payout (a loop-out, a liquidity purchase paid over Lightning) shows up in
reconciliation as `unknown_payments` and pauses payouts. If it has to happen later, pause payouts
first (`POST /admin/payouts/pause`), then resume after reviewing the reconciliation.

## 7. Back up channel state

The seed recovers on-chain funds. The static channel backup `channel.backup` (encrypted with the
seed, useless without it) lets a restored node ask its peers to force-close our channels and
return our balance. LND rewrites it at `/data/data/chain/bitcoin/mainnet/channel.backup` on every
channel open or close.

### Automatic channel backups

`scb-watch` (`scb-watch.sh`, started by the entrypoint beside lnd) hashes `channel.backup` every
60 s. On every change it:

1. keeps a timestamped copy in `/data/scb-history/channel-<UTC time>.backup`, the last 30
   (`SCB_HISTORY_KEEP`). This is on the node's own volume, so it covers mistakes, not loss of the
   app or the volume;
2. if the `SCB_S3_*` secrets are set, uploads it to an S3 bucket **outside this app** (Fly
   Tigris): `edgecoder-lnd/channel.backup` (always the latest) and
   `edgecoder-lnd/history/channel-<UTC time>.backup` (the same last 30; older remote copies are
   deleted). A failed upload is retried on the next poll. Requests are SigV4-signed by `curl`; the
   key goes to curl in a config file on the rootfs, never on a command line or into the logs.

Without the secrets it logs `scb-watch: no SCB_S3_* settings: keeping local history ... NOT
shipping off the node` once at start. Its log lines start with `scb-watch:` (`fly logs -a
edgecoder-lnd | grep scb-watch`).

**Turning on the off-node copy (owner, once).** Tigris is billed by Fly per use: storage
$0.02/GB-month, writes $0.005 per 1,000, with a monthly free allowance (5 GB, 10,000 writes) that
this stays far inside (a few KB, a handful of writes a month): **about $0/month**.

```bash
# A private bucket, not attached to an app (so nothing is redeployed yet). It prints the
# access key id and secret once: keep the terminal private.
fly storage create --org edgecoder --name edgecoder-lnd-scb
# Stage them on the node (typed by you; not into a chat):
fly secrets set -a edgecoder-lnd --stage SCB_S3_ENDPOINT=https://fly.storage.tigris.dev \
  SCB_S3_BUCKET=edgecoder-lnd-scb SCB_S3_ACCESS_KEY_ID=tid_... SCB_S3_SECRET_ACCESS_KEY=tsec_...
cd deploy/lnd-mainnet && fly deploy --process-groups lnd --remote-only --wait-timeout 600 --yes && cd -
fly logs -a edgecoder-lnd --no-tail | grep scb-watch    # "uploaded channel-... to s3 bucket edgecoder-lnd-scb"
```

Keep the copies on the owner's Mac too (`~/.config/edgecoder/lnd-backups/`, mode 600) with
`deploy/lnd-mainnet/backup-scb.sh`, which pulls the current file over `fly ssh` and keeps the last
30 there. Run it after any channel open or close, until the bucket is on.

### Restore (node lost)

You need the 24 words (and the passphrase, if one was set) and the newest `channel.backup`
(the bucket's `edgecoder-lnd/channel.backup`, or the newest file in `~/.config/edgecoder/lnd-backups/`).

**Never** restore while the old node may still be running with the same seed: two nodes
broadcasting with the same channel state can lose the channel balance (a restored SCB makes peers
force-close; an old node publishing old state is a breach). Stop or destroy the old machine first.

```bash
# 1. A fresh lnd machine with an empty volume (same app, or a rebuilt one per steps 1-2).
#    LND_WALLET_PASS must be the password you give `lnc create` below.
fly ssh console -a edgecoder-lnd --select     # the lnd machine; lnd waits for a wallet
lnc create
#   password: LND_WALLET_PASS
#   "Do you have an existing cipher seed?" y -> the 24 words, then the passphrase (or none)
#   recovery window: 2500 (or more for a heavily used wallet); lnd rescans for on-chain funds
lnc getinfo                                    # wait for synced_to_chain: true
# 2. Copy the backup onto the machine (from the Mac):
#    fly ssh sftp shell -a edgecoder-lnd  ->  put channel.backup /tmp/channel.backup
#    or: aws s3 cp s3://edgecoder-lnd-scb/edgecoder-lnd/channel.backup . --endpoint-url https://fly.storage.tigris.dev
lnc restorechanbackup --multi_file /tmp/channel.backup
lnc pendingchannels                            # waiting_close_channels: the peers force-close
```

Each peer (ACINQ) force-closes; our balance comes back on-chain after the peer's close confirms
(no CSV delay on our side for a peer-initiated force close). Re-add the watchtower
(`lnc wtclient add`, below): the client's tower list lives on the lost volume. Rehearse this once
on regtest (`deploy/lnd-test`), as the mainnet checklist asks.

## Watchtower

The node runs LND's watchtower client (`--wtclient.active`). After each channel update it sends
an encrypted justice transaction to its towers. If **our node is offline** and a peer broadcasts
an old (revoked) channel state, a tower broadcasts the justice transaction and sweeps the whole
channel to us. It does nothing while our node is online (lnd catches the breach itself). With
ACINQ as the only peer the risk is low, but not zero: a bug or a compromised peer during a long
outage of this machine or of ocean-node.

`--wtclient.active` with no tower does nothing. Status:

```bash
fly ssh console -a edgecoder-lnd --machine 2870645bd9de18 -q -C "lnc wtclient towers"
fly ssh console -a edgecoder-lnd --machine 2870645bd9de18 -q -C "lnc wtclient stats"
```

### Which towers

- **Public towers**: the known altruist LND towers (the LN+ list, the openoms list) are almost all
  Tor-only, and this node has no Tor; the few clearnet entries are personal nodes with no
  operator we can verify or hold to anything. None is added.
- **Our own tower (recommended)**: `tower/`, a second minimal LND in watchtower server mode in
  its own app `edgecoder-lnd-tower` in `iad` (the node is in `ord`), with its own volume and its
  own chain view (neutrino, public Bitcoin peers, not ocean-node), reached over Fly's private
  network only. It holds no funds (altruist tower: justice transactions pay our address) and
  needs no seed (`--noseedbackup`; its key only identifies it). shared-cpu-1x, 1 GB and a 5 GB
  volume: **about $6.50/month**.

### Creating our tower (owner OK needed: new app, about $6.50/month)

```bash
fly apps create edgecoder-lnd-tower --org edgecoder
cd deploy/lnd-mainnet/tower && fly deploy --ha=false --remote-only --wait-timeout 600 --yes && cd -
# Wait for the neutrino sync (minutes to an hour): synced_to_chain true.
fly ssh console -a edgecoder-lnd-tower -q -C "lncli --lnddir=/data --network=mainnet --rpcserver=[::1]:10009 getinfo"
fly ssh console -a edgecoder-lnd-tower -q -C "lncli --lnddir=/data --network=mainnet --rpcserver=[::1]:10009 tower info"
#   pubkey: <tower pubkey>
# Point the node at it, over the private network (lnd resolves the name when it is added):
fly ssh console -a edgecoder-lnd --machine 2870645bd9de18 -q -C "lnc wtclient add <tower pubkey>@edgecoder-lnd-tower.internal:9911"
fly ssh console -a edgecoder-lnd --machine 2870645bd9de18 -q -C "lnc wtclient towers"   # active_session_candidate: true, a session
```

### If the tower is rebuilt

A new volume means a new tower key and a new 6PN address. `lnc wtclient remove <old pubkey>`,
then `lnc wtclient add` the new one. If only the address changed (machine recreated, same
volume), `lnc wtclient add <same pubkey>@edgecoder-lnd-tower.internal:9911` updates it.

## 8. Point the coordinators at it (the mainnet switch)

Only as part of [docs/going-to-mainnet.md](../../docs/going-to-mainnet.md), together with
`BITCOIN_NETWORK=bitcoin` on both seeds. Not before: the seeds would otherwise talk to a mainnet
node while running on regtest.

1. Bake a scoped macaroon (not `admin.macaroon`) on the lnd machine:
   `lnc bakemacaroon --save_to /data/payout.macaroon info:read invoices:read invoices:write offchain:read offchain:write onchain:read`
2. Stage it and the node's TLS cert on both seeds as `LND_MACAROON_HEX` and `LND_TLS_CERT_BASE64`
   (the same method as `deploy/lnd-test/connect-seeds.sh`, with `--network=mainnet` and app
   `edgecoder-lnd`), and set `LND_REST_URL = "https://lnd.process.edgecoder-lnd.internal:8080"`
   in both seed configs.
3. The TLS cert LND generates is valid for 14 months, and the coordinators pin it. Before it
   expires, renew it (delete `tls.cert`/`tls.key` and restart lnd) and re-stage it on the seeds.

## Versions

- Bitcoin Core 32.1 for bundled mode (official release, SHA-256 checked in the Dockerfile).
  External mode uses whatever Bitcoin Core `ocean-node` runs.
- LND v0.21.8-beta (official image, pinned by digest). The coordinator's LND client uses
  `/v2/router/send` and the `/v1` invoice, payment and balance routes, all still present in 0.21.
