#!/usr/bin/env bash
# Usage: entrypoint.sh lnd | bitcoind
#
# BITCOIND_MODE picks LND's chain backend (README.md):
#   external (the default when unset; fly.toml sets the mode explicitly)
#                       an existing, unpruned Bitcoin Core outside this app (ocean-node, reached
#                       over Fly's private network as a WireGuard peer). No bitcoind runs here.
#                       Secrets: BITCOIND_RPC_USER, BITCOIND_RPC_PASS, LND_WALLET_PASS.
#                       Env: BITCOIND_HOST (6PN address or name), BITCOIND_RPC_PORT (8332),
#                       BITCOIND_ZMQ_BLOCK, BITCOIND_ZMQ_TX (default tcp://[host]:28332 / :28333),
#                       BITCOIND_ESTIMATEMODE (ECONOMICAL), BITCOIND_LABEL (ocean-node, for logs).
#   bundled             the pruned Bitcoin Core in this app's `bitcoind` process group
#                       (README: "Switching from ocean-node to the bundled node").
#                       Secrets: BTC_RPC_PASS, LND_WALLET_PASS.
#                       lnd starts only once that node is on mainnet, out of initial block
#                       download and within BITCOIND_MAX_BEHIND (2) blocks of its headers;
#                       BITCOIND_ALLOW_UNSYNCED=1 skips that check.
# Both: LND_ALIAS, LND_EXTERNAL_IP (optional).
# Both: the watchtower client is on (--wtclient.active; towers are added with `lnc wtclient add`,
# README: "Watchtower"), and scb-watch runs beside lnd, shipping channel.backup off the node on
# every change (optional secrets SCB_S3_ENDPOINT, SCB_S3_BUCKET, SCB_S3_ACCESS_KEY_ID,
# SCB_S3_SECRET_ACCESS_KEY; README: "Automatic channel backups").
# BITCOIND_MODE only changes what `entrypoint.sh lnd` connects to. `entrypoint.sh bitcoind` always
# runs the pruned node (env BITCOIN_PRUNE_MB, BITCOIN_DBCACHE_MB) whatever the mode, so a rollback
# to ocean-node (README: "Switch: rollback (back to ocean-node)") never touches that machine.
#
# The wallet is never created here. On first boot lnd waits for `lnc create`, run by the
# operator over `fly ssh console`, so the 24-word seed is shown on their terminal only and is
# never written to the volume, the logs or anywhere else.
set -euo pipefail
DATA=/data
APP=${FLY_APP_NAME:-edgecoder-lnd}
MODE=${BITCOIND_MODE:-external}
# Where the generated config and password files go: the machine's rootfs, gone on restart.
# Overridable for tests only.
RUN=${LND_RUN_DIR:-/tmp}

# Volumes mount as root: hand them to the lightning user, then re-run this script as that user.
if [ "$(id -u)" = 0 ]; then
  mkdir -p "$DATA"
  chown -R lightning:lightning "$DATA"
  exec setpriv --reuid=1000 --regid=1000 --init-groups "$0" "$@"
fi

# Passwords go into config files in $RUN (machine rootfs, gone on restart), never onto a command
# line (where `ps`, Fly's deploy output and crash reports would show them), into the logs or onto
# the volume.
umask 077

# getblockchaininfo -> one log line (no credentials in it).
SUMMARY='.result | "chain=\(.chain) blocks=\(.blocks) headers=\(.headers) initialblockdownload=\(.initialblockdownload) pruned=\(.pruned)"'

log() { echo "entrypoint: $*" >&2; }

# A value written into an INI-style config line must be a single line.
one_line() {
  case "$2" in *$'\n'* | *$'\r'*) log "$1 must be a single line"; exit 1 ;; esac
}

# host -> what goes before ":port" in a URL: IPv6 literals get brackets, names and IPv4 do not.
bracket() {
  local h=${1#[}; h=${h%]}
  case "$h" in *:*) printf '[%s]' "$h" ;; *) printf '%s' "$h" ;; esac
}

# tcp_open host port: can we open a TCP connection (5 s limit)? host without brackets.
tcp_open() {
  local t=()
  command -v timeout > /dev/null && t=(timeout 5)
  ${t[@]+"${t[@]}"} bash -c 'exec 3<>"/dev/tcp/$0/$1"' "$1" "$2" 2> /dev/null
}

