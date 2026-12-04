# Driving a Mac from the web, the iPhone or another desktop

What has to be true before a Code session or a bit on one of your Macs acts on a command that did not
start on that Mac, and who checks it. The portal checks first; the Mac checks again for itself, so a
portal answer alone (or a stolen web session) is not enough to make a session act without asking.

Code: `src/portal/code-step-up.ts` (the portal's step-up), `src/common/code-step-up-assertion.ts`
(the signed assertion), `src/portal/code-step-up-signer.ts`, `src/apps/ide/code-remote.ts` (the Mac's
checks), `src/apps/ide/app-relay-client.ts` and `src/common/code-relay.ts` (the two relays),
`src/apps/ide/agent-settings-file.ts` (the on-Mac settings), `desktop/src/lib/session-e2e-sync.ts`
(end-to-end encrypted sessions).

## The layers

| Layer | Where | What it stops |
| --- | --- | --- |
| Signed-in session, account from the session | portal | another account's machines |
| Step-up in this session (passkey or authenticator code, last 5 minutes) | portal | a stolen session making a session act without asking |
| Signed step-up assertion, bound to the account, session, action and message | the Mac | a portal answer (or anything relaying it) standing in for the step-up |
| **Code from your phone** (Off / View only / On) | the Mac | anything from the web or iPhone on a Mac whose owner said no |
| **Auto and Full access from the web and iPhone** (off by default) | the Mac | raising what a session may do from anywhere but the Mac |
| The Mac's own permission rules | the Mac | risky commands in the limited modes (they ask) |

## The step-up (portal)

See [account-security.md](account-security.md#driving-your-computers-from-the-web-iphone-or-another-desktop)
for the routes, the 5-minute window and the factors. With `CODE_STEP_UP_STRICT` on (the default),
these need it:

- switching a session to Full access, or to Auto;
- every message to a session in Full access, and allowing a command (approve) in any session;
- the same commands when the cloud carries the session while its Mac is away, and messages kept for
  that Mac: the check runs before the cloud failover, and a kept message remembers whether it had a
  step-up (the Mac runs it in Full access only if it did).

A passkey or authenticator added less than 24 hours ago does not count here.

## The assertion (checked on the Mac)

For the commands that need a step-up, the portal attaches a short assertion signed with its Ed25519
key (`PORTAL_ACTION_SIGNING_KEY`, its own domain string so no other signature passes for it):

```
{ v: 1, accountId, sessionId, action, digest, nonce, iat, exp }   // lifetime at most 2 minutes
```

`digest` binds the parameters: the message text, the mode, or the approval (call id and answer).
The Mac learns the portal's public key from its own sync answer (over TLS, with its own session).
It refuses a Full-access message, or a switch to Full access, without a valid assertion for that
account, session and message, and takes each nonce once. The session summary says
`stepUpAssertion: true` so the portal knows the Mac checks.

**End-to-end encrypted sessions.** A message sealed on the iPhone or the web while its Mac is away
is kept on the portal as ciphertext; the portal never sees the text. Its assertion is bound to the
sealed message instead: `digest` covers `{ e2e: { messageId, cipherHash } }`, where `cipherHash` is
SHA-256 of the envelope with its keys sorted. A text assertion never passes for a sealed message, nor
the other way round. The portal records whether the sending session had a step-up and signs a fresh
assertion for each such message when the Mac's desktop app reads the inbox
(`GET /portal/api/code/e2e-inbox`). The desktop app opens the messages and hands them, with the sealed
originals and their assertions, to the provider's inbox route (`POST /v1/ide/code/remote/e2e-inbox`),
which applies every check below. Messages for a Full-access session run only if each one has a valid
assertion. What is refused for good (the settings below, or no step-up) is not run, the session says
so, and the inbox entry is cleared.

## The settings on the Mac

Both live in `~/.edgecoder/agent-settings.json`, written only by the desktop app (Settings > General).

**Code from your phone** covers Code sessions and bits, over both relays (the app relay and the
coordinator relay):

- **Off:** nothing is listed and no command runs. Sealed messages and titles from the inbox are not
  applied.
- **View only:** listed; only reads run.
- **On:** commands run, each still subject to the session's mode and the checks above.

Until the owner chooses, each relay keeps its earlier behaviour: the app relay On; over the
coordinator relay, Code sessions off and bits on (`AGENT_CODE_RELAY`, `AGENT_BOT_RELAY`). Once the
owner chooses, the desktop app starts its agent with both set to that choice.

**Auto and Full access from the web and iPhone** (off by default). Off, the web and the iPhone can't
switch a session to Auto or Full access, start one in Auto, or send a message to a session that is in
Full access (the Mac itself can). The limited modes are unaffected.

## The app relay's device secret

The desktop app's relay (`POST /portal/api/app/sync`) pins a per-device secret the first time the
portal sees a device id (`x-edgecoder-device-secret`, stored as its SHA-256). Later syncs, command
results and sign-outs for that id need it (`409 device_secret_mismatch`); an app whose id was taken
first moves to a new id with its own secret.

## Which computer is yours

A computer moves between accounts only with a signature from its own claim key
(`~/.edgecoder/machine-key.json`, created by the desktop app; its public key is pinned on the
computer's enrollment row). `POST /nodes/claim` needs a fresh 2-minute challenge from
`POST /nodes/claim/challenge`, signed by that key; the registration token is not proof (coordinators
see it on every registration). Every refusal is the same 403. The previous owner is emailed.

## Bluetooth

A hosting iPhone runs a task over Bluetooth only from a device the owner allowed, and only as a
sealed request proving the key pinned for that device. A plain request is refused (`not_allowed`).

## What a compromised party can do

- *A stolen web or iPhone session:* read what Code from your phone shows; send messages to sessions
  in the limited modes (risky commands still ask on the Mac). Nothing in Full access, no switch to
  Auto or Full, no approvals, without the account's passkey or authenticator code in that session.
- *The portal (its signing key):* sign assertions for its own accounts' sessions; it still can't
  pass the on-Mac settings, which only the Mac's owner changes.
- *A coordinator:* relay frames to agents that pinned it; it holds no portal signing key, so it
  can't make a Full-access session act.
