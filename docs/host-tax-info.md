# Host tax information

Hosts who get paid give EdgeCoder their tax information once, the way Vast.ai and similar
marketplaces do it:

- **US persons** (US citizens and residents, US companies) fill in a **W-9**: legal name, business
  name (optional), federal tax classification (individual / sole proprietor, C corporation,
  S corporation, partnership, trust / estate, LLC with its tax classification, other), US address
  and an SSN, ITIN or EIN. They receive a 1099 for each year they were paid enough to report.
- **Everyone else** certifies foreign status: a **W-8BEN** for individuals or a **W-8BEN-E** for
  companies and other entities, with the country of tax residence, the tax ID from that country
  (or that it doesn't issue one), an optional US TIN and, on the W-8BEN, an optional treaty claim
  (Part II: article, rate, type of income, conditions).
- Every form is **signed electronically**: the signer types their full name (an individual must
  type their legal name), ticks a certification that follows the IRS form's own certification in
  plain words, and the portal records the time, a keyed hash of the signer's IP address and the
  form revision (`W-9 (Rev. March 2024)`, `W-8BEN (Rev. October 2021)`, `W-8BEN-E (Rev. October 2021)`).
- **No withholding.** EdgeCoder does not withhold tax from payouts. A W-9 that says the IRS has
  made the payee subject to backup withholding is refused with "contact support" (see the
  questions for counsel below).
- Payouts **pause without tax info** once the owner turns the requirement on. Buyers who never earn
  are never asked.

Where: web **Settings > Tax info** (`/portal/settings/tax`). The Mac and iPhone apps show
"Tax info: added / needed" and open that page; they never collect tax IDs.

## What is stored and how

One row per submitted form in the portal table `portal_tax_profiles` (see
[database-migrations.md](database-migrations.md#host-tax-info-portal_tax_profiles)):

| Column | In the clear? | What |
|---|---|---|
| `profile_id`, `user_id` | yes | random ids (the payout ledger uses `acct-<user_id>`) |
| `form_type`, `form_version`, `us_person`, `entity_type`, `tax_country` | yes | to pick payees for the 1099 export and gate payouts |
| `tin_kind`, `tin_last4` | yes | SSN / ITIN / EIN / foreign / none, and the last 4 characters shown back to the host |
| `sealed_details` | **no** | AES-256-GCM under `TAX_INFO_KEY`: legal and business name, address, full TINs, treaty claim, typed signature and capacity, the certification text signed |
| `signed_at_ms`, `signature_ip_hash` | yes | when it was signed, and an HMAC of the signer's IP (key derived from `TAX_INFO_KEY`) |
| `expires_at_ms` | yes | W-8s: the end of the third calendar year after signing; W-9s: none |
| `superseded_at_ms`, `account_deleted_at_ms`, `retain_until_ms` | yes | retention (below) |

- **Its own key.** `TAX_INFO_KEY` (32 bytes, `openssl rand -hex 32`) is used for nothing else. A
  value equal to `PORTAL_BOT_SECRETS_KEY`, `PORTAL_CHAT_KEY` or `PORTAL_2FA_KEY` is refused. The
  profile and user ids are bound into each ciphertext, so a sealed blob copied onto another row
  won't open. Keep a copy of the key offline: without it stored tax IDs can't be read and hosts
  would have to submit again.
- **TINs never go back out.** After submission the portal returns only the form, the TIN kind and
  its last 4. TINs are never logged, never in error messages, and never sent to coordinators or
  hosts: a coordinator asks only "may this account be paid?" and gets yes or no. The only place a
  full TIN is decrypted is the admin 1099 export.
- **Format checks only, no TIN matching.** SSNs with area 000, 666 or 900-999, group 00 or serial
  0000, the SSA's advertising numbers and repeated digits are refused; ITINs need a leading 9 and an
  IRS middle range; EINs need an IRS campus prefix. Nothing is sent to the IRS or anyone else to
  check a TIN.
- **Updating** submits a new form; the previous one is kept as the signed record for the time it
  covered (`superseded_at_ms`).

Tests never use real tax IDs: they use the SSA's never-issued range 987-65-4320..4329 and EIN
prefix 00, which the validator accepts only when a test asks it to.

## Retention (7 years)

Tax records are kept for 7 years, including after the account is deleted:

- A current form is kept while the account is open.
- A superseded form gets `retain_until_ms` = 7 years after it was superseded.
- **Account deletion** (`PortalStore.deleteUserAccount`, `USER_DELETE_PLAN`, see
  [account-deletion.md](account-deletion.md)) does **not** delete the rows. In the same transaction
  it sets `account_deleted_at_ms` and `retain_until_ms` = 7 years after deletion. The account's
  email goes with `portal_users`; the forms never contained it. What is left is the sealed form under
  the random user id, like the payout ledger's `acct-<userId>` records. `RETAINED_USER_COLUMNS`
  lists `portal_tax_profiles.user_id` with this reason, so the deletion coverage tests know it is
  intentional.
- A daily sweep on every portal machine deletes rows whose `retain_until_ms` has passed.

## Gating

| Setting | Where | Default | What |
|---|---|---|---|
| `HOST_TAX_INFO_REQUIRED` | portal and coordinator | off | turns the requirement on |
| `HOST_TAX_INFO_ENFORCE_FROM` | portal | unset | end of the notice period (ISO date); unset = enforce at once |
| `TAX_INFO_KEY` | portal | unset | the sealing key; required in production when the flag is on |

With the flag on:

- **Notice period** (before `HOST_TAX_INFO_ENFORCE_FROM`): hosts with earnings and no valid form
  see "Add your tax info to keep getting paid" on Settings > Wallet and Settings > Tax info, and are
  still paid.
- **Enforced:** a host with no valid form (none, or a W-8 past its expiry) is refused:
  - portal `POST /wallet/payouts/withdraw` answers 403 `{ code: "tax_info_required", url: "/portal/settings/tax" }`
    before any email code is sent;
  - the coordinator (with its own `HOST_TAX_INFO_REQUIRED=on`) asks the portal
    `POST /internal/payouts/tax-status { accountId }` before every withdrawal, automatic Lightning
    payout and on-chain batch output of a portal account (`acct-*`), and holds the payout while the
    answer is no (`tax_info_required`) or the portal can't be reached (`tax_status_unavailable`,
    fail closed). A "yes" is cached for 10 minutes. System accounts (the fee pool) are not gated.
  - Earnings are kept; nothing is forfeited.
- **Buyers who never earn are never asked:** the banner and the apps' "needed" row need earnings on
  the account, and only payouts are gated.

Turning it on: set `TAX_INFO_KEY` on the portal, deploy, set `HOST_TAX_INFO_REQUIRED=on` and
`HOST_TAX_INFO_ENFORCE_FROM=<date ~30 days out>` on the portal, and `HOST_TAX_INFO_REQUIRED=on` on
the coordinators that pay out.

## Earnings statement and 1099 export

- **Payee statement** (web, Settings > Tax info > Earnings statement, `GET /portal/api/tax/statement?year=`):
  every payout paid to the account in the calendar year (UTC), its sats, the BTC/USD price used and
  the USD value, with totals. No TIN.
- **Admin 1099 export** (`POST /portal/api/admin/tax/1099-export { year, confirm: "EXPORT <year>" }`):
  system admins only, with a second factor on every export (an admin without 2FA is refused), audited
  in `portal_admin_audit` as `tax.1099_export` with counts only. A CSV with one row per US payee
  (W-9) or payee with no form who was paid in the year: name, business name, entity type, TIN
  (decrypted here only), address, payouts, total sats, total USD, unpriced payouts, `over_600`, the
  year's statutory threshold and whether it is met. Foreign payees (W-8) are counted in the audit
  entry but not listed. It supports preparing 1099s; it does not e-file.
- **USD values:** payout rows don't store a price, so the coordinator
  (`GET /economy/payouts/annual`, portal service token) prices each paid payout at the BTC/USD of
  the latest rate epoch (`rate_epochs.btc_usd`) created at or before it settled. A payout with no
  earlier epoch is counted in `unpriced_payouts` and left out of the USD total.

## Questions for counsel

1. **1099-NEC or 1099-K?** EdgeCoder pays hosts for compute work it arranges and prices, which
   reads like nonemployee compensation (1099-NEC). It may instead be a third-party settlement
   organization / marketplace paying sellers (1099-K, with its own thresholds: $20,000 and 200
   transactions after the 2025 change). Which one, and does paying in bitcoin change it?
2. **Thresholds.** The export flags $600 (as asked) and the statutory 1099-NEC/MISC threshold for
   the year: $600 through 2025, $2,000 for payments from 2026 (Pub. L. 119-21). Confirm which
   applies and whether totals should be per payee across all accounts they own.
3. **Valuation.** Payouts are valued at the network's BTC/USD rate epoch when each settled. Is that
   an acceptable fair-market-value method, or should it be a specific exchange's price at the
   minute of payment? Are Lightning routing fees paid by the payee deducted from the amount?
4. **Digital-asset reporting (1099-DA, broker rules).** Do the broker rules for digital assets
   apply to paying hosts in bitcoin?
5. **Backup withholding.** The W-9 form refuses payees the IRS says are subject to backup
   withholding, and no withholding is done for missing or invalid TINs (payouts pause instead).
   Is pausing an acceptable substitute, and what about B-notices for TINs the IRS rejects?
6. **W-8 handling.** No withholding on payments to foreign persons who certify foreign status: does
   any of this income count as US-source FDAP needing chapter 3 withholding or a 1042-S? Is the
   plain-language certification acceptable, or must it be the exact IRS wording (or an IRS
   substitute form)?
7. **E-signature consent.** Do we need a separate consent to receive the 1099 electronically, and
   is the typed-name + checkbox + timestamp + IP hash record enough for an electronic W-9/W-8?
8. **Retention.** 7 years after deletion or supersession is used everywhere; confirm, and whether
   state rules require longer.
9. **TIN matching.** Should we use the IRS TIN Matching program before the first 1099 run?