# tcp://[h]:p or tcp://h:p -> "h p" (h without brackets).
split_url() {
  local hp=${1#tcp://} h p
  p=${hp##*:}; h=${hp%:*}; h=${h#[}; h=${h%]}
  printf '%s %s' "$h" "$p"
}

# One authenticated JSON-RPC call to $RPC_HOSTPORT as $RPC_USER/$RPC_PASS. The credentials go to
# curl in a config file, not argv. Prints the HTTP status, and leaves the body in $RUN/rpc.json.
rpc() {
  local esc_user esc_pass
  esc_user=$(printf '%s' "$RPC_USER" | sed 's/[\\"]/\\&/g')
  esc_pass=$(printf '%s' "$RPC_PASS" | sed 's/[\\"]/\\&/g')
  printf 'user = "%s:%s"\n' "$esc_user" "$esc_pass" > "$RUN/curl-rpc.conf"
  curl -sS -o "$RUN/rpc.json" -w '%{http_code}' --max-time 10 -K "$RUN/curl-rpc.conf" \
    -H 'content-type: text/plain' \
    --data-binary "{\"jsonrpc\":\"1.0\",\"id\":\"edgecoder-lnd\",\"method\":\"$1\",\"params\":[]}" \
    "http://$RPC_HOSTPORT/" 2> /dev/null || true
}

# The RPC methods lnd v0.21.8-beta (with its btcwallet/btcd rpcclient) calls on a bitcoind
# backend. Bitcoin Core answers a method outside the user's rpcwhitelist with HTTP 403 and an
# empty body, which lnd cannot tell apart from a broken node:
#   getinfo               rpcclient's BackendVersion() asks getinfo first and only falls back to
#                         getnetworkinfo on a JSON-RPC "method not found" (Core removed getinfo in
#                         0.16, so whitelisting it just turns the 403 into that 404). Without it,
#                         getblockchaininfo, sendrawtransaction, testmempoolaccept and
#                         gettxspendingprevout all fail inside lnd.
#   getdeploymentinfo     startup taproot check (chainreg/taproot_check.go): fatal if blocked.
#   getmempoolinfo        fee estimator start (chainfee BitcoindEstimator): fatal if blocked.
#   uptime                lnd's chain-backend health check. External mode turns that check off
#                         (--healthcheck.chainbackend.attempts=0), so lnd never calls uptime or
#                         getpeerinfo for health; uptime stays whitelisted on ocean-node anyway.
#   gettxspendingprevout  mempool spend lookups (sweeper, contract resolution): silently "not
#                         found" if blocked, with no local fallback on Core >= 24.
# getpeerinfo is deliberately NOT here: it would expose ocean-node's peer addresses, so it stays
# blocked (403). Its only other caller, lnd's fee-filter manager, logs the error and carries on.
# The entrypoint refuses to start lnd until every one is allowed, instead of crash-looping.
LND_BITCOIND_RPCS=${LND_BITCOIND_RPCS:-"getblockchaininfo getbestblockhash getblockcount getblockhash getblockheader getblock getnetworkinfo estimatesmartfee getrawtransaction gettxout getmempoolentry getrawmempool sendrawtransaction testmempoolaccept getzmqnotifications getinfo getdeploymentinfo getmempoolinfo gettxspendingprevout uptime"}

# rpc_allowed method: does the whitelist let this method through? Called with no params, so
# methods that need arguments fail validation (HTTP 500) after the whitelist check, and nothing is
# read or sent. The body is discarded, never logged.
rpc_allowed() {
  local code
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 -K "$RUN/curl-rpc.conf" \
    -H 'content-type: text/plain' \
    --data-binary "{\"jsonrpc\":\"1.0\",\"id\":\"edgecoder-lnd\",\"method\":\"$1\",\"params\":[]}" \
    "http://$RPC_HOSTPORT/" 2> /dev/null || true)
  case "$code" in 200 | 404 | 500) return 0 ;; *) return 1 ;; esac
}

# missing_rpcs: the methods lnd needs that the whitelist blocks (empty = none).
missing_rpcs() {
  local m missing=""
  for m in $LND_BITCOIND_RPCS; do
    rpc_allowed "$m" || missing="$missing $m"
  done
  printf '%s' "${missing# }"
}

