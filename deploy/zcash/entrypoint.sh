#!/usr/bin/env bash
# Zcash receiving node (deploy/fly/fly.zcash.toml): zebrad, Zallet and the EdgeCoder wallet service
# in one machine. If any of the three exits, the script exits and Fly restarts the machine.
#
# Data on the volume (/data): zebra/ (chain state), zallet/ (the wallet: the imported viewing key
# and its notes), wallet/ (the wallet service's address registry). Secrets: ZCASH_WALLET_TOKEN,
# ZCASH_WALLET_RPC_PASSWORD. No spending key or seed is ever set here: Zallet only ever gets the
# owner's unified full viewing key (docs/zcash-treasury-runbook.md, "Import the viewing key").
#
# The Zallet config below follows Zallet's documented zcashd-compatible RPC settings; check it
# against the pinned release before the first deploy (the runbook lists it under "Before go-live").
set -euo pipefail
DATA=/data
RUN=${ZCASH_RUN_DIR:-/tmp}

# The volume mounts as root: hand it to the node user (uid 1000), then re-run as that user.
if [ "$(id -u)" = 0 ]; then
  mkdir -p "$DATA/zebra" "$DATA/zallet" "$DATA/wallet"
  chown -R 1000:1000 "$DATA"
  exec setpriv --reuid=1000 --regid=1000 --init-groups "$0" "$@"
fi

: "${ZCASH_WALLET_TOKEN:?set ZCASH_WALLET_TOKEN with fly secrets}"
: "${ZCASH_WALLET_RPC_PASSWORD:?set ZCASH_WALLET_RPC_PASSWORD with fly secrets}"
NET=${ZCASH_NETWORK:-main}
ZEBRA_NET=$([ "$NET" = main ] && echo Mainnet || echo Testnet)

cat >"$RUN/zebrad.toml" <<EOF
[network]
network = "$ZEBRA_NET"

[state]
cache_dir = "$DATA/zebra"

[rpc]
listen_addr = "127.0.0.1:8232"
enable_cookie_auth = false
EOF

cat >"$RUN/zallet.toml" <<EOF
[consensus]
network = "$([ "$NET" = main ] && echo main || echo test)"

[indexer]
validator_address = "127.0.0.1:8232"

[rpc]
bind = ["127.0.0.1:28232"]

[[rpc.auth]]
user = "${ZCASH_WALLET_RPC_USER:-edgecoder}"
password = "$ZCASH_WALLET_RPC_PASSWORD"
EOF
chmod 600 "$RUN/zallet.toml"

zebrad -c "$RUN/zebrad.toml" start &
ZEBRA=$!
zallet --datadir "$DATA/zallet" --config "$RUN/zallet.toml" start &
ZALLET=$!
node /app/dist/zcash-wallet/server.js &
WALLET=$!

trap 'kill -INT $ZEBRA $ZALLET $WALLET 2>/dev/null || true' INT TERM
wait -n $ZEBRA $ZALLET $WALLET
echo "a process exited; stopping the others" >&2
kill -INT $ZEBRA $ZALLET $WALLET 2>/dev/null || true
wait || true
exit 1
