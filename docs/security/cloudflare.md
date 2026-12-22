# Coordinators behind Cloudflare

The portal (`edgecoder.io`, `www`, `portal`) and the docs are already proxied by Cloudflare, and
the portal's Fly origin is locked ([edge-and-redundancy.md](../edge-and-redundancy.md)). This
runbook moves the coordinators behind the same zone and locks their origins:

| Hostname | Fly app | Origin |
| --- | --- | --- |
| `coordinator-eu.edgecoder.io` | `edgecoder-seed-eu` | `edgecoder-seed-eu.fly.dev` |
| `coordinator.edgecoder.io` | `edgecoder-seed` | `edgecoder-seed.fly.dev` |

The EU coordinator goes first as the canary. Each step can be undone on its own.

## How it works

**Client address.** Fly's proxy sets `Fly-Client-IP` to whoever connected to it. Behind Cloudflare
that is a Cloudflare address shared by every visitor, and the client is in `CF-Connecting-IP`.
`src/common/client-ip.ts` reads `CF-Connecting-IP` only when `Fly-Client-IP` is inside
Cloudflare's published ranges (embedded with their date; `CLOUDFLARE_EXTRA_IP_RANGES` adds to
them). From any other peer the header is ignored, so a direct request to `*.fly.dev` cannot
choose its own address. The coordinator uses it for the agent's `sourceIp` (country and VPN
lookup, same-network grouping, witness independence, registration failure limits, the reserves
rate limit, security log entries); the portal uses it for rate limits and audit hashes. This is in
the code before the DNS change, and does nothing until Cloudflare is in front.

**Origin lock.** One Transform Rule (expression `true`, so every proxied hostname in the zone)
sets `x-edgecoder-origin: <secret>` on each request Cloudflare forwards. The portal checks it with
`PORTAL_ORIGIN_LOCK_TOKEN`; the coordinators check the same header and the same secret with
`COORDINATOR_ORIGIN_LOCK_TOKEN` (`src/common/origin-lock.ts`, first hook in
`src/swarm/coordinator/app.ts`). Unset, the lock is off.

With it set, a request that entered through Fly's public edge without the secret gets
`403 origin_locked`. Not checked:

- `/health/runtime` (unauthenticated; the deploy workflow smokes it on `<app>.fly.dev`; an anonymous
  caller gets only `{ "ok": true }`, counts and model state need loopback, the mesh token or the portal),
- Fly health checks, `<app>.internal` calls, the internal admin listener (`ADMIN_LISTEN_PORT`) and
  Flycast: none of them pass the public edge, so they carry no public `Fly-Client-IP`.

The secret arriving from an address outside Cloudflare's ranges is served and logged as
`origin_lock_token_from_non_cloudflare_peer` (the secret leaked, or Cloudflare added a range).
`COORDINATOR_ORIGIN_LOCK_REQUIRE_CF_PEER=true` refuses it instead.
`COORDINATOR_ORIGIN_LOCK_REPORT_ONLY=true` logs `origin_lock_would_refuse` and serves the request.