# Block until the external node answers getblockchaininfo with our credentials, logging why not.
wait_for_backend() {
  local label=${BITCOIND_LABEL:-ocean-node} every=${BITCOIND_WAIT_INTERVAL:-10} code chain summary missing
  local rpc_h=${RPC_HOSTPORT%:*} rpc_p=${RPC_HOSTPORT##*:}
  rpc_h=${rpc_h#[}; rpc_h=${rpc_h%]}
  while :; do
    if ! tcp_open "$rpc_h" "$rpc_p"; then
      log "waiting for $label RPC at $RPC_HOSTPORT (not reachable; is the WireGuard peer up?)"
    else
      code=$(rpc getblockchaininfo)
      case "$code" in
        200)
          missing=$(missing_rpcs)
          [ -z "$missing" ] && break
          log "waiting for $label RPC at $RPC_HOSTPORT: this user's rpcwhitelist blocks methods lnd needs: $missing (README: External Bitcoin node)"
          ;;
        401) log "waiting for $label RPC at $RPC_HOSTPORT: it rejected BITCOIND_RPC_USER/BITCOIND_RPC_PASS (401)" ;;
        403) log "waiting for $label RPC at $RPC_HOSTPORT: getblockchaininfo is not in this user's rpcwhitelist (403)" ;;
        *) log "waiting for $label RPC at $RPC_HOSTPORT: getblockchaininfo answered HTTP ${code:-none}" ;;
      esac
    fi
    sleep "$every"
  done
  chain=$(jq -r '.result.chain' "$RUN/rpc.json")
  if [ "$chain" != main ]; then
    log "$label at $RPC_HOSTPORT is on chain '$chain', not mainnet; refusing to start lnd"
    exit 1
  fi
  summary=$(jq -r "$SUMMARY" "$RUN/rpc.json")
  log "$label RPC at $RPC_HOSTPORT is up: $summary"
  [ "$(jq -r '.result.pruned' "$RUN/rpc.json")" = false ] \
    || log "WARNING: $label is pruned; external mode expects an unpruned node (README.md)"
  rm -f "$RUN/rpc.json"
  local url hp
  for url in "$ZMQ_BLOCK" "$ZMQ_TX"; do
    hp=$(split_url "$url")
    # shellcheck disable=SC2086 # "host port"
    tcp_open $hp || log "WARNING: $label ZMQ at $url is not reachable; lnd needs it for new blocks and transactions"
  done
}

# Bundled mode: block until this app's bitcoind answers getblockchaininfo on mainnet, out of initial
# block download and within BITCOIND_MAX_BEHIND blocks of its headers, logging why not. Without
# this, lnd would start against a node still syncing (after a rebuild or reindex, or a switch
# deployed too early) and sit in its own "waiting for chain backend to finish sync" loop with the
# channels offline, and btcwallet would find its synced-to height above the backend's tip.
wait_for_bundled_sync() {
  local label="bundled bitcoind" every=${BITCOIND_WAIT_INTERVAL:-30} max=${BITCOIND_MAX_BEHIND:-2}
  local rpc_h=${RPC_HOSTPORT%:*} rpc_p=${RPC_HOSTPORT##*:} code chain summary ibd behind
  rpc_h=${rpc_h#[}; rpc_h=${rpc_h%]}
  case "$max" in '' | *[!0-9]*) log "BITCOIND_MAX_BEHIND must be a number of blocks"; exit 2 ;; esac
  while :; do
    if ! tcp_open "$rpc_h" "$rpc_p"; then
      log "waiting for $label RPC at $RPC_HOSTPORT (not reachable; is the bitcoind machine running?)"
    else
      code=$(rpc getblockchaininfo)
      case "$code" in
        200)
          chain=$(jq -r '.result.chain' "$RUN/rpc.json")
          if [ "$chain" != main ]; then
            log "$label at $RPC_HOSTPORT is on chain '$chain', not mainnet; refusing to start lnd"
            exit 1
          fi
          summary=$(jq -r "$SUMMARY" "$RUN/rpc.json")
          ibd=$(jq -r '.result.initialblockdownload' "$RUN/rpc.json")
          behind=$(jq -r '((.result.headers // 0) - (.result.blocks // 0))' "$RUN/rpc.json")
          if [ "$ibd" = false ] && [ "$behind" -le "$max" ]; then
            log "$label RPC at $RPC_HOSTPORT is synced: $summary"
            break
          fi
          log "waiting for $label to sync before starting lnd: $summary (README: Switch: preconditions; BITCOIND_ALLOW_UNSYNCED=1 starts lnd anyway)"
          ;;
        401) log "waiting for $label RPC at $RPC_HOSTPORT: it rejected rpcuser edgecoder / BTC_RPC_PASS (401)" ;;
        *) log "waiting for $label RPC at $RPC_HOSTPORT: getblockchaininfo answered HTTP ${code:-none}" ;;
      esac
    fi
    sleep "$every"
  done
  rm -f "$RUN/rpc.json" "$RUN/curl-rpc.conf"
  local url hp
  for url in "$ZMQ_BLOCK" "$ZMQ_TX"; do
    hp=$(split_url "$url")
    # shellcheck disable=SC2086 # "host port"
    tcp_open $hp || log "WARNING: $label ZMQ at $url is not reachable; lnd needs it for new blocks and transactions"
  done
}

