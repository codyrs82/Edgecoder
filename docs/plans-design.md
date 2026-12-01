# Plans: monthly and annual cSat tiers (design)

Status: design approved by the owner on 2026-11-30 (prices, prepaid model, Zcash in the first
version). Step 1 (ledger buckets and expiry, admin plan grants) is built: see "Plan cSats and bought
cSats" in docs/economy-math.md and `src/db/plan-ledger.ts`.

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
2. Lightning plans on the web; renewal reminders; auto-renew.
3. Perks: workspace hours, concurrency, caps, Bits; queue priority.
4. Zcash plans and top-ups.
5. Desktop and iPhone plan views.

## Open questions

1. Refunds and expiry wording: to check with counsel (consumer rules on prepaid credit differ by
   country).
2. Zcash custody: who holds the spending key, and the ZEC → BTC conversion route and cadence.
3. Whether reused-prompt tokens get a lower price (proposed 50% of the input rate, only on calls that
   ran on the session's previous host); it lowers plan users' spend per task and helps break-even.
4. Business/team plans (shared allowance across seats): later.
