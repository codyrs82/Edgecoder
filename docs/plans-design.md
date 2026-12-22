# Plans: monthly and annual cSat tiers (design)

Status: design approved by the owner on 2026-11-30 (prices, prepaid model, Zcash in the first
version). Built: step 1 (ledger buckets and expiry, admin plan grants; "Plan cSats and bought cSats"
in docs/economy-math.md, `src/db/plan-ledger.ts`) and step 2 (Lightning plans on the web, renewal,
auto-renew, the perks that already had settings; "Built: step 2" below), step 3 (queue priority;
"Built: step 3" below) and step 5 (app plan views; "Built: step 5" below), behind `PLANS_ENABLED`;
and step 4 (Zcash plans and top-ups, "Built: step 4"), behind `ZCASH_PAYMENTS_ENABLED`.

## Summary

A plan is a **prepaid monthly cSat allowance plus perks**, paid with one Lightning or Zcash invoice
for a month or a year. Users keep buying cSats on demand as today ("top-ups"). Plan cSats are spent
first; bought cSats never expire. Unused plan allowance rolls over one period, then expires to
EdgeCoder. Hosts are paid exactly as today for every cSat spent, whichever kind it is.

## Tiers

Prices are fixed in USD and converted to sats (or ZEC) at purchase. 1 cSat = 1 sat. Sat amounts
below are at BTC = $59,368 (2026-11-30).

| | Price | Monthly allowance | Cloud workspace hours | Cloud sessions at once | Daily cloud cap | Priority |
|---|---|---|---|---|---|---|
| **Free** | pay as you go | none | none (billed per minute) | 1 | 500 cSats | standard |
| **Pro** | $20 / month | price in sats × 1.05 (≈ 35,400) | 40 | 2 | 2,000 cSats | standard |
| **Max** | $100 / month | price in sats × 1.05 (≈ 176,900) | 150 | 4 | 10,000 cSats | priority |
| **Ultra** | $200 / month | price in sats × 1.05 (≈ 353,700) | 400 | 8 | 25,000 cSats | top |
| **Annual** | 10 × the monthly price | 12 monthly allowances, granted month by month | per month | same | same | same |

- **Bonus: 5% on every tier.** The tiers differ on perks, not on a bigger bonus (see "Economics").
- **Included workspace hours** are time in a cloud workspace that isn't charged at the per-minute
  rate (`CLOUD_WORKSPACES_CSATS_PER_VCPU_MINUTE`, 0.4). Model calls inside a workspace are paid from
  the allowance as usual. Hours don't roll over.
- **Priority** orders the coordinator's queue when hosts are busy (priority ahead of standard, top
  ahead of priority). It never changes which hosts are allowed to take a call, and never pre-empts a
  call already running.