lnd_common=(
  --lnddir="$DATA" --alias="${LND_ALIAS:-edgecoder}"
  --bitcoin.mainnet --bitcoin.node=bitcoind
)
lnd_tail() {
  local host="lnd.process.$APP.internal" external=()
  [ -n "${LND_EXTERNAL_IP:-}" ] && external=(--externalip="$LND_EXTERNAL_IP:9735")
  LND_TAIL=(
    --listen=0.0.0.0:9735 --restlisten=[::]:8080 --rpclisten=[::]:10009
    --tlsextradomain="$host" --tlsextradomain=localhost ${external[@]+"${external[@]}"}
    --wallet-unlock-password-file="$RUN/wallet.pass" --wallet-unlock-allow-create
    --minchansize=100000 --coop-close-target-confs=6
    --wtclient.active
  )
}

# scb-watch in the background, beside lnd (which this script then becomes via exec). It logs to
# the same stream as lnd; if it dies, lnd keeps running and the log says so.
start_scb_watch() {
  if ! command -v scb-watch > /dev/null; then
    log "WARNING: scb-watch is not installed; channel.backup is not being shipped off the node"
    return 0
  fi
  ( SCB_RUN_DIR="$RUN" scb-watch || log "WARNING: scb-watch exited ($?); channel.backup is no longer being shipped" ) &
}

case "$MODE" in
  external | bundled) ;;
  *) log "BITCOIND_MODE must be external or bundled, not '$MODE'"; exit 2 ;;
esac

