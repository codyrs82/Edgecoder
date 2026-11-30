#!/bin/sh
# Cloud workspace entrypoint (docs/cloud-workspaces.md, Phase 2), run as root under tini.
#  1. Egress deny-by-default (nftables) BEFORE anything else: if the rules don't load, stop (fail closed).
#  2. The allowlisting egress proxy as the `egress` user (the only user nftables lets out, on 443).
#  3. The tool executor as root (it runs git with the per-request token; the Phase 2b shell runs as `ws`).
set -eu

nft -f /etc/workspace/nftables.conf
# Check the policy is in place (a kernel without nftables must not run an open workspace).
nft list chain inet workspace output | grep -q "policy drop" || { echo "egress rules missing; refusing to start" >&2; exit 1; }

mkdir -p /workspace
chmod 0755 /workspace

setpriv --reuid=egress --regid=egress --init-groups --no-new-privs --inh-caps=-all \
  node /app/dist/workspace/main.js proxy &

export WORKSPACE_SHELL_UID="$(id -u ws)" WORKSPACE_SHELL_GID="$(id -g ws)"
exec node /app/dist/workspace/main.js executor