- **Bits**: Free 20 (today's limit), Pro 40, Max 100, Ultra 200.

## How it works

### Two kinds of cSats

The ledger keeps them apart per account:

| Kind | Comes from | Expires | Spent |
|---|---|---|---|
| **plan** | a plan period's allowance | at the end of the following period (one rollover) | first |
| **bought** | Lightning or Zcash top-ups, as today | never | when plan cSats run out |

Every spend (model call reserve, job, reservation, workspace time) draws plan cSats first, then bought
cSats, in one transaction. When both are empty, the usual "add cSats" message applies.

At expiry, unused plan cSats move to an EdgeCoder revenue account (`network:plan_breakage`), not to
hosts: hosts are paid only for work done.

### Paying

- **Prepaid, one invoice per period.** Lightning has no pull payments most wallets support (NWC and
  BOLT12 recurring offers aren't widespread), and Zcash has none, so a plan is paid up front: one
  invoice for the month or one for the year.
- **Renewal**: a reminder 3 days before the period ends (email and in-app), with a new invoice.
  **Auto-renew** (opt-in) pays the next period from the account's bought cSats if there are enough.
- **Grace**: 3 days after the period ends; then the account is on Free. Unused allowance still
  follows the rollover rule.
- **Upgrade** mid-period: pay the prorated difference now; the allowance difference is granted at
  once, prorated. **Downgrade**: at the end of the period.
- **Refunds**: none for used periods; unused periods of an annual plan are not refunded. (To confirm
  with counsel before launch, see "Open questions".)

### Lightning

The existing purchase flow (LND on Fly, invoice → settle → grant), with a plan intent instead of a
cSat amount. The USD price is converted at the purchase-time BTC price the portal already uses for
top-ups, locked for the invoice's lifetime (15 minutes).

### Zcash (first version)

- **Receiving**: a Zcash full node (zebrad) and a wallet service on Fly, on their own app and volume.
  The service holds only a **viewing key** and derives a fresh shielded (Orchard) unified address per
  invoice; it can see payments, not spend them. The spending key is held offline by the owner, like
  the registry cold key.
- **Quote**: the USD price is converted to ZEC at purchase time from at least two price sources
  (median), locked for 30 minutes. Over- and under-payments within 1% are accepted; larger
  under-payments are credited as bought cSats at their value and the plan isn't started.
- **Confirmation**: credited after 10 confirmations (about 12.5 minutes).
- **cSats from ZEC**: the payment's USD value at the quote, converted to sats at the same moment's
  BTC price. Plan allowance and top-ups work exactly as with Lightning.
- **Host payouts stay in sats.** ZEC received is converted to BTC by the treasury (manually at
  first, batched), so hosts never see ZEC. The treasury carries the ZEC/BTC price risk between
  receipt and conversion.
- Zcash top-ups (bought cSats) come with the same work.

### iPhone

App Store rules require Apple's in-app purchase for subscriptions sold in the app. The iOS app shows
the account's plan, allowance and renewal date, and links to the web to buy where the storefront
allows it; it doesn't sell Lightning or Zcash plans in the app.

## Economics

### Hosts

Unchanged. For every cSat spent, plan or bought, the host gets 95% and EdgeCoder keeps 5%
(`NETWORK_FEE_BPS` = 500), at the same token prices and power floor, which are set for about a 20%
profit over the host's cost at 50% utilization (docs/economy-math.md). Plans help hosts by raising
utilization: steady prepaid demand means busier machines, and margin above 50% utilization grows
quickly because the host's fixed costs are spread over more paid seconds.

**Host pay is not reduced for plan usage.** Paying less for plan work would mean two kinds of
cSats with different host pay, which would complicate the ledger and be unfair to hosts at a 20%
margin. EdgeCoder pays for plan incentives itself.

### EdgeCoder

Per period, EdgeCoder keeps: plan price − 95% × allowance spent on compute − Fly cost of workspace
hours used − payment costs, plus the 5% fee, plus expired allowance.

| | Break-even share of allowance spent | Note |
|---|---|---|
| Monthly, 5% bonus | 100% (1 ÷ (1.05 × 0.95) = 1.0025) | a user who spends everything costs about nothing |
| Annual (10 × price for 12 months), 5% bonus | 83.5% (10 ÷ (12 × 1.05 × 0.95)) | EdgeCoder loses only above that |
| A 10% bonus, for comparison | 95.7% monthly | why the bonus stays at 5% |

Included workspace hours cost Fly about $0.0156 per running hour: Pro's 40 hours ≈ $0.62, Max's
150 ≈ $2.34, Ultra's 400 ≈ $6.24, against $20 / $100 / $200.

Unused allowance is EdgeCoder's revenue. Granting annual allowance month by month, with one month of
rollover, keeps a year's allowance from being stockpiled and spent at once.

## Changes

- **Ledger** (coordinator, src/ledger-service): `credit_transactions` gets a `bucket` (`plan` /
  `bought`) and plan grants an `expires_at`; spends draw plan first; an expiry job moves expired plan
  cSats to `network:plan_breakage`. This is a schema change (migration: owner approval).
- **Portal**: plan catalog (config, not code), plan purchase intents (Lightning, Zcash), renewal
  reminders and auto-renew, upgrade/downgrade, the account's plan state; perks read by the cloud
  workspace limits, Bits limits and the coordinator's queue priority.
- **Coordinator**: queue priority from the buyer's plan (sent signed by the portal with the request).
- **Zcash**: new Fly app (zebrad + wallet service with a viewing key), price sources, a watcher that
  confirms payments and grants cSats; a treasury runbook for ZEC → BTC.
- **Web, desktop, iPhone**: Plans page (web buys; desktop opens the web page), plan and allowance in
  the account and billing views, renewal notices.
- **Docs**: pricing page, economy-math, API, the environment reference.

## Rollout

1. Ledger buckets and expiry, plan grants by admin only; owner test accounts. **Built** (#740).
2. Lightning plans on the web; renewal reminders; auto-renew. **Built** (behind `PLANS_ENABLED`),
   with the perks that already had settings (workspace hours, sessions at once, daily cap, Bits).
3. Perks: workspace hours, concurrency, caps, Bits; queue priority. **Built** (the first four came
   with step 2; queue priority: "Built: step 3" below).
4. Zcash plans and top-ups. **Built** (behind `ZCASH_PAYMENTS_ENABLED`; the Fly app is not created yet).
5. Desktop and iPhone plan views. **Built** ("Built: step 5" below).

## Built: step 2

- **Where things live.** Each account's plan is a keyed row on the portal (`plan:<userId>` in
  `portal_onboarding`, compare-and-set; no schema change): the term (tier, cycle, start, end), what
  paid for it ("fundings") and which months were granted, a queued next term, auto-renew, a change
  scheduled for the renewal, open invoices. Money stays on the seeds: a plan invoice
  (`POST /account/plan/invoice`: no fee, no cSats quoted, so its settlement credits nothing by
  itself), the allowance grants it funds (`POST /account/plan/grant`, checked against what was paid:
  paid parts at most the sats, the total at most 1.26 × them), and auto-renew
  (`POST /account/plan/renew`: bought cSats only). Every call has a fixed key, so retries and several
  portal machines never charge or grant twice. Catalog: `src/portal/plans/logic.ts`
  (`PLANS_CATALOG_JSON` replaces it).
- **Buying.** The USD price at the oracle's BTC price (refused while the price is stale), one
  invoice locked for its 15 minutes. Paid: the term starts (a renewal starts where the current term
  ends), and month 0 is granted at once; an annual term's months 1 to 11 are granted when each
  month starts. A month whose grant would already have lapsed is not granted late.
- **Allowance** per month: the monthly price in sats at purchase × 1.05. An annual plan's 12
  allowances come from one payment of 10 months; its paid parts sum to the price and the rest is
  bonus.
- **Renewal.** Reminder once, 3 days before the end (email, and the notice on the Plans page).
  Auto-renew (opt-in) at the end, from bought cSats at that day's price, retried hourly while the
  balance is short. A renewal invoice can be paid from 3 days before the end and in the grace days.
  Grace: 3 days with the plan's perks, then Free.
- **Upgrade** mid-term: the price difference for the time left; the allowance difference for the
  rest of the current month prorated, and whole for the later months of an annual term. **Downgrade**,
  a change of cycle, or Free: at the renewal. Cancel: no renewal.
- **Perks** (while `PLANS_ENABLED=on`, Free included): cloud workspaces at once and the daily cloud
  cap (replacing `CLOUD_WORKSPACES_MAX_PER_ACCOUNT` and `CLOUD_WORKSPACES_ACCOUNT_CSATS_PER_DAY` per
  account), included workspace hours (counted per UTC month; time beyond them is billed per minute
  as before), Bits (replacing `CLOUD_BOTS_MAX_PER_ACCOUNT`). Priority is stored with the tier; the
  queue uses it in step 3.
- **Late payment.** Open invoices are watched for 7 days; a late-paid plan invoice is applied then
  (an upgrade whose term changed meanwhile becomes one month's allowance of its sats).

## Built: step 3

- **Sent by the portal.** With `PLANS_ENABLED=on`, every model call the portal forwards
  (`POST /inference/submit` through `portalCoordinatorTransport`: web chat, the hosted API, cloud
  workspaces, Bits) carries `planPriority` (`priority` or `top`; standard is not sent) in its body,
  from the account's effective tier, cached 30 s per account (`src/portal/plans/queue-priority.ts`).
  The body is covered by the portal's existing request signature (Ed25519,
  `PORTAL_ACTION_SIGNING_KEY`, src/security/service-request-signing.ts): no new key.
- **Believed only from the portal.** The coordinator keeps it only when the request is the portal's
  (a verified portal signature, or its service token while `PORTAL_SERVICE_TOKEN_INBOUND` is on) and
  the call is billed network work; from an agent, the desktop app or the CLI calling directly, or
  with an unknown value, the call is standard (`src/common/plan-priority.ts`). A bad portal signature
  is refused outright, token or not.
- **Signed priority pass** for calls that don't go through the portal (the desktop app, local coding
  agents and anything else sending through this machine's agent). `POST /portal/api/plans/priority-pass`
  gives a signed-in Max or Ultra account a pass `{accountId, priority, nonce, iat, exp}` (15 minutes,
  audience `coordinator-queue`) signed with the same `PORTAL_ACTION_SIGNING_KEY` (domain-separated,
  so it is never valid as a portal action or request signature); Free, Pro, plans off or no key: no
  pass. The desktop app (`desktop/src/lib/priority-pass.ts`) asks for it while signed in, hands it to
  the local IDE server (`POST /v1/ide/priority-pass`), which gives it to the agent
  (`POST /forward/plan-pass`); the agent adds it as `planPass` to each `/inference/submit` it relays,
  inside its signed body. It asks again 3 minutes before the end; any failure just sends no pass. The
  coordinator ranks the call by it only when a portal key it already trusts signed it, it hasn't
  expired (at most 20 minutes' life) and its account is the one billed, so a copied pass can only move
  that account's own calls (`src/common/plan-priority-pass.ts`). The pass is held in memory only.
- **Order: priority with aging.** Among the calls a host may take when it pulls, only those with the
  highest rank right now are considered (top 2, priority 1, standard 0), and the usual fair share
  (fewest finished calls per account, then oldest) picks among them (`src/swarm/queue.ts`). A waiting
  call climbs one rank per `PLAN_PRIORITY_AGING_MS` (default 5 s), so a standard call waits at most
  10 s behind a stream of top calls before it competes with them on equal terms, and then, being
  older and its account having finished fewer calls, usually goes first. Aging was chosen over
  weighted fair queueing because it bounds every tier's extra wait with one number, needs no
  per-account state and leaves today's fair share in place. With no ranked call waiting, or
  `PLAN_PRIORITY_AGING_MS=0`, the order is exactly as before.
- **Unchanged.** Priority never changes which hosts may take a call (every claim rule applies
  first) and never pre-empts a running call. A call held for a host (prompt-cache affinity, 2.5 s;
  locality; best fit) is still claimed by that host first, before any higher-ranked call. The rank
  lives in the coordinator's memory only: a call re-queued after a restart is standard.

## Built: step 5

- **API.** `GET /portal/api/plans` also returns `allowance.monthCSats` (this month's granted allowance,
  upgrades included) and `allowance.monthEndMs`. Spends take the oldest plan cSats first, so used this month =
  `monthCSats - min(planCSats, monthCSats)` (0 while last month's rollover lasts).
- **Desktop** (Settings > Wallet, `PlanUsage.svelte`): the Plan card shows the tier and cycle, the renewal or end
  date, auto-renew, a pending change, this month's allowance used and left, and what the plan cSats left cover.
  "Change plan on the web" opens the Plans page; the desktop doesn't buy. Usage's "This plan period" follows the
  plan's month (annual terms too).
- **iPhone/iPad** (Wallet): the same card. Plans aren't sold in the app; the link to the web Plans page shows
  only where `PlansWebLink` allows it (docs/ios-app-store-release.md: TestFlight and Debug by default).

## Built: step 4

- **Pieces.** A Zcash Fly app (`deploy/fly/fly.zcash.toml`, `deploy/zcash/`): zebrad, Zallet holding
  only the owner's unified full viewing key, and the wallet service (`src/zcash-wallet/`), which
  derives a fresh Orchard address per invoice (`POST /v1/addresses`, one per label, indexes never
  reused) and reports the notes paid to it (`GET /v1/addresses/:label`). It has no call that spends.
  The seeds (`src/economy/zcash-seed.ts`, `POST /account/zcash/invoice` and `/account/zcash/settle`)
  quote and credit; the portal (`src/portal/zcash/`) asks and remembers, in a keyed row per account
  (`zcash:<userId>` in `portal_onboarding`; no schema change).
- **Quote.** USD → ZEC at the median of agreeing ZEC/USD sources (Coinbase, Kraken, Gemini,
  CoinGecko; at least two within 5%), and → sats at the rate oracle's BTC/USD sources fetched at the
  same moment. Locked 30 minutes; the quote is stored with the address on the wallet service, so
  any seed settles any invoice. A plan's allowance follows the quote's BTC price.
- **Settling.** A note counts after 10 confirmations. A plan paid within ±1% starts with what was
  paid; more than 1% over, the plan gets the quote and the rest is bought cSats; more than 1% short
  (once the quote has expired), it is all bought cSats and the plan doesn't start. A note first seen
  after the quote expired is bought cSats at the lower of the quote and the price then. Each
  payment is a settled payment intent (`wallet_type` `zcash`) with a fixed id
  (`zcash:<invoice>:plan`, `:main`, `:n:<txid>:<index>`) and the notes it covers, so a repeat or a
  second seed writes nothing. A plan payment quotes no cSats and funds the plan's grants through
  `/account/plan/grant` exactly like a paid Lightning plan invoice; a top-up's bought cSats carry the
  purchase fee as Lightning does (`COORDINATOR_FEE_BPS`, 0 by default).
- **Watching.** The portal checks open invoices every minute and finished ones hourly for 7 days
  (late notes are still credited). Web: Zcash on the Plans page and Fund with Zcash in the wallet,
  both hidden while the flag is off.
- **Treasury.** Host payouts stay in sats; ZEC is converted to BTC by hand in batches
  (docs/zcash-treasury-runbook.md). The spending key never touches the app.
- **Before go-live** (owner): create the Fly app and volume, pin zebrad and Zallet, import the
  viewing key, check Zallet's RPC against the wallet service's three calls, then turn the flag on
  (runbook, "Go live").

## Open questions

1. Refunds and expiry wording: to check with counsel (consumer rules on prepaid credit differ by
   country).
2. Zcash custody: who holds the spending key, and the ZEC → BTC conversion route and cadence.
   Proposed in step 4: the owner holds it offline; conversion by hand in batches
   (docs/zcash-treasury-runbook.md). The exchange and the cadence are still the owner's call.
3. Whether reused-prompt tokens get a lower price (proposed 50% of the input rate, only on calls that
   ran on the session's previous host); it lowers plan users' spend per task and helps break-even.
4. Business/team plans (shared allowance across seats): later.