case "${1:-}" in
  bitcoind)
    # Runs only on the `bitcoind` process machine, whatever BITCOIND_MODE says (in external mode
    # that machine may be stopped, and is kept with its volume).
    : "${BTC_RPC_PASS:?BTC_RPC_PASS is not set (fly secrets set -a $APP BTC_RPC_PASS=...)}"
    # RPC and ZMQ listen on Fly's private network only (no public service is defined for them),
    # and RPC accepts only loopback (bitcoin-cli in the machine) and 6PN addresses. P2P is
    # outbound only.
    printf 'rpcuser=edgecoder\nrpcpassword=%s\n' "$BTC_RPC_PASS" > "$RUN/bitcoin.conf"
    exec bitcoind -conf="$RUN/bitcoin.conf" -datadir="$DATA" -printtoconsole -server \
      -prune="${BITCOIN_PRUNE_MB:-50000}" -dbcache="${BITCOIN_DBCACHE_MB:-2000}" \
      -rpcbind=127.0.0.1 -rpcbind=[::] -rpcallowip=127.0.0.1 -rpcallowip=fdaa::/16 \
      -zmqpubrawblock=tcp://[::]:28332 -zmqpubrawtx=tcp://[::]:28333 \
      -listen=0 -discover=0
    ;;
  lnd)
    : "${LND_WALLET_PASS:?LND_WALLET_PASS is not set (deploy/lnd-mainnet/README.md, step 2)}"
    lnd_tail
    if [ "$MODE" = bundled ]; then
      : "${BTC_RPC_PASS:?BTC_RPC_PASS is not set (fly secrets set -a $APP BTC_RPC_PASS=...)}"
      # The host and port are overridable for tests only.
      btc=${BUNDLED_BITCOIND_HOST:-bitcoind.process.$APP.internal}
      btc_rpc_port=${BUNDLED_BITCOIND_RPC_PORT:-8332}
      if [ "${BITCOIND_ALLOW_UNSYNCED:-}" = 1 ]; then
        log "WARNING: BITCOIND_ALLOW_UNSYNCED=1: starting lnd without checking that $btc is synced"
      else
        RPC_HOSTPORT="$btc:$btc_rpc_port" RPC_USER=edgecoder RPC_PASS=$BTC_RPC_PASS
        ZMQ_BLOCK="tcp://$btc:28332" ZMQ_TX="tcp://$btc:28333"
        wait_for_bundled_sync
      fi
      # The unlock password and the bitcoind RPC password live in $RUN, not on the volume, so a
      # volume snapshot carries neither.
      printf '%s' "$LND_WALLET_PASS" > "$RUN/wallet.pass"
      printf '[Bitcoind]\nbitcoind.rpcuser=edgecoder\nbitcoind.rpcpass=%s\n' "$BTC_RPC_PASS" > "$RUN/lnd.conf"
      start_scb_watch
      exec lnd --configfile="$RUN/lnd.conf" "${lnd_common[@]}" \
        --bitcoind.rpchost="$btc:$btc_rpc_port" \
        --bitcoind.zmqpubrawblock="tcp://$btc:28332" --bitcoind.zmqpubrawtx="tcp://$btc:28333" \
        --bitcoind.estimatemode=ECONOMICAL \
        "${LND_TAIL[@]}"
    fi
    # External: every bitcoind.* setting goes into the config file, none onto the command line.
    : "${BITCOIND_HOST:?BITCOIND_HOST is not set (fly.toml [env]: the 6PN address or name of ocean-node)}"
    : "${BITCOIND_RPC_USER:?BITCOIND_RPC_USER is not set (fly secrets set -a $APP --stage BITCOIND_RPC_USER=...)}"
    : "${BITCOIND_RPC_PASS:?BITCOIND_RPC_PASS is not set (fly secrets set -a $APP --stage BITCOIND_RPC_PASS=...)}"
    case "$BITCOIND_HOST" in REPLACE*) log "BITCOIND_HOST is still the fly.toml placeholder; set ocean-node's 6PN address"; exit 2 ;; esac
    h=$(bracket "$BITCOIND_HOST")
    RPC_HOSTPORT="$h:${BITCOIND_RPC_PORT:-8332}"
    ZMQ_BLOCK=${BITCOIND_ZMQ_BLOCK:-tcp://$h:28332}
    ZMQ_TX=${BITCOIND_ZMQ_TX:-tcp://$h:28333}
    ESTIMATE=${BITCOIND_ESTIMATEMODE:-ECONOMICAL}
    for v in BITCOIND_HOST BITCOIND_RPC_PORT BITCOIND_ZMQ_BLOCK BITCOIND_ZMQ_TX BITCOIND_ESTIMATEMODE BITCOIND_RPC_USER BITCOIND_RPC_PASS; do
      one_line "$v" "${!v:-}"
    done
    case "$ESTIMATE" in ECONOMICAL | CONSERVATIVE) ;; *) log "BITCOIND_ESTIMATEMODE must be ECONOMICAL or CONSERVATIVE"; exit 2 ;; esac
    RPC_USER=$BITCOIND_RPC_USER RPC_PASS=$BITCOIND_RPC_PASS
    wait_for_backend
    printf '%s' "$LND_WALLET_PASS" > "$RUN/wallet.pass"
    {
      printf '[Bitcoind]\n'
      printf 'bitcoind.rpchost=%s\n' "$RPC_HOSTPORT"
      printf 'bitcoind.rpcuser=%s\n' "$BITCOIND_RPC_USER"
      printf 'bitcoind.rpcpass=%s\n' "$BITCOIND_RPC_PASS"
      printf 'bitcoind.zmqpubrawblock=%s\n' "$ZMQ_BLOCK"
      printf 'bitcoind.zmqpubrawtx=%s\n' "$ZMQ_TX"
      printf 'bitcoind.estimatemode=%s\n' "$ESTIMATE"
    } > "$RUN/lnd.conf"
    rm -f "$RUN/curl-rpc.conf"
    log "starting lnd with the external backend at $RPC_HOSTPORT"
    start_scb_watch
    # An unpruned backend serves every historical block, so none of the pruned-node settings
    # (routing.assumechanvalid and the like) are set. The chain-backend health check is off: it
    # calls getpeerinfo, which ocean-node's rpcwhitelist blocks on purpose, and three failures
    # would make lnd shut itself down.
    exec lnd --configfile="$RUN/lnd.conf" "${lnd_common[@]}" --healthcheck.chainbackend.attempts=0 "${LND_TAIL[@]}"
    ;;
  *) echo "usage: $0 lnd | bitcoind" >&2; exit 2 ;;
esac
