# Wallet: Activity, Usage and plan budget

What the Wallet shows about where cSats went, on the web wallet, the desktop Wallet and the iOS
Wallet alike.

## Activity: one row per thing

The ledger writes several rows for one model call: the set-aside (`inference_reserve`), any cost
past it taken at settle (`inference_reserve` again) and the unused part returned
(`task_submit_refund`). The Activity list shows one item per thing instead
(`src/economy/activity-items.ts`):

| Item `kind` | Folds | Row |
|---|---|---|
| `model_call` / `code_job` | a task's reserve, overflow and refund rows | "Model call · 9.42 cSats" (net cost); "in progress (set aside N)" while running |
| `cloud_workspace` | one workspace's charges on one day | "Cloud workspace time" with minutes |
| `web_search` / `page_read` | one `tool:web_search` / `tool:read_page` row | "Web search" / "Page read" |
| `entry` | any other ledger row (purchases, earnings, payouts, plan grants) | as before |

Each item (newest first, 100) carries what the account's own usage record says about it:

```
{ id, kind, type: "spend"|"earn", cSats (net, ≥ 0), reason, atMs, rows, taskId?,
  status?: "in_progress", setAsideCSats?, extraCSats?, returnedCSats?, failed?,
  origin?: { kind, id?, title?, machine?, parentId?, parentTitle?, encrypted? },
  model?, computeClass?, where?: { label, own, hardware?, region?, city? },
  promptTokens?, outputTokens?, cachedPromptTokens?, durationMs?,
  basis?: "tokens"|"power_floor"|"per_second", routing?, routingWhy?, minutes?,
  coordinator?, bucket?, expiresAtMs? }
```

`routing` is an Auto call's full routing line; `routingWhy` is the same in a few words ("Picked for
agent work; no machine free", `routingWhy()` in `src/economy/activity-items.ts`). The apps show
`routingWhy` as the "Auto" detail and keep the full line behind a "Why" disclosure.

### Runs: many model calls, one row

A Bit run, a chat turn or a Code turn can make a dozen model calls in a minute. The apps fold them
into one row (web `foldRuns` in `src/portal/pages/wallet-activity-script.ts`, desktop
`desktop/src/lib/wallet-activity.ts`, iOS `WalletActivity.foldRuns`; the same rule everywhere):

- Only settled `model_call` spends with an `origin` fold. Running calls, earnings, web tools and
  other rows stay their own rows.
- A call joins its origin's run (same `origin.kind` and `origin.id`, else title) when it began
  within 2 minutes of the run's earliest call, so other rows in between don't split a run.
- A run of two or more calls is one row: the origin's name ("Harry"), "12 model calls · model ·
  Bit", the sum, dated by its first call. Its expand shows the run's totals (calls, tokens in and
  out, set aside, returned, net) above the calls; each call opens to its own detail.

"Group by chat" is separate: it sums every item by origin across the list.

Detail rows are the same on all three: Used by, Kind, Model, Compute (the hardware once, e.g.
"Cloud (hosted API)"), Ran on, Tokens, Time, Priced, Auto, Set aside, Taken past the set-aside,
Returned, Minutes, Coordinator, Result. No row names a machine.

`/account/summary` returns them as `items` (beside the older `recent` rows, kept for shipped apps);
`GET /portal/api/wallet/overview` passes them on as `items` (null from older coordinators: the apps
then show `recent`), after the portal fills in chat titles and cloud workspace sessions
(`src/portal/wallet-activity.ts`).

## What spent it: the spend descriptor

Each billed request carries a short descriptor from the buyer's side (`origin`,
`src/common/spend-origin.ts`): `kind` (chat, code, cloud-code, bit, api, helper), the thing's `id`,
its `title` (80 characters at most), `machine` for Code on a machine, and for a helper its session as
`parentId` / `parentTitle`. It is stored only on the buyer's usage record (`usage_records.record_json`,
no schema change) and shown only to that account.

| Source | Descriptor |
|---|---|
| Desktop chat / Code chat (`/v1/ide/chat`, `/v1/ide/web-chat`) | chat or code, the chat id, the title the app sends (`chatTitle`), the machine's name |
| `edgecoder code` / hub sessions | code, the session id and title, the machine |
| Helpers (tentacles) | helper, the helper's task as its name, its session as the parent |
| Bits (desktop and cloud) | bit, the Bit's id and name |
| Web chat and iOS chat (portal) | chat, the conversation id (the portal adds the title when the list is read) |
| Cloud Code sessions | cloud-code, the session (titled by the portal) |
| API keys | api, the key's id and name |
| Web searches and page reads | the chat's or Bit's descriptor, sent with the call |
| Cloud workspace time | the portal names the session from its workspace |

Privacy:
- Never on a subtask, a peer offer, the decompose request, an earnings row or a log line. Host-side
  earnings rows are never matched to a usage record, so a host never sees a buyer's titles.
- End-to-end encrypted chats (docs/chat-e2e.md): the apps send `chatEncrypted: true` and no title;
  the coordinator drops any title sent with `encrypted`; the portal marks any chat it holds only
  encrypted as such. The Activity then says "Encrypted chat". A helper of an encrypted chat loses its
  task name too.
- The prompt cache key (docs/prompt-cache-affinity.md) is a separate, opaque value; the descriptor
  is never used for routing.

## Usage by class

`GET /portal/api/wallet/spend?sinceMs=…` (or `?days=7|30`) answers where the period's cSats went:

```
{ sinceMs, untilMs, totalCSats, categories: [{ key, cSats, pct, count }], requests, promptTokens, outputTokens }
```

`key` is a compute class (`cpu`, `apple`, `gpu`, `gpu.dc`, `cloud`), `workspace` (cloud workspace
time), `web` (web tools) or `other` (a call whose class is unknown). Net of returns. From
`/account/usage` (`byCategory`, `src/economy/activity-items.ts spendByCategory`), which now also
takes `sinceMs`. The apps default to the plan's current period when the account has a plan, else
this calendar month, with 7 and 30 days to switch to.

## Plan budget by class

A plan gives one cSat allowance, not a budget per class (docs/plans-design.md). The Wallet shows
"Left this month" as the plan cSats left (`planCSats`), and what that covers at current prices per
class (hours = plan cSats ÷ the class's cSats per second ÷ 3600; CPU, GPU, Apple silicon,
Datacenter GPU) and in cloud workspace hours (`workspaceCSatsPerHour` on the wallet overview). It
hides when there is no plan data (older coordinators, no plan). A used/total bar per class would need
per-class budgets in the plan design; there are none today.
