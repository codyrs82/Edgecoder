# Account security: payout addresses, withdrawals and two-factor authentication

What stops a taken-over portal account (a stolen session or password) from turning into stolen sats.
Code: `src/portal/account-security.ts` (rules and storage), `src/portal/routes/account-security.ts`
(2FA, emailed links, admin unlock), `src/portal/totp.ts` (RFC 6238).

## Payout destinations

Adding or changing a payout destination (Lightning address or on-chain address, `PUT /wallet/payout-destination`):

1. With 2FA on, the request needs the second factor (see below).
2. The account's email must be verified. The portal emails a **confirmation link** (and the same
   confirmation as a 6-digit code for the desktop and iOS apps). Both work once and expire after
   `PAYOUT_DEST_CONFIRM_TTL_MINUTES` (default **30**). The response is `202 { verificationRequired, confirmation: "email_link", challengeId }`.
   Opening the link only shows a page; its button POSTs the token, so mail scanners that prefetch links confirm nothing.
3. Once confirmed, the destination **cools off** before it is saved and registered with the
   coordinator: `PAYOUT_DEST_COOLDOWN_HOURS` (default **24**) for a change, and
   `PAYOUT_DEST_FIRST_COOLDOWN_HOURS` (default **1**) for an account's first destination. A
   brand-new account has nothing to steal yet, so a short wait is enough for its owner to notice
   the notice email, while a change of an existing address gets a full day.
4. During the cooling-off:
   - the old destination (if any) keeps receiving automatic payouts;
   - manual withdrawals are refused with `423 payout_destination_cooling_off` and `unlocksAtMs`.
     A BOLT11 invoice cannot be tied to a destination, so every manual withdrawal waits;
   - the owner is emailed "A new payout address was added to your EdgeCoder account…" with a
     one-click **cancel** link. Cancelling drops the change and signs out every session.
   - the owner can also cancel from the Wallet page (`POST /wallet/payout-destination/cancel`).
5. When the cooling-off ends, a sweep (every 5 minutes) or the account's next wallet request saves
   the destination and registers it with the control plane and coordinator.

Emailed codes for payout destinations and for the payment server (callback) change: at most one a
minute and ten a day per account (`429 email_code_rate_limited` with `Retry-After`). Confirming a
callback change is refused for a locked account (423), and asking for its code needs the second
factor when 2FA is on.

**Direct-payments payout profile** (`/portal/api/payments/payout-profile`, prototype, flag-off) is
confirmed the same way: the second factor (2FA on), a code emailed to the account, then a cooling-off
(1 hour for the first profile, 24 hours for a change) before the coordinator is told.
`POST /portal/api/payments/payout-profile-cancel` drops a pending change. A locked account can't
change it.

## Withdrawals

Every withdrawal the coordinator accepts (`POST /wallet/payouts/withdraw`, and the system admins'
revenue withdrawal) emails a **receipt**: amount, destination (masked), time, and "Not you? Lock your
account". The lock link works for 30 days.

**Lock** pauses payouts for the account (its payout address is cleared at the coordinator, so
automatic payouts stop; manual withdrawals and destination changes are refused with `423 account_locked`;
a cooling-off destination does not activate) and signs out every session. Only a system admin can
unlock it: Settings, Admin, Locked accounts (`POST /portal/api/admin/security/:userId/unlock`), which
registers the saved destination again and writes an audit entry.

Automatic payouts are made by the coordinator, not the portal, and are not receipted here.

A withdrawal challenge can be used only by the account that asked for it. **Revenue withdrawals**
(Settings > Revenue, system admins) are refused for a locked account, share a rolling 24-hour cap
across all admins (`PORTAL_REVENUE_WITHDRAW_DAILY_CAP_SATS`, default 1,000,000 sats), and each
confirmed attempt writes a `revenue.withdraw` admin audit row.

## Two-factor authentication

Settings, Profile, Two-factor authentication: an authenticator app (TOTP: SHA-1, 6 digits, 30 s,
±1 step of clock skew, each step accepted once) with 10 single-use recovery codes, shown once. A
**passkey counts as a second factor**: an account with a passkey has 2FA on.

With 2FA on, these need the second factor:

| Action | Route |
| --- | --- |
| Withdrawals | `POST /wallet/payouts/withdraw` (both steps) |
| Payout destination changes | `PUT /wallet/payout-destination` |
| API key creation | `POST /portal/api/keys` |
| Replacing a tax form on file | `PUT /portal/api/tax/profile` |
| Adding a passkey or an authenticator | `POST /auth/passkey/register/options`, `POST /portal/api/security/2fa/totp/setup` |
| Admin actions | every POST/PUT/PATCH/DELETE under `/portal/api/admin/`, `/coordinator/ops/`, `/admin/network/registry/`, `/portal/api/reviews/`, `/portal/api/escalations/` |

