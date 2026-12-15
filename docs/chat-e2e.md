# End-to-end encryption for synced chats

Status: **design for owner review; implemented on desktop and iOS behind a switch that is off by
default.**
Nothing changes for anyone until the account setting `chatE2E` is turned on, and the desktop
toggle that turns it on is hidden unless the build has `VITE_CHAT_E2E=1` or the dev switch
`localStorage["edgecoder-dev-chat-e2e"] = "1"` is set (restart after setting it). On iOS the same
switch name is a user default: launch with `-edgecoder-dev-chat-e2e 1` (Xcode scheme argument).

Code: `desktop/src/lib/chat-e2e-crypto.ts` (primitives), `desktop/src/lib/chat-e2e.ts` (keys and
devices), `desktop/src/lib/chat-cloud.ts` (sync), `src/portal/chat-e2e.ts` and
`src/portal/routes/chat-e2e.ts` (storage only), `src/portal/conversation-sync.ts` (envelopes).
iOS: `ios/.../Chat/ChatE2ECrypto.swift` (CryptoKit port), `Chat/ChatE2EClient.swift` (keys, devices,
recovery), `Auth/PasskeyPRF.swift` (passkey PRF, iOS 18+), `Settings/ChatE2ESection.swift`.
Shared test vectors: `tests/security/fixtures/chat-e2e-vectors.json` (made and checked by
`desktop/tests/chat-e2e-vectors.test.ts`, checked by `ChatE2EVectorsTests.swift`) and
`tests/security/fixtures/chat-e2e-ios-vectors.json` (what the iPhone uploads: made and checked by
`ChatE2EUploadVectorsTests.swift`, opened by the same desktop test).

## Today (PR #689)

Desktop chats sync to the portal. Message content, `extra` (tool events, usage, changed files) and
`meta` (project folder, permission mode) are encrypted at rest with `PORTAL_CHAT_KEY`
(`src/portal/chat-crypto.ts`). The portal holds that key, so the portal, anyone who controls it, and
anyone with the database plus the key can read every synced chat.

## Goal and threat model

Only the owner's devices can read synced chats. The portal stores ciphertext it can't open.