A refused request gets **421 Misdirected Request** (with `Connection: close`) when it named the coordinator's own
public hostname (from `COORDINATOR_PUBLIC_URL`, e.g. `coordinator-eu.edgecoder.io`): it reached the origin on a connection opened before the
name moved behind Cloudflare (HTTP/2 clients and long-running agents reuse one connection and never look
the name up again). 421 tells them to retry on a new connection, which resolves the name afresh and goes
through the edge. Any other refused request (the origin's own name `<app>.fly.dev`, an IP, no Host) gets 403.
Refusals are logged once an hour per client as `origin_lock_refused` (status, host, peer).

Cloud host and workspaces (`edgecoder-cloud-host`, `edgecoder-workspaces`) have no `[http_service]`
and answer nothing publicly; they need no lock.

## What Cloudflare must not do to a coordinator hostname

Coordinator callers are agents, apps and servers, not browsers. `scripts/cloudflare-bootstrap.sh`
applies these for the hostnames in `API_HOSTS` (default: both coordinators). The rules do nothing
while a hostname is DNS-only.

| Setting | Value for coordinator hostnames | Why |
| --- | --- | --- |
| Proxy | on (orange cloud) | |
| SSL/TLS | Full (strict), zone-wide | Fly holds a Let's Encrypt certificate for each hostname |
| WebSockets | on, zone-wide | `/mesh/ws` |
| WAF custom rule, first in the list | `skip`: remaining custom rules, managed rules, rate limiting rules, Super Bot Fight Mode, Browser Integrity Check, Security Level, UA blocking | The Node agent, peer coordinators and the portal send no `User-Agent` (undici), cannot answer a challenge, and post source code that pattern rules misread. Every route is authenticated by the coordinator. |
| Configuration rule | Browser Integrity Check off, Security Level essentially off, Email Obfuscation off, Rocket Loader off | Same, as a second layer |
| Cache rule, last in the list | bypass cache | The zone caches `/` for 5 minutes; nothing on a coordinator may be cached |
| Transform rule | `x-edgecoder-origin` set (zone-wide, already there) | Origin lock |
| Bot Fight Mode | off, zone-wide (it is off today) | It cannot be skipped per hostname on the free plan. Do not turn it on. |

Limits of the plan (free) that the code stays under:

- **100 s without a byte from the origin ends the request (524).** Agent calls are short:
  `/inference/stream` holds at most 25 s, `/pull` answers at once. `POST /portal/chat` could stay
  silent through a cold model load (up to 120 s); it now sends the stream head and an SSE comment
  after 20 s and every 15 s. Still able to exceed 100 s, all rare and none on the agent path:
  `POST /escalate` (no timeout on its model call), `POST /account/wallet/nwc/settle` (payees paid
  one after another, 60 s each) and `POST /economy/payouts/withdraw` (close to 90 s worst case).
  The admin model install runs for minutes and is only reachable over the private network.
- **An idle WebSocket is closed after about 100 s.** The coordinator pings every 20 s
  (`MESH_WS_PING_INTERVAL_MS`; keep it above 0) and the agent every 30 s.
- **Request bodies over 100 MB are refused.** The largest coordinator limit is about 13.6 MiB
  (code commands); the largest portal limit is 48 MiB.
- **Response trailers are dropped.** Signed coordinator responses carry the signature in headers.
  Only a streamed reply to a signed agent request would put it in a trailer, and no agent route
  streams today. Keep it that way, or the agent refuses the response as unsigned.

## Before the first change

1. Deploy this code to `edgecoder-portal`, `edgecoder-seed-eu` and `edgecoder-seed`. No new
   setting is needed and nothing changes yet.
2. Check that nothing on the seeds addresses a peer by its Fly hostname. A locked origin answers
   those with 403.

   ```bash
   for app in edgecoder-seed edgecoder-seed-eu; do
     for v in COORDINATOR_BOOTSTRAP_URLS MESH_TOKEN_PEER_URLS MESH_PEER_ALLOWLIST PORTAL_SERVICE_URL; do
       fly ssh console -a "$app" -C "printenv $v" | grep -o '[a-z0-9.-]*\.fly\.dev' | sed "s/^/$app $v: /"
     done
   done
   ```

   No output is the expected result. Anything listed must be changed to the `edgecoder.io` name
   (`fly secrets set`) before step 4 or 6.
3. Apply the zone rules. The script re-applies the whole zone configuration and reads the
   Cloudflare token and the existing lock secret from `~/.config/edgecoder/`:

   ```bash
   DOMAIN=edgecoder.io bash scripts/cloudflare-bootstrap.sh
   ```

   It must report `custom rules: ok`, `config rule: ok`, `cache rules: ok` and
   `Origin lock token: unchanged`. If it says the token was generated, stop: the portal is now
   locked out until `PORTAL_ORIGIN_LOCK_TOKEN` is set to the new value.

## Rollout

### 1. EU coordinator behind Cloudflare

```bash
scripts/cloudflare-coordinator-proxy.sh on coordinator-eu.edgecoder.io edgecoder-seed-eu
```

This creates the DNS-only record Fly needs to renew the certificate, then proxies the hostname:

| Record | Type | Target | Proxy |
| --- | --- | --- | --- |
| `_acme-challenge.coordinator-eu.edgecoder.io` | CNAME | `coordinator-eu.edgecoder.io.peo8516.flydns.net` | DNS-only |
| `coordinator-eu.edgecoder.io` | CNAME | `edgecoder-seed-eu.fly.dev` | proxied |

Verify:

```bash
H=coordinator-eu.edgecoder.io
curl -sI https://$H/health/runtime | grep -iE '^(HTTP|cf-ray|cf-cache-status)'   # 200, cf-ray present, no HIT
curl -s -o /dev/null -w '%{http_code}\n' -H 'User-Agent:' https://$H/status      # 401: reached the coordinator with no User-Agent
curl -s -H 'User-Agent:' https://$H/identity | head -c 200                       # JSON, not a challenge page
curl -s -o /dev/null -w '%{http_code}\n' --http1.1 -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H "Sec-WebSocket-Key: $(openssl rand -base64 16)" https://$H/mesh/ws   # 101 or 401, never 403/5xx
fly certs check $H -a edgecoder-seed-eu                                          # stays Issued; DNS validation configured
```

Then confirm agents on the EU coordinator show their own addresses, not Cloudflare's
(`104.16.0.0/13`, `172.64.0.0/13`, `162.158.0.0/15`, `2606:4700::/32`, ...): portal, Settings,
operations, node list, column source IP and country. A Cloudflare address there means the seed
is running a build without this change.

The old record had a 10 minute TTL. Leave at least 30 minutes before the next step.

### 2. Lock the EU origin

Optional dry run first (one restart more): set `COORDINATOR_ORIGIN_LOCK_REPORT_ONLY=true` together
with the secret, watch for `origin_lock_would_refuse` in `fly logs -a edgecoder-seed-eu` for an
hour, then unset it.

```bash
printf 'COORDINATOR_ORIGIN_LOCK_TOKEN=%s\n' "$(tr -d '[:space:]' < ~/.config/edgecoder/origin-lock.token)" \
  | fly secrets import -a edgecoder-seed-eu
```

The machine restarts (a 25 s drain; agents reconnect). Verify:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://edgecoder-seed-eu.fly.dev/status          # 403 origin_locked
curl -s -o /dev/null -w '%{http_code}\n' https://edgecoder-seed-eu.fly.dev/health/runtime  # 200 (exempt)
curl -s -o /dev/null -w '%{http_code}\n' https://coordinator-eu.edgecoder.io/status        # 401 (through the edge)
fly checks list -a edgecoder-seed-eu                                                       # passing
```

Watch for a day (see below) before the primary.

### 3. Primary coordinator

```bash
scripts/cloudflare-coordinator-proxy.sh on coordinator.edgecoder.io edgecoder-seed
```

| Record | Type | Target | Proxy |
| --- | --- | --- | --- |
| `_acme-challenge.coordinator.edgecoder.io` | CNAME | `coordinator.edgecoder.io.z35zmdp.flydns.net` | DNS-only |
| `coordinator.edgecoder.io` | CNAME | `edgecoder-seed.fly.dev` | proxied |

Same verification with `H=coordinator.edgecoder.io` and `-a edgecoder-seed`, same 30 minutes, then:

```bash
printf 'COORDINATOR_ORIGIN_LOCK_TOKEN=%s\n' "$(tr -d '[:space:]' < ~/.config/edgecoder/origin-lock.token)" \
  | fly secrets import -a edgecoder-seed
```

### Certificates

Both coordinator certificates were issued by TLS-ALPN validation, which a proxy in front breaks.
The `_acme-challenge` CNAMEs above move renewal to DNS-01. The targets come from:

```bash
fly certs show coordinator.edgecoder.io -a edgecoder-seed --json | jq .dns_requirements.acme_challenge
fly certs show coordinator-eu.edgecoder.io -a edgecoder-seed-eu --json | jq .dns_requirements.acme_challenge
```

Current certificates expire on 2027-01-30. After the change `fly certs check <hostname> -a <app>`
must show DNS validation configured; an expired origin certificate turns every request into a 526
under Full (strict).

`portal.edgecoder.io` is proxied to the portal app and answers today, but `fly certs list -a
edgecoder-portal` shows its certificate as "Not verified". Add
`_acme-challenge.portal.edgecoder.io` CNAME `portal.edgecoder.io.jpw28d0.flydns.net`, DNS-only,
and confirm with `fly certs check portal.edgecoder.io -a edgecoder-portal`.

## What to watch

| Signal | Where | Trouble looks like |
| --- | --- | --- |
| Connected agents | `edgecoder_connected_agents` on each seed (`/metrics`), portal network page | A drop after the DNS change that does not recover within a few minutes |
| `/mesh/ws` connects | `fly logs -a <app>`, agents' reconnect loops | Sockets closing every ~100 s (pings not flowing), or 403 on upgrade |
| `no_capacity` rate | portal chat failures, `edgecoder_http_requests_total` 503s on `/inference/submit` | Rising with agents still connected: agents cannot pull or stream |
| 52x at the edge | Cloudflare dashboard, Analytics, status codes for the coordinator hostnames | 520/521/522/523: origin unreachable. 524: a request silent for 100 s. 525/526: certificate. |
| 403 at the edge | Cloudflare Security Events filtered by hostname | Any event for a coordinator hostname: a rule is not being skipped |
| 403 `origin_locked` | `edgecoder_http_requests_total` 403s on the seed | Clients still using `*.fly.dev`, or the Transform Rule not applied to the hostname |
| `origin_lock_token_from_non_cloudflare_peer` | seed logs | The secret is in use from outside Cloudflare |
| Source addresses | portal operations node list | Cloudflare addresses, or many agents sharing one address |
| Peer links | `GET /status` mesh peers on each seed, `peer_health` alerts | The seeds no longer see each other |

## Rollback

Each line undoes one step and is safe to run on its own.

```bash
# Lock off (the origin answers directly again; the machine restarts):
fly secrets unset COORDINATOR_ORIGIN_LOCK_TOKEN -a edgecoder-seed-eu
# Back to DNS-only (effective within the record's TTL; unset the lock first or with it):
scripts/cloudflare-coordinator-proxy.sh off coordinator-eu.edgecoder.io edgecoder-seed-eu
```

Leave the `_acme-challenge` records in place; they are harmless with the proxy off. Order matters
only in one direction: never leave the lock on for a hostname that is DNS-only, because every
request would then reach the origin without the secret.

## Rotating the secret

1. Generate a new value. Set `COORDINATOR_ORIGIN_LOCK_TOKEN=<new>,<old>` on both seeds (both are
   accepted). The portal takes one value, so its change is step 3.
2. Change the Transform Rule to the new value (`ORIGIN_LOCK_TOKEN=<new> DOMAIN=edgecoder.io bash
   scripts/cloudflare-bootstrap.sh`) and, in the same minute, set `PORTAL_ORIGIN_LOCK_TOKEN=<new>`
   on the portal. The portal refuses requests for the seconds between the two.
3. Set `COORDINATOR_ORIGIN_LOCK_TOKEN=<new>` on both seeds and save the value to
   `~/.config/edgecoder/origin-lock.token`.

## Keeping the Cloudflare ranges current

The list in `src/common/client-ip.ts` is a copy of <https://www.cloudflare.com/ips-v4> and
<https://www.cloudflare.com/ips-v6> with the date it was read. It changes rarely. If Cloudflare
adds a range before a release carries it, set `CLOUDFLARE_EXTRA_IP_RANGES` on the seeds and the
portal. Until then requests from the new range are served, but their client address is recorded
as Cloudflare's, and `COORDINATOR_ORIGIN_LOCK_REQUIRE_CF_PEER=true` (off by default) would refuse
them.