The second factor is given either inline (`x-edgecoder-2fa-code` header or a `twoFactorCode` body
field) or as a **step-up**: `POST /portal/api/security/2fa/verify { code }` (or the passkey step-up)
covers protected actions in that session for `TWO_FACTOR_STEP_UP_MINUTES` (default 10). A protected
route without it answers `403 { error: "two_factor_required", methods }`; the web pages ask for the
code (or the passkey) and retry; the desktop app asks for the code, or opens the web page when the
account only has a passkey. After 5 wrong codes in 15 minutes, verification pauses (429).

**The first second factor needs your password.** Adding the first passkey or authenticator app (an
account with no second factor yet) needs the account password in the same request (`password`), or
for an account without a password (signed up with Google, GitHub or Microsoft) a 6-digit code
emailed to it (`POST /portal/api/security/reauth-code`, then `emailCode`; at most one code a minute
and 10 a day per account). Without it the route answers `403 { error: "reauth_required", methods }`.
After 5 wrong passwords in 15 minutes it answers 429. The web asks for it; the iPhone app does not
yet, so a first passkey is added on the web.

**Sign-in.** Five wrong passwords for one account in 15 minutes, from any addresses, pause password
sign-in for that account until the 15 minutes are up (429, as the per-address limit answers). With
`PORTAL_SIGNIN_REQUIRE_2FA=1` (off by default until the web, desktop and iPhone sign-in screens ask
for it), an account with an authenticator app also gives its code or a recovery code
(`twoFactorCode`) to sign in with a password; without it the answer is 401 `two_factor_required`.

### Driving your computers from the web, iPhone or another desktop

Signing in is not enough to make one of your Macs act. These need a **step-up made in the same
session in the last 5 minutes** (`CODE_CONTROL_STEP_UP_TTL_MS`, by the server clock), with a passkey
or an authenticator / recovery code, whether or not 2FA is otherwise on (src/portal/code-step-up.ts):

| What | Route |
| --- | --- |
| Switching a Code session to Full access (`full`), on a Mac or in the cloud | `POST /portal/api/code/:agentId/commands` (`settings` or `create` with `mode: "full"`), `POST /portal/api/code/cloud/sessions` with `mode: "full"` |
| Commands to a Mac session that is in Full access: `message`, `approve` (allowing), `plan`, `undo`, `update_checkout`, `restore_changes` | `POST /portal/api/code/:agentId/commands` |
| With `CODE_STEP_UP_STRICT` on (the default): allowing a command in any session, and switching a session to Auto | `POST /portal/api/code/:agentId/commands` |
| Reading the GitHub token from anywhere but the desktop app | `GET /portal/api/github/token` |

Sessions in the other modes (Manual, Accept edits, Plan, Auto) take messages without it: the Mac
still asks before anything risky there. A message for an away Mac's Full-access session (plain or
sealed) needs it before it is kept or handed to the cloud. The Mac checks for itself too: see
[remote-control.md](remote-control.md) for the signed assertion and the on-Mac settings. The session's mode comes from the Mac's latest
snapshot. Desktop bits never run in Full access, so their commands need none. Reads and listings,
Stop, denials and anything the cloud answers (cloud sessions, and a Mac's session or bit while the
cloud carries it) need none either.
Without the step-up the portal answers `403 { error: "step_up_required", scope, methods, message }`.
The step-up is stored server-side with the account's 2FA state, keyed by the sha256 of the session
token, so one made in another session (another browser, phone or desktop) does not count. An account
with no passkey and no authenticator is asked to add one first. A passkey or authenticator added less than
24 hours ago (`CODE_STEP_UP_MIN_FACTOR_AGE_HOURS`) does not count for this step-up (`reason:
"factor_too_new"`); it still works for withdrawals and the other protected actions.

The web asks for the passkey (or code) and retries. The desktop app asks for an authenticator code.
The iPhone app shows a sheet (passkey, authenticator code with autofill, or a recovery code) on its
own session, then sends the command again; with no factor it links to Settings > Profile on the web.
iPhone builds from before that sheet are told to use the web or the desktop app.

Each elevation and each refusal is written to the admin audit log (`code_control.step_up_elevated` /
`code_control.step_up_blocked`: the account, the first 16 hex characters of the session hash, the
factor, the time, the action and the machine) and to the structured log. No code, token or
assertion is logged.

**System admins must enable 2FA.** Until they do, the portal shows a banner. They have
`ADMIN_2FA_GRACE_DAYS` (default **7**) from the first time the portal sees them as an admin; after
that, admin actions answer `403 two_factor_enrollment_required`.

TOTP secrets are encrypted at rest (AES-256-GCM, the queue-data codec) with `PORTAL_2FA_KEY`, or a
key derived from `OAUTH_STATE_SECRET` when it is not set. Recovery codes are stored hashed.

## Storage

No migration: one JSON row per account in the existing `portal_onboarding` table, keyed
`acctsec:<userId>`, written with an optimistic version check on `updated_at_ms` (two concurrent
writers cannot both win, so a link or recovery code cannot be used twice). It holds the 2FA state,
the pending destination, the lock and the receipt lock-link hashes; it is deleted with the account.
Emailed tokens are `<base64url userId>.<random>` and only their hashes are stored.

A dedicated table would be cleaner later; a proposal is in the pull request that added this.
