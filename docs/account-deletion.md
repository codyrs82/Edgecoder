# Account deletion (self-serve)

Anyone can delete their own account from **Settings > Profile > Delete account** on the web, **Account** in the
Mac app, or **Settings > Delete account…** on the iPhone. Code: `src/portal/account-deletion.ts` (service and
run), `src/portal/routes/account-deletion.ts` (routes), `src/portal/account-deletion-setup.ts` (wiring).

## Flow

1. **Re-authenticate.** One of: the password, a passkey (fresh WebAuthn assertion with user verification), or
   a 6-digit code emailed to the account address (10 minutes, 5 tries, one per minute). Five wrong passwords
   lock that method for 15 minutes. Agent accounts (`@agents.invalid`) have no email code. The Mac app offers
   password and email code in the app and opens the web for a passkey.
2. **Confirm.** The user ticks "I understand this can't be undone after 7 days". The screen says: unspent
   cSats are lost (withdraw first), machines are unenrolled and cloud workspaces destroyed, chats, bits, keys
   and sign-ins are deleted.
3. **Scheduled.** The deletion runs 7 days later. At once: every other session and app sign-in is signed out
   and all API keys are revoked (the session that asked stays). An email gives the date and a cancel link
   (`/auth/account-deletion/cancel`, GET shows a page, the page POSTs the token). Signing in during the 7 days
   shows a banner with **Cancel deletion** on every portal page; the apps show it on the account screen.
   `/me` returns `user.deletionScheduled`.
4. **Run.** Every portal machine ticks every 5 minutes. A due account is claimed with a 15-minute lease
   (compare-and-set on its keyed row `acctdel:<userId>` in `portal_onboarding`), so one machine runs it.
   - It waits (retry hourly) while the coordinators report a payout in flight or don't all answer. After 14
     days past the due date it goes ahead and logs an error for the operators.
   - Then, in order, each safe to repeat: destroy the account's cloud workspaces, unenroll its machines (and a
     coordinator's DNS record), take the email off its credit account on the control plane (`display_name`
     becomes "Deleted account"; the ledger stays), and delete every portal row of the account in one
     transaction (`USER_DELETE_PLAN` in `src/portal/account-admin.ts`, which also removes `acctdel:` itself).
   - Cancel is refused once the run has started destroying things.
   - The account address gets a "your account was deleted" email.

Admins (role or `SYSTEM_ADMIN_EMAILS`) can't delete themselves this way.

## What is deleted

Everything in `USER_DELETE_PLAN`: the account, sessions, app tokens, API keys, OAuth links, passkeys, email
verifications, password resets, GitHub token, agent identities, conversations and messages, Code chat sync and
end-to-end keys/devices/wraps, invite redemptions, wallet onboarding and send requests, payout destinations and
challenges, host requests and approvals, security research entitlements, cloud bots (messages, runs, sealed
tokens), cloud workspace rows, machine enrollments, and the keyed rows `acctsec:`, `bots-pending:`,
`cloudfailover:`, `shareinbox:`, `cloudwsbill:`, `plan:` and `acctdel:`.

`tests/portal/admin-users-delete.test.ts` fails when `PortalStore.migrate()` creates a user/email/account column
that is neither in the plan nor in `RETAINED_USER_COLUMNS`; `tests/portal/account-deletion-coverage.test.ts` fails
when a new `*KEY_PREFIX = "..."` keyed row or a portal table created elsewhere isn't covered.

## What is kept

- **Coordinator and control-plane records** (credit ledger, usage, payouts, invoices) under the random account
  id `acct-<userId>`, for accounting, tax and fraud prevention; the account name (the email) is removed. The
  privacy policy's retention section says how long.
- **A tombstone** in `portal_deleted_accounts`: the random user id and the time. A self-serve deletion keeps no
  email hash (an admin deletion does).
- **An audit entry** (`account.self_delete`) whose target is `sha256` of the user id; no email, hint or id.

Remaining cSats are not paid out or refunded.