Protects against:
- a database dump or backup, with or without `PORTAL_CHAT_KEY`;
- an operator, or an attacker who controls the portal, **reading** chats that are already stored;
- the portal **moving or swapping** ciphertext (onto another message, chat, time or role);
- the portal **adding its own key or device** to an account (safety codes, commitments, below);
- the portal **turning E2E off** to make devices upload plaintext (an "off" needs a key holder's proof).

Does not protect against:
- a compromised device (it holds the keys and the plaintext);
- the portal **withholding or deleting** chats, or serving an older copy of a message (rollback of a
  single message is possible; the time it claims is authenticated, so it can't pass old text off as new);
- the **metadata** listed under "What stays plaintext";
- the web app: a page served by the portal can't be trusted to keep keys from the portal (below);
- inference: whichever model or host runs a chat sees that chat. E2E covers storage and sync only.

## What stays plaintext for the portal, and why

| Field | Why the portal needs it |
|---|---|
| account id, conversation id, message id | ownership checks, upsert by id, paging |
| `createdAtMs`, `updatedAtMs` | last-writer-wins per message, paging, "pull what changed" |
| `role` (user/assistant/system) | existing column (`NOT NULL`, checked); also bound into the AAD so it can't be changed |
| `inProgress` | streaming state; one boolean |
| `source` (chat/editor) | which app a chat belongs to; keeps desktop chats out of the improvement feed |
| ciphertext sizes | unavoidable without padding (not padded: see "Open questions") |
| number of messages, timing of writes | inherent to syncing |
| device labels ("EdgeCoder desktop (Mac)") and public keys | the approval list |

Encrypted: message content and `extra` together (one envelope per message, so their separate sizes
aren't told apart), the chat title, and `meta`.

## Keys

```
account chat key K (32 random bytes, id kid)          one current; older ones kept for old messages
 ├─ HKDF → message key (AES-256-GCM)                   encrypts messages, titles, meta
 ├─ HKDF → commitment (32 bytes, public)               names this exact K; checked by devices
 ├─ HKDF → MAC keys                                    endorse the next K, certify devices, "off" proof
 ├─ wrapped per device  (ECDH P-256 + HKDF + AES-GCM; v2 adds ML-KEM-768, see "Post-quantum device wraps")
 ├─ wrapped for recovery (HKDF from the 160-bit recovery code + AES-GCM)
 └─ wrapped per recovery passkey (HKDF from the passkey's PRF output + AES-GCM; iOS 18+)

device key pair (ECDH P-256), one per device per account; private key non-extractable
```

- **Chat key.** Made by the first device that turns E2E on: 32 bytes from the OS CSPRNG
  (`crypto.getRandomValues`). It never reaches the portal unwrapped. Every subkey comes from HKDF-SHA256
  with its own label (`edgecoder-chat-e2e/v1:<purpose>:<kid>`), so one key is never used for two
  algorithms.
- **Device key.** Each device makes an ECDH P-256 pair. On desktop the private key is a WebCrypto
  `CryptoKey` created with `extractable: false` and kept in IndexedDB (`edgecoder-chat-e2e`), which
  stores it by structured clone: the app can use it, no script can read its bytes. It lives in the
  app's webview data folder, not the OS keychain (the desktop UI has no keychain access today; the
  keychain is only reachable through the local provider process). Moving it into the macOS
  keychain / Secure Enclave via a Tauri command is a later hardening step. On iOS it is a CryptoKit
  `SecureEnclave.P256.KeyAgreement.PrivateKey` (a software `P256.KeyAgreement.PrivateKey` where there
  is no Secure Enclave, e.g. the simulator), kept in the keychain (this device only, after first unlock).
- **Trust.** A device uses a chat key only when it trusts that key's commitment:
  (a) it made the key; (b) the owner compared the safety code while approving this device, and the key
  it then received matches the commitment that code was shown for; (c) the recovery code or a
  recovery passkey opened it (AES-GCM authenticates, the portal can't forge it); or (d) a key it already trusts endorsed it (a
  rotation). A wrap from the portal alone is never enough, because anyone who knows a device's public
  key — the portal does — can wrap a key for it.

## Algorithms (WebCrypto on desktop and web, CryptoKit on iOS; no new dependencies)

| Use | Choice | Why |
|---|---|---|
| Messages, titles, meta | AES-256-GCM, random 96-bit nonce per encryption, 128-bit tag | standard AEAD in both WebCrypto and CryptoKit. Random nonces are safe far beyond any one account's message count (well under 2^32 per key) |
| AAD for a message | `edgecoder-chat-e2e/v1:message:<conversationId>:<messageId>:<updatedAtMs>:<role>:<kid>` | binds ciphertext to its chat, message, time, role and key; ids are `[A-Za-z0-9_-]` so `:` can't be forged |
| AAD for title/meta | `edgecoder-chat-e2e/v1:<title\|meta>:<conversationId>:<kid>` | a title can't be moved onto another chat or swapped with meta |
| Subkeys | HKDF-SHA256, zero salt, distinct `info` per purpose | the chat key is uniformly random, so HKDF is the right extractor/expander |
| Wrap for a device | ECDH P-256 with a fresh ephemeral key, HKDF-SHA256 (salt = ephemeral ‖ recipient public key, info names the device and kid), AES-256-GCM | the ECIES/HPKE shape; WebCrypto has no X25519 everywhere and no HPKE, P-256 is in both WebCrypto and CryptoKit |
| Recovery wrap | HKDF-SHA256 over the 20-byte code (salt names the account), AES-256-GCM | the code is 160 random bits, not a password, so no slow KDF is needed (and Argon2 isn't in WebCrypto) |
| Passkey wrap (iOS 18+) | KEK = HKDF-SHA256(ikm = the passkey's 32-byte PRF output, salt = `edgecoder-chat-e2e/v1:passkey-salt:<userId>`, info = `edgecoder-chat-e2e/v1:passkey-wrap:<kid>`); AES-256-GCM with AAD `edgecoder-chat-e2e/v1:passkey-wrap:<userId>:<credentialId>:<kid>` | the PRF output is already a uniformly random per-passkey secret (CTAP hmac-secret), so HKDF only separates keys by account and kid; the AAD ties a wrap to its passkey and key |
| Endorsement, device certificate, off proof | HMAC-SHA256 under an HKDF subkey of the chat key | only a key holder can make them; devices verify, the portal can't |
| Safety code | SHA-256 over (new device public key, kid, commitment), first 80 bits, base32 in four groups | 80 bits so the portal can't grind a colliding device key; compare the whole code |

The envelope sent for a message is `{ v: 1, kid, t, n, c }` (base64url nonce and ciphertext+tag).
`t` is the `updatedAtMs` in the AAD: the portal clamps clocks far ahead, so its stored time may differ,
and devices use `t`.

## A new device joins

1. The new device makes its key pair, registers it (pending), and shows its **safety code**, computed
   from its public key and the current key's id and commitment as the portal reports them. It
   remembers that commitment.
2. On a device that holds the key, Settings lists the pending device with the code **it** computes
   from the pending public key and the true commitment.
3. The owner approves only if both codes match. Then the approving device wraps every key it holds
   for the new device and certifies it (HMAC over device id and public key).
4. The new device unwraps and accepts the key only if its commitment is the one the code was shown
   for. If the portal swapped the device key (step 2 code differs) or the chat key (step 4 fails), the
   join fails.

Or, with no other device: type the **recovery code**, or (iPhone, iOS 18+) **recover with a
passkey** that was set up for recovery. Either opens the keys it covers; the device then approves
itself.

### Recovery: the recovery code, and passkeys on iOS 18+

Two ways back in when no other device can approve. Both stay: the code is the one that always works.

**Recovery code** (every platform). 160 random bits, printed once when E2E is turned on and again
after every rotation. It wraps every key, survives losing every device and every passkey, and the
portal can't forge or use it.

- *Shown as soon as the portal has it.* The app keeps the code on screen ("I saved it" hides it)
  from the moment the portal accepts the key with its recovery wrap, before turning the setting on
  or reading the state back, so a failure in a later step still shows it with the error.
- *Turned on with a key that already exists* (made earlier, here or on another device): no new code;
  the app says so and points to the next item.
- *Make a new recovery code* (Settings → End-to-end encryption, on a device that holds the current
  key, with E2E on): a rotation with no device removed (next section). The new code wraps every key
  that device holds; the portal **replaces** the recovery wraps, so the old code stops working.
  Recovery passkeys then show "(older chats only)" until **Update passkey recovery** on the iPhone.

**Recovery passkey** (iPhone, iOS 18 or later). Uses the WebAuthn PRF extension (CTAP `hmac-secret`):
given a salt, a passkey returns 32 bytes that only that passkey can produce.
- *Set up* (Settings → End-to-end encryption → Set up passkey recovery, on an iPhone that holds the
  current key): the app picks a random 32-byte salt, asks one of **the signed-in account's**
  passkeys (their credential ids come from `GET /me/chat-e2e/account-passkeys` and go in
  `allowCredentials`, so another account's passkey saved on the same iPhone isn't offered; the
  portal also refuses a wrap for a passkey that isn't the account's) for its PRF output (`ASAuthorizationPlatformPublicKeyCredentialAssertionRequest.prf`, user verification
  required, a random local challenge: this is not a sign-in and nothing about it reaches the
  portal), derives the KEK (table above) and wraps **every key the iPhone holds**. The portal stores,
  per passkey, only `{ v, kid, cid, s, n, c }`: credential id, salt, and the wrapped key. It never
  sees the PRF output or the KEK.
- *Recover* (a new iPhone, nothing else left): Settings → Recover with passkey. The app fetches the
  account's recovery passkeys (credential ids and salts), asks the passkey (each with its own salt),
  opens the wraps, trusts the keys (rule (c): AES-GCM under a key only the passkey can make), then
  registers and approves itself under the current key, as with the recovery code.
- *Other devices* never take a key from a passkey: a desktop that needs the key gets it from the
  recovered iPhone through ordinary approval with matching safety codes.

Limits:
- **iOS 18+ only.** The app targets iOS 17; on 17 the passkey options are hidden. The desktop can't
  use passkeys at all (its Tauri webview has no WebAuthn), so it only lists recovery passkeys and says
  they're added from the iPhone. The **web gets no passkey unlock**: the portal serves that page, so
  a hostile portal could serve code that takes the PRF output, and the owner chose that the web
  can't read E2E chats.
- **Per passkey.** Each passkey gives a different PRF output, so each one is set up on its own and
  has its own wraps (at most 10 per account).
- **Synced passkeys.** An iCloud Keychain passkey syncs to the owner's Apple devices, so any of them
  with iOS 18 (and the EdgeCoder app) can recover. That is the point, and also the exposure: whoever
  can use that passkey (unlocked device plus Face ID / passcode) can open the chats it covers.
  A passkey from another provider works only if that provider supports PRF; one that doesn't is
  refused with a message. Whether a given passkey answers with PRF output is only known when asked.
  Some providers (Dashlane, for one) give PRF output only for passkeys created with the extension
  requested, so the iPhone and the web now ask for `prf` when making any passkey, and a refusal
  offers **Add a recovery passkey** (make one, then pick it in **Set up passkey recovery**).
- **Deleted passkey.** If the passkey is deleted (Passwords app, iCloud Keychain reset), its wraps
  can never be opened again; nothing else is lost. Remove its recovery entry in Settings (or leave it:
  it is useless to anyone). Recovery still works with the recovery code or another passkey.
- **Rotations.** Wraps a passkey already has stay (they open older keys). A rotation (on the desktop
  or the iPhone) doesn't add the new key for a passkey, because only the passkey can make the KEK. Settings then shows
  the passkey as "older chats only", and the desktop says to open the iPhone app; **Update passkey
  recovery** on an iPhone that holds the new key re-wraps every key under a fresh salt. Until then, a
  passkey recovery opens older chats only and the device still needs approval or the recovery code.
  This is deliberate: if a rotation is because a device was lost, the passkey (which that device may
  also have) shouldn't silently get the new key.
- **Not verified on a simulator.** The PRF assertion needs a real passkey provider; the simulator
  tests cover everything around it (wraps, recovery, approval) with a stand-in PRF output.

## Post-quantum device wraps (v2)

The device wrap above is ECDH P-256. Someone who records the wraps today (a database dump, a
backup) could open them with a future quantum computer, and a wrap opens the chat key, which opens
every chat under it ("harvest now, decrypt later"; docs/security/post-quantum.md). A **v2 wrap** adds
ML-KEM-768 (FIPS 203) next to P-256, so a wrap stays closed while either one holds.

| Client | v2 | Why |
|---|---|---|
| iPhone on iOS 26+ | **yes** | CryptoKit `MLKEM768` (Secure Enclave `SecureEnclave.MLKEM768` where there is one, else a software key whose seed is kept in the keychain) |
| iPhone on iOS 17–25 | no: shown as "Classic encryption — update iOS for post-quantum" | no ML-KEM in CryptoKit before iOS 26; the deployment target stays 17.0 (owner decision) |
| Desktop (macOS) | no: shown as "Classic encryption" | WKWebView has no WebCrypto ML-KEM, and the Rust side has no ML-KEM crate (`Cargo.lock` has `ring`, no `aws-lc-rs` or `ml-kem`); adding one needs owner approval (below) |
| Web | n/a | not an E2E client |

**Format.** `{ v: 2, kid, epk, kct, n, c }`: `epk` the ephemeral P-256 key (as v1), `kct` the
ML-KEM-768 ciphertext (1088 bytes), `n`/`c` AES-256-GCM of the chat key. The key-encryption key:

```
ss_e  = ECDH P-256 (ephemeral, device's P-256 key)          32 bytes
ss_k  = ML-KEM-768 encapsulation to the device's ML-KEM key  32 bytes
info  = "edgecoder-chat-e2e/v2:device-wrap:<deviceId>:<kid>"   (also the AAD)
salt  = SHA-256("edgecoder-chat-e2e/v2:device-wrap-transcript" ‖ epk ‖ device P-256 key ‖ kct ‖ device ML-KEM key)
KEK   = HKDF-SHA256(ikm = ss_k ‖ ss_e, salt, info)
```

This is the X-Wing shape (both secrets and every public value into one hash) on the P-256 key the
devices already hold, instead of X25519 (WebCrypto and the Secure Enclave key are P-256). Interop is
checked both ways: `tests/security/chat-e2e-v2-wrap.test.ts` is an independent Node 24.7+ reference
(node:crypto ML-KEM) that opens a wrap the iPhone made, and `ChatE2EPostQuantumTests.swift` opens one
Node made (`tests/security/fixtures/chat-e2e-v2-vectors.json`).

**The ML-KEM key and its certificate.** A v2-capable iPhone publishes its ML-KEM-768 public key with
`PUT /me/chat-e2e/devices/:id/kem`, together with a certificate: HMAC under the device-certificate
subkey of a chat key it holds, over `kem:<deviceId>:<P-256 key>:<ML-KEM key>`. Devices wrap v2 only to
an ML-KEM key whose certificate verifies under a key they hold, so the portal can't put its own ML-KEM
key in (that would make the wrap only as strong as P-256 against a portal that records it). A device
without a certified ML-KEM key gets v1. The safety code is unchanged (P-256 key only), so older apps
still compare the same code.

**Migration (automatic).** On each refresh, an iPhone on iOS 26+ that holds the current key:
1. publishes its ML-KEM key and certificate (again if the portal lost or changed it);
2. re-wraps every key it holds as v2 for itself (`POST /me/chat-e2e/devices/<itself>/approve`). The
   portal keeps one wrap per key and device, so the v2 wrap **replaces** the v1 wrap; the v1 wrap is
   gone from the live database (backups keep it until they age out).

From then on every device that can do ML-KEM wraps v2 to it: approvals and rotations on another iOS
26 iPhone. A device approved by a classic device (the desktop) gets v1 and re-wraps itself on its
next refresh, the same way. Readers accept v1 and v2; the desktop ignores a v2 wrap (it never gets one).

**Rotation (finishes the upgrade; owner decision 2026-12-04).** Re-wrapping doesn't help against
someone who already recorded a v1 wrap of the current key. So once **every** active device is
post-quantum, an iOS 26 iPhone shows **Finish post-quantum upgrade**: the usual rotation (a new key
endorsed by the current one, a new recovery code), with only v2 wraps. A key born that way gets an id
starting `kq_` (the id is bound into the commitment and endorsement, so the portal can't relabel a
key), and the button doesn't show again for it. The owner starts it, because the recovery code changes.
While any device is classic the button stays hidden: a new key would still go out in a v1 wrap.

- **Forward-only.** New messages use the new key; old messages stay under the old key, which devices
  keep to read history. Re-encrypting history would mean every message downloaded, re-sealed and
  uploaded by a device, and it doesn't help: whoever recorded a v1 wrap and the old ciphertexts
  already has both. Old messages are exactly as exposed as before; new ones aren't.
- **Limit.** If a classic device later joins a `kq_` key, its v1 wrap exposes that key again. The
  device list shows it as classic; once it updates (or is removed, which rotates), use **Make a new
  recovery code** to rotate.

The server stores only ciphertext throughout: the ML-KEM public key, certificates and wraps.

## Lost devices and rotation

Remove a device (Settings → End-to-end encryption → Remove): the portal marks it revoked and deletes
its wraps, and the removing device **rotates**: a new chat key, endorsed by the current one, wrapped
only for active devices whose certificates verify, plus a **new recovery code** covering every key.
New messages use the new key. Old messages stay under their old keys (the lost device had them
already; re-encrypting history wouldn't take them back). Devices keep old keys to read old messages.

The lost device can't follow the rotation (no wrap, and it is never endorsed to it). A revoked device id
can't register again; the app starts over as a new, unapproved device.

When the account has recovery passkeys, removing a device on the desktop asks one more thing:
which passkeys to remove too (label and date added; none checked), for passkeys the lost device
could use. They are removed (`DELETE /me/chat-e2e/passkeys/:credentialId`) before the rotation.
The iPhone (the same Remove, then a new key and code) lists passkeys with their own Remove.

Other rotations use the same path (e.g. a recovery code that leaked). Turning E2E back on after it was
turned off also rotates, so an old "off" proof can't be replayed.

## Turning it off

A device that holds the key sends `PUT /me/chat-e2e { chatE2E: false, offProof }`, where the proof is an
HMAC under the current key. Devices go back to plaintext only when the proof verifies; if the portal
flips the setting by itself, devices keep encrypting. After a real "off", chats are pushed again sealed
only at rest.

## Migration of existing chats

Nothing is migrated server-side (the portal can't encrypt for the owner). When E2E is on, the desktop:
- re-sends every chat it has, encrypted, on its next push (the sync record notes the mode; a change of
  mode resends everything with a newer `updatedAtMs`, so last-writer-wins replaces the stored plaintext);
- re-sends, encrypted, any message or title it **pulls** still in plaintext (written by a device that
  hadn't switched yet).

The portal overwrites `content`/`extra`/`title`/`meta` with empty/placeholder values when an envelope
arrives. Plaintext still exists in **database backups and old row versions** until those age out;
the doc for users should say so. Chats made in the web app (`source` null) are not synced by the
desktop and stay encrypted at rest only.

## Code sessions (account copies)

Every Code session's transcript is kept in the account (docs/cloud-workspaces.md, "Every Code
session's transcript lives in the account"). With E2E on, those copies are sealed exactly like a
synced chat, so iOS and other desktops open them with the code they already have.

- **Who seals.** The desktop app on the session's Mac (`desktop/src/lib/session-e2e-sync.ts`), not
  the local provider. The app already holds the chat key (unwrapped in memory with its non-extractable
  device key); the provider is a separate Node process that runs agent turns and shell commands and
  writes logs, and it never receives the key: no key on its disk, in its memory or in its logs, and no
  new way for a key to leave the app. The app reads each session's transcript from the provider over
  the authenticated local API (`GET /v1/ide/code/remote/transcript`, the same scrubbed form the phone
  gets) every 5 s while it runs, and sends it with `PUT /portal/api/conversations/:sessionId/sync`:
  one message envelope per message (content and `extra`: tool steps, changed files, turn id, who sent
  it), the title as `e2eTitle`, the meta (model, mode, project name, branch) as `e2eMeta`, and
  `codeSession: true` in the clear so the copy is listed with sessions, not chats. Same envelope, AAD
  (conversation id = session id) and labels as a chat; the first sealed send of each message carries a
  newer time, so it replaces any plaintext copy sent before E2E was on.
- **The provider's own copy** (`src/apps/ide/session-account-sync.ts`) is unchanged: for an E2E account
  the portal refuses it (409 `e2e_required`) and it asks again every 10 minutes (in case E2E was turned
  off). Off, or on a device without the current key ("locked"), the app sends nothing.
- **Reading.** `GET /portal/api/code/sessions/:id/account` (and the relayed snapshot/messages reads)
  returns sealed messages as `{ e2e, e2eRole, content: <placeholder> }`, the snapshot's
  `conversationId`, and `session.e2e` / `session.e2eTitle`. The iPhone (`CodeSessionE2E` in
  `Code/CodeAPI.swift`) and other desktops (`openAccountRead`, `MachineSessionPanel.svelte`) open them
  and read the result exactly as a plain copy. Without the key (the web, a device not approved) the
  placeholder text shows, as for an E2E chat.
- **Settings while its Mac is away.** The title only sealed: a client with the key sends `e2eTitle`
  (a field envelope) instead of `title`; a plain `title` is refused (409 `e2e_required`). The model
  id and permission mode are kept in the clear: the Mac's session list already sends them to the
  portal, its provider applies them, and they say nothing about the content. They're applied on the
  Mac by the sweep as before; the sealed title waits for the Mac's app (below).
- **Messages while its Mac is away.** A client with the key seals it (`{ action: "message", sessionId, e2e:
  { messageId, createdAtMs, envelope } }`, no `text`; the envelope's time must be the message's and
  within 10 minutes of the portal's clock); the portal adds it to the session's conversation sealed
  and keeps only its id in the account's failover row (`codeE2E`, at most 20 per session). A plain
  message for such a session is refused. The client always adds a cloud turn and the cloud runs
  it (below, "Cloud turns"; owner, 2026-12-15: never a wait for its computer), whatever an older
  portal's snapshot says. Only a billing or abuse limit holds it, said in one line with the fix (the
  snapshot's `session.e2eAway` and `session.e2eCloudBlock`; docs/cloud-workspaces.md); it's kept and
  runs once the limit is lifted. If the Mac is back by then, the portal answers 409
  `agent_connected` and the client sends it as usual.
- **Applying them.** The Mac's app reads `GET /portal/api/code/e2e-inbox` on each pass (envelopes
  from the conversation, the sealed title), opens them, runs the messages as one turn and renames
  the session through the provider's local command route, then clears them
  (`POST /portal/api/code/e2e-inbox/:sessionId/done`). One it can't open is cleared without running.
- **Still in the clear** (as for chats, plus): the session id, that it is a Code session, message
  times and sizes, and the model id and mode. The Mac's live session list (the relay snapshot the
  coordinator holds while the Mac is connected) still carries session titles in the clear; that
  list isn't stored by the portal and is unchanged here.

## Cloud turns

Owner, 2026-12-08: a Code session shouldn't wait for its Mac because its chats are end-to-end
encrypted. The device that sends the message holds the key, so it lets the cloud read the session
for that one turn; storage stays end-to-end encrypted.

- **What the device sends.** With its sealed message (above), `cloud: { turnKid, turnKey, wrap,
  history }`: a fresh one-time **turn key** (32 random bytes from the OS CSPRNG, id `t_` + 16
  base64url characters), that key **wrapped** under the current chat key (AES-256-GCM, AAD
  `edgecoder-chat-e2e/v1:turnkey:<conversationId>:<turnKid>:<chat kid>`, plaintext the 32 bytes),
  and the session's recent **history** as opened on the device (user and assistant turns, at most
  40, each at most 32,000 characters and 400,000 in all, the new message last). Desktop:
  `chat-e2e-crypto.ts` `newTurnKey`, `session-e2e-sync.ts` `cloudTurnFor`; iOS: `ChatE2ECrypto`.
- **What the portal does with it** (`src/portal/cloud-workspaces/e2e-turn.ts`, `code-failover.ts`
  `e2eMessageCloud`). It stores the sealed message (and keeps it for the Mac, as above, so the Mac
  runs it if it's back first) and holds the turn key and history **in memory on that portal machine
  only**. When the turn starts, the history is the model's input and everything the turn says
  (its reply with steps, its notices) is stored sealed under the turn key: an ordinary message
  envelope with `kid` = the turn key's id and `w` = the device's wrap. The key and history are
  dropped when the turn starts running (the turn keeps them until it ends); nothing of them is
  written to the database. While the turn runs, the account's failover row keeps no activity text and
  approval requests keep only the tool name (the command waits in memory for the approval screen).
  The commit message in the workspace is generic, never the user's words.
- **Opening the replies.** A device sees `kid` `t_…` with `w`, opens `w` with the chat key it names
  (`unwrapTurnKey`; the AAD binds it to the conversation and the turn key id), and opens the
  message as usual with the turn key (`keysFor`). The portal can't make a `w`: only a device with the
  chat key can, so it can't pass off a key of its own as one the device made. A device never seals
  its own messages under a turn key (the route refuses a client envelope with `w` or a `t_` id).
- **Another portal machine** that sweeps the session doesn't have the key, so it never runs the
  turn or makes a workspace for it (it may take the lease; the machine with the key runs the turn
  on its next sweep). If a lease waits for a turn whose key went with a restarted machine for more
  than 2 minutes, the wait is dropped with a note ("Your last message didn't run (the server
  restarted). Send it again."); the sealed message is still kept for the Mac.
- **What this changes in the threat model.** As with any inference ("Does not protect against"),
  whoever runs a turn sees it: for a cloud turn that's the portal and the workspace, and only for
  that turn and the history the device chose to send. A compromised portal could keep the key and
  history it was given; it still can't read any message it wasn't handed for a turn, add a device,
  or forge a wrap. Every message stays sealed at rest.
- **Sessions with no Mac, and the web:** below ("Sessions started in the cloud", "Web turns"),
  behind `CODE_E2E_ANYWHERE` (on unless set to `off`). With it off, sessions started in the cloud on
  an E2E account are refused (`createCloudSession` 409 `e2e`) and the web can't send to an E2E session.

## Sessions started in the cloud

Owner rule (2026-12-13): a Code session works from any device with no Mac, the same on the web,
every Mac and the iPhone, also when the account's chats are end-to-end encrypted. Behind the portal
setting `CODE_E2E_ANYWHERE` (on unless set to `off`, since 2026-12-15); with it off nothing below changes.

- **Starting one.** `POST /portal/api/code/cloud/sessions` on an E2E account makes the session
  sealed (`cloudSessions[id].e2e`, in the account's failover row). No plaintext first message: a
  `text` is refused (409 `e2e_first_message`, "update the app"), because every envelope's AAD names
  the conversation, which is the session id, and the id exists only once the portal made it. No
  plaintext title either: a `title` sent with it is dropped (the row keeps `title: ""`, and the
  answer says `titleKept: false`, which the web shows in one line); the desktop and the iPhone set a
  sealed one right after the first message (`settings` with `e2eTitle`, `setCloudE2ETitle`), named
  after that message. Session lists show the repository's name until a device opens the sealed
  title. The conversation is made with the repository as its name, like any cloud session (the
  repository and branch are in the failover row in the clear anyway). A `settings` command with
  `e2eTitle` and a model or mode answers the model or mode first and sets the title only if that
  was taken.
- **Its first turn.** Two requests: start it empty, then send the first message like any other.
  A device with the chat key (desktop `NewCloudSessionDialog` + `session-e2e-sync.ts`
  `sealedFirstMessage`; iPhone `CodeHomeView.startInCloud` + `sendEncryptedWhileAway`) seals it for
  the new session id with a cloud turn (`cloud: { turnKid, turnKey, wrap, history: [the message] }`,
  "Cloud turns" above). The web sends it as a web turn (below). If the second request fails the
  session is there, empty; the desktop and iPhone start dialogs keep its id and send to it when
  you try again, instead of starting another.
- **Its turns.** Exactly a cloud turn of a Mac session, with no Mac to keep anything for: a sealed
  message for it without `cloud` is refused (409 `update_app`) instead of kept, and a plain message
  is refused (409 `e2e`). Replies are sealed under the turn key with `w`; the key and history stay
  in memory on the portal machine that got them. The snapshot says `e2e`, `e2eCloud` (and `e2eWeb`,
  below) as for a Mac session, so every client takes the same path.
- **Older cloud sessions** (started before the account turned E2E on, or with the setting off)
  stay plaintext sessions once the setting is on: the session's own flag decides, not the account's
  setting. With the setting off, the snapshot reads as before (it calls a cloud session on an E2E
  account `e2e`), so this changes only with `CODE_E2E_ANYWHERE` on.

## Web turns

The web app holds no chat key, and stays that way (owner decision above: a page the portal serves
can't protect a key from the portal). It still needs to send to an encrypted session no Mac is
running. A web turn does that without giving the portal anything at rest and without letting the
web read anything it didn't send.

- **What the page does** (`src/portal/pages/code-session.ts`, plain WebCrypto). When the session is
  sealed, no Mac runs it, and the snapshot says `e2eWeb`: it makes a **web turn key**, 32 bytes from
  `crypto.getRandomValues`, id `w_` + 16 base64url characters, keeps it in `sessionStorage` for
  this tab (at most 50 per session), and sends the message **in the clear over TLS** with
  `webTurn: { turnKid, turnKey, history }`. `history` is what this tab can read: turns it sent
  (opened with their keys) and plain messages, user and assistant, the new message last (same
  limits as a cloud turn). No images.
- **What the portal does** (`e2e-turn.ts` `webTurnKeyFrom`, `code-failover.ts` `e2eWebTurn`). It
  wraps the web turn key to **each active E2E device** of the account (at most 20, from
  `portal_chat_e2e_devices`): a fresh ephemeral P-256 key, ECDH with the device's public key,
  `KEK = HKDF-SHA256(shared, salt = epk ‖ device public key, info)`, AES-256-GCM of the 32 bytes,
  with `info = AAD = edgecoder-chat-e2e/v1:web-turn-wrap:<conversationId>:<deviceId>:<turnKid>`.
  This is the v1 device wrap's shape under its own label, so a web turn wrap can never pass for a
  chat key wrap. It seals the message itself under the web turn key (an ordinary message envelope,
  role `user`, `extra.via = "web"`) and adds `pw: { <deviceId>: { epk, n, c } }`; the cloud's
  replies are sealed the same way. The key and history are kept in memory exactly like a device's
  turn key (dropped when the turn starts; never written; lost on a restart, with the same note).
  Refused: the setting off (409 `e2e`), no active device (409 `no_devices`: nothing could ever open
  it), a history whose last entry isn't the message (400), the Mac back (409 `agent_connected`: the
  page sends it to the Mac as usual), the cloud blocked (409, the reason), or **something sealed
  still waiting** (409 `e2e_waiting`): sealed messages kept for the Mac, or another turn's key
  waiting here. The web can't read those, so its turn would run ahead of them without them and the
  order would change (or it would replace a device's waiting turn). The blocked and rate checks run
  before any wrapping. The device list for wrapping is read fresh each time; the snapshot's
  `e2eWeb` flag uses a copy at most 30 seconds old.
- **Never kept for a Mac.** A Mac's app runs only messages a device sealed under the chat key (its
  provider can run anything on that machine), so a web turn runs in the cloud or not at all. It also
  doesn't clear the sealed messages devices left for the Mac (the web couldn't read them, so they
  weren't in its history). And the Mac checks it itself: the desktop's inbox (`session-e2e-sync.ts`
  `applyInbox`, `sealedByDevice`) drops any waiting message whose key id is `t_` or `w_` or that
  carries `w` or `pw`, and the provider's `/v1/ide/code/remote/e2e-inbox` refuses one too, so a
  database writer or a hostile portal can't get a web-turn message run on a Mac.
- **Only the portal writes them.** The shared client envelope schema (`chat-e2e.ts`
  `messageEnvelope`, used by conversation sync and the Code commands) refuses `pw` and a `w_` id:
  a client, or someone holding a stolen web session cookie, can't push one into any chat. The
  portal's own appendE2E writes them (`anyMessageEnvelope` is the full shape).
- **Reading them back.** Devices open `w_` envelopes with their own device key (desktop
  `chat-e2e-crypto.ts` `unwrapWebTurnKey` / `keysFor`, iOS `ChatE2ECrypto.unwrapWebTurnKey`), for
  both the person's message and the replies, **only in a Code session's account copy** (desktop
  `openAccountItem` passes `webTurns`; iOS passes the device only from `CodeSessionE2E.open`). In
  any other chat a `w_` message is refused and stays the placeholder. The person's message shows as
  "You (web)" on the desktop and the iPhone. The page opens the turns this tab sent with the keys
  it kept; everything else stays the placeholder there. Shared vectors:
  `tests/security/fixtures/chat-e2e-web-turn-vectors.json` (made by the portal's code, checked by
  the desktop's, the page's and the iPhone's).
- **What this changes in the threat model.** Nothing for what's stored: the database holds only
  ciphertext and wraps. The portal sees a web turn's text and the history the page sent, as it sees
  any cloud turn. One new thing: a `w_` message is **only as trusted as the portal** (anyone who
  knows a device's public key, which the portal does, can make a `pw` wrap). A hostile portal could
  therefore add messages, including "user" ones, to an encrypted session's history under a `w_`
  key, which a device-turn `t_` key doesn't allow for user messages. Limits: only in Code sessions,
  shown as "You (web)", never run on a Mac (the Mac checks), and never accepted from a client (the
  sync and command routes refuse them). Such a message can become model context for a later cloud
  turn a device sends, as a `t_` reply already could. Before, a hostile portal could
  already make up replies under a turn key it was given; it couldn't make up a user message.
- **Post-quantum.** The `pw` wraps are classic P-256 only: someone who records them and later
  breaks P-256 opens that one turn (never a chat key). A v2 (`kct`, ML-KEM-768) web turn wrap for
  devices with a certified ML-KEM key is possible on Node 24.7+ (`node:crypto` ML-KEM), not built.

## What breaks or changes when E2E is on

- **Web app history:** E2E chats list as "Encrypted chat" and messages read "[End-to-end encrypted:
  open this chat in the EdgeCoder app …]". The web app can't rename (409 `e2e_chat`) or continue them:
  web chat sends history to the model from the portal, which can't read it. A Code session's sealed
  messages read the same on the web's Code page; while its Mac is away the web can't rename it, and
  sends to it only as a web turn (`CODE_E2E_ANYWHERE`; it reads back only the turns that tab sent).
- **Cloud workspaces:** an E2E Code session continues in the cloud only for turns a device with the
  key sends with a turn key ("Cloud turns") or the web sends as a web turn; everything stored stays
  sealed. With `CODE_E2E_ANYWHERE` on, sessions can also start in the cloud. Plain E2E chats don't.
- **Web chat itself is not E2E** and can't be: the portal runs the inference for web chat.
- **iOS:** with the switch on, an approved (or recovered) iPhone opens E2E chats when it pulls them
  and shows their real titles; placeholders it stored earlier are replaced once they open. It seals
  what it pushes exactly as the desktop does (same envelope, AAD and labels; message content and
  `extra` in one envelope, the title as `e2eTitle`; it sends no meta). A change of mode, or a plain
  message or title pulled while on, is sent again sealed with a newer time. An iPhone without the
  current key sends nothing and says so above the message box ("Not synced: approve this iPhone
  for end-to-end encryption in Settings."); it never sends plaintext and never sends back a
  placeholder it couldn't open. Without the switch it behaves as before (placeholders; its pushes
  are refused with 409 `e2e_required` and retried).
- **iPhone chats the portal runs** (the iPhone's chat API path: your machines or the network,
  through `/portal/api/chat`): the portal must read the history to run the model, so these follow
  the web-chat rule above, not E2E. While E2E is on the iPhone doesn't make them synced chats
  (`ensureRemote` declines, and a chat that ran on the portal under its own id before E2E moves to a
  new one): each runs as a web chat (`source` null), which the portal keeps encrypted at rest only
  and devices don't sync, and the first reply says "Runs on EdgeCoder's servers, so this chat isn't
  end-to-end encrypted or synced." Without this, the portal would write plain turns into a synced
  chat (refused for E2E chats with 409 `e2e_chat`). Chats run on the iPhone itself, over Bluetooth
  or by the coordinator directly sync sealed as usual.
- **Improvement-sharing feed:** already excludes synced chats (`source IS NOT NULL`); now also excludes
  any message with an envelope.
- **Server-side search:** none exists over chats today; with E2E none is possible. Search has to run on
  devices over their local copies.
- **Old desktop builds** (or a build without the switch): their plaintext pushes are refused with 409
  `e2e_required`; they keep the chat locally and retry. Encrypted messages come back from the portal
  with the placeholder text as `content`, so builds from before this change show the placeholder;
  builds with this change and no key leave them out.
- **Support:** the operator can no longer read a chat to debug sync. A lost recovery code plus lost
  devices means those chats are gone.

## Database change (needs owner approval)

Written like #689: an inline, idempotent migration in the store (`migrateChatE2E`, called from
`PortalStore.migrate()`). Only new nullable/defaulted columns and three new tables; no rewrite of
existing rows.

- `portal_users`: `chat_e2e BOOLEAN NOT NULL DEFAULT FALSE`, `chat_e2e_key_id TEXT`, `chat_e2e_off_proof TEXT`
- `portal_messages`: `e2e TEXT` (the envelope JSON)
- `portal_conversations`: `e2e_title TEXT`, `e2e_meta TEXT`
- `portal_chat_e2e_keys` (user, key id, commitment, endorser key id, endorsement)
- `portal_chat_e2e_devices` (user, device id, public key, label, status, certificate)
- `portal_chat_e2e_wraps` (user, key id, recipient `device:<id>`, `recovery` or `passkey:<credential id>`, wrapped key)
- Post-quantum wraps: `portal_chat_e2e_devices` gains three nullable columns, `kem_public_key`,
  `kem_cert`, `kem_cert_key_id` (inline `ADD COLUMN IF NOT EXISTS`, no rewrite). v2 wraps go in the
  same wraps table. **Needs owner approval** like the rest of this schema.

All three tables are in the account-delete plan. Passkey recovery added **no** schema change: its
wraps are rows in `portal_chat_e2e_wraps` with recipient `passkey:<base64url credential id>`, and
the credential id and PRF salt travel inside the stored wrap JSON (`cid`, `s`).

## API (portal)

```
GET    /me/chat-e2e?deviceId=…            status: setting, current key, keys, devices, this device's wraps
PUT    /me/chat-e2e { chatE2E, offProof? } on (needs a key) / off (with a key holder's proof)
POST   /me/chat-e2e/devices                register a device (pending)
POST   /me/chat-e2e/keys                   a new current key with wraps, certificates and recovery wraps
POST   /me/chat-e2e/devices/:id/approve    wraps and certificate for a device
PUT    /me/chat-e2e/devices/:id/kem        a device's ML-KEM-768 key and its certificate (post-quantum wraps)
DELETE /me/chat-e2e/devices/:id            revoke a device
GET    /me/chat-e2e/recovery               the recovery-code wraps
GET    /me/chat-e2e/passkeys               recovery passkeys: credential id, PRF salt, wraps
GET    /me/chat-e2e/account-passkeys       the account's sign-in passkey credential ids (setup offers only these)
PUT    /me/chat-e2e/passkeys/:credentialId every wrap for one passkey (replaces its old ones; one salt);
                                           409 not_account_passkey for a passkey that isn't the account's
DELETE /me/chat-e2e/passkeys/:credentialId remove passkey recovery for that passkey
PUT    /portal/api/conversations/:id/sync  messages may carry `e2e` (content "", no extra); `e2eTitle`, `e2eMeta`
GET    /portal/api/conversations/:id/sync  returns envelopes untouched
```

The portal checks shapes and sizes only (base64url, lengths, versions); it never decrypts. For
passkey wraps it also checks that every wrap names the passkey in the path, they share one salt,
and each key id exists. `GET /me/chat-e2e` lists recovery passkeys and the key ids each covers
(`passkeys`), so devices can tell when one doesn't cover the current key.

## iOS (implemented, behind the switch) and the web (not implemented)

- **iOS has:** the device key (Secure Enclave where available); the same HKDF labels and AAD strings
  (CryptoKit `HKDF<SHA256>`, `AES.GCM`, `HMAC<SHA256>`, checked against the shared vectors);
  register, show the safety code, accept a key only for the commitment shown (or one endorsed by a
  key it trusts); recovery-code entry; approve other devices; passkey recovery (iOS 18+); open
  envelopes on pull; seal what it pushes; turn E2E on (recovery code shown once, "I saved it", as
  on the desktop) and off (with the off proof); remove a device (rotation, new recovery code).
- **Web:** the same in WebCrypto, with the device key in IndexedDB. But since the portal serves the
  page, web E2E only protects against database leaks, not the portal. Options: leave the web without
  access (today's implementation), or add a web client knowing that limit.

## Open questions for the owner

1. **Recovery method:** decided: the recovery code and passkeys on iOS 18+ (implemented); removing a
   device on the desktop offers to remove recovery passkeys too (implemented). Still open: should
   turning E2E on require the owner to type the code back before it counts as saved? (Neither app
   does today.)
2. **Web app access:** keep E2E chats unreadable on the web (implemented), or build a web client that
   only protects against database leaks?
3. **Default:** should E2E stay opt-in per account, or become the default once iOS supports it?
4. **Padding:** pad envelopes to size buckets to hide message lengths (costs storage), or not (current)?
5. **Device key storage on desktop:** move the device key into the macOS keychain / Secure Enclave
   through a Tauri command before release?
6. **Approve the DB change** above (passkey recovery adds none).
7. **iOS pushes while E2E is on:** decided and built: the iPhone seals its pushes. Chats the portal
   runs from the iPhone are web chats while E2E is on (above): keep that, or keep them on the phone
   only (no portal copy at all, which means no portal-run models while E2E is on)?
8. **Which passkeys:** decided and built: only the signed-in account's passkeys.
9. **Web turns** (`CODE_E2E_ANYWHERE`, off): approve the design above, in particular that a `w_`
   message is only as trusted as the portal (it can add "web" messages to an encrypted session's
   history, never run them on a Mac). Keep the web turn key in `sessionStorage` (this tab only, as
   built), in memory only (lost on reload), or in `localStorage` (readable after a restart, a key at
   rest in the browser)? Add v2 (ML-KEM) web turn wraps?
10. **Web turn history:** the page sends only what it can read (its own turns and plain messages),
   so a web turn in a long encrypted session runs without the earlier encrypted turns. Keep that, or
   have an online device answer for the history (a new channel), or keep the last turn's history in
   portal memory a little longer (a retention change)?
