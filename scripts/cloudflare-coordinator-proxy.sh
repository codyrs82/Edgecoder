#!/usr/bin/env bash
# Copyright (c) 2025 EdgeCoder
# SPDX-License-Identifier: BUSL-1.1
#
# Move one coordinator hostname behind Cloudflare, or back (docs/security/cloudflare.md).
# Touches only that hostname's CNAME and its _acme-challenge record; the zone rules are applied
# by scripts/cloudflare-bootstrap.sh.
#
#   scripts/cloudflare-coordinator-proxy.sh status coordinator-eu.edgecoder.io edgecoder-seed-eu
#   scripts/cloudflare-coordinator-proxy.sh acme   coordinator-eu.edgecoder.io edgecoder-seed-eu
#   scripts/cloudflare-coordinator-proxy.sh on     coordinator-eu.edgecoder.io edgecoder-seed-eu
#   scripts/cloudflare-coordinator-proxy.sh off    coordinator-eu.edgecoder.io edgecoder-seed-eu
#
#   status  show the records and how the name answers; changes nothing
#   acme    create the DNS-only _acme-challenge CNAME Fly needs to renew the origin certificate
#           once the name is proxied (TLS-ALPN validation stops working behind a proxy)
#   on      acme, then set the CNAME to proxied
#   off     set the CNAME back to DNS-only (rollback; takes effect within the 5 minute TTL)
#
# Env: CLOUDFLARE_API_TOKEN, or the token in CLOUDFLARE_API_TOKEN_FILE
#      (default ~/.config/edgecoder/cloudflare.token). ACME_CNAME_TARGET overrides the value
#      read from `fly certs show <hostname> -a <fly-app> --json`.
set -euo pipefail

need() { command -v "$1" >/dev/null 2>&1 || { echo "missing: $1" >&2; exit 1; }; }
need curl; need jq
ACTION="${1:-}"; HOST="${2:-}"; APP="${3:-}"
case "$ACTION" in status|acme|on|off) ;; *) echo "usage: $0 status|acme|on|off <hostname> <fly-app>" >&2; exit 2;; esac
[ -n "$HOST" ] && [ -n "$APP" ] || { echo "usage: $0 $ACTION <hostname> <fly-app>" >&2; exit 2; }
TOKEN_FILE="${CLOUDFLARE_API_TOKEN_FILE:-$HOME/.config/edgecoder/cloudflare.token}"
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] && [ -r "$TOKEN_FILE" ]; then
  CLOUDFLARE_API_TOKEN="$(tr -d '[:space:]' < "$TOKEN_FILE")"
fi
: "${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN or write it to $TOKEN_FILE}"
API="https://api.cloudflare.com/client/v4"
ORIGIN="$APP.fly.dev"
ZONE_NAME="$(printf '%s' "$HOST" | awk -F. '{print $(NF-1)"."$NF}')"

cf() { # method path [json]; the token goes through a pipe, not argv
  local m="$1" p="$2" body="${3:-}"
  if [ -n "$body" ]; then
    curl -sS -X "$m" "$API$p" -H @<(printf 'Authorization: Bearer %s\n' "$CLOUDFLARE_API_TOKEN") -H "Content-Type: application/json" --data "$body"
  else
    curl -sS -X "$m" "$API$p" -H @<(printf 'Authorization: Bearer %s\n' "$CLOUDFLARE_API_TOKEN")
  fi
}
check() { if printf '%s' "$2" | jq -e '.success == true' >/dev/null 2>&1; then echo "  $1: ok"; else echo "  $1: FAILED $(printf '%s' "$2" | jq -c '.errors')" >&2; exit 1; fi; }

ZONE_ID="$(cf GET "/zones?name=$ZONE_NAME" | jq -r '.result[0].id // empty')"
[ -n "$ZONE_ID" ] || { echo "zone $ZONE_NAME not visible to this token" >&2; exit 1; }

record() { cf GET "/zones/$ZONE_ID/dns_records?name=$1" | jq -c '.result[0] // empty'; }
upsert_cname() { # name content proxied
  local name="$1" content="$2" proxied="$3" id payload
  id="$(record "$name" | jq -r '.id // empty')"
  payload="$(jq -nc --arg n "$name" --arg c "$content" --argjson p "$proxied" '{type:"CNAME",name:$n,content:$c,proxied:$p,ttl:(if $p then 1 else 300 end)}')"
  if [ -n "$id" ]; then check "CNAME $name -> $content proxied=$proxied (update)" "$(cf PUT "/zones/$ZONE_ID/dns_records/$id" "$payload")"
  else check "CNAME $name -> $content proxied=$proxied (create)" "$(cf POST "/zones/$ZONE_ID/dns_records" "$payload")"; fi
}
acme_target() {
  if [ -n "${ACME_CNAME_TARGET:-}" ]; then printf '%s' "$ACME_CNAME_TARGET"; return; fi
  need fly
  fly certs show "$HOST" -a "$APP" --json 2>/dev/null | jq -r '.dns_requirements.acme_challenge.target // empty' | sed 's/\.$//'
}
do_acme() {
  local target; target="$(acme_target)"
  [ -n "$target" ] || { echo "no _acme-challenge target: run 'fly certs show $HOST -a $APP' or set ACME_CNAME_TARGET" >&2; exit 1; }
  upsert_cname "_acme-challenge.$HOST" "$target" false
}
show() {
  echo "  record:  $(record "$HOST" | jq -c '{type,content,proxied,ttl}')"
  echo "  acme:    $(record "_acme-challenge.$HOST" | jq -c '{type,content,proxied}')"
  echo "  via Cloudflare: $(curl -sI -m 10 "https://$HOST/health/runtime" | grep -ci '^cf-ray' || true) (1 = yes)"
  echo "  $HOST/health/runtime -> $(curl -s -m 10 -o /dev/null -w '%{http_code}' "https://$HOST/health/runtime")"
  echo "  $ORIGIN/status      -> $(curl -s -m 10 -o /dev/null -w '%{http_code}' "https://$ORIGIN/status") (403 once the origin is locked)"
}

case "$ACTION" in
  status) show ;;
  acme) do_acme ;;
  on)
    do_acme
    upsert_cname "$HOST" "$ORIGIN" true
    echo "  check the certificate later: fly certs check $HOST -a $APP   (dns_configured must become true)"
    show ;;
  off)
    upsert_cname "$HOST" "$ORIGIN" false
    echo "  unset the lock if it was set: fly secrets unset COORDINATOR_ORIGIN_LOCK_TOKEN -a $APP"
    show ;;
esac
