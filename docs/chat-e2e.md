# End-to-end encryption for synced chats

Status: **design for owner review; implemented on desktop behind a switch that is off by default.**
Nothing changes for anyone until the account setting `chatE2E` is turned on, and the desktop
toggle that turns it on is hidden unless the build has `VITE_CHAT_E2E=1` or the dev switch
`localStorage["edgecoder-dev-chat-e2e"] = "1"` is set (restart after setting it).

Code: `desktop/src/lib/chat-e2e-crypto.ts` (primitives), `desktop/src/lib/chat-e2e.ts` (keys and
devices), `desktop/src/lib/chat-cloud.ts` (sync), `src/portal/chat-e2e.ts` and
`src/portal/routes/chat-e2e.ts` (storage only), `src/portal/conversation-sync.ts` (envelopes).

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
 ├─ wrapped per device  (ECDH P-256 + HKDF + AES-GCM to the device's public key)
 └─ wrapped for recovery (HKDF from the 160-bit recovery code + AES-GCM)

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
  keychain / Secure Enclave via a Tauri command is a later hardening step. On iOS use CryptoKit
  `P256.KeyAgreement.PrivateKey` in the keychain (Secure Enclave where available).
- **Trust.** A device uses a chat key only when it trusts that key's commitment:
  (a) it made the key; (b) the owner compared the safety code while approving this device, and the key
  it then received matches the commitment that code was shown for; (c) the recovery code opened it
  (AES-GCM authenticates, the portal can't forge it); or (d) a key it already trusts endorsed it (a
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

Or, with no other device: type the **recovery code**. It opens every key; the device then approves
itself.

### Recovery: recovery code vs passkey PRF

What exists: passkeys for sign-in on the web (`src/portal/routes/passkey.ts`, `@simplewebauthn/server`,
no extensions requested) and on iOS (`ios/.../Auth/PasskeyManager.swift`, ASAuthorization, deployment
target iOS 17). The desktop has no passkey flow (its webview can't do WebAuthn; it sends people to the
web for passkey steps). Nothing uses the PRF extension today.

PRF (the WebAuthn `prf` extension, CTAP `hmac-secret`) would give a per-passkey secret that could wrap
the chat key. Limits:
- desktop can't use it at all today;
- iOS needs iOS 18 (`ASAuthorizationPublicKeyCredentialPRFAssertionInput`) and synced passkeys;
- browsers: recent Chrome/Edge and Safari 18+; support from security keys and password managers varies;
- each passkey gives a different secret, so each needs its own wrap, and a deleted passkey loses its wrap;
- on the web, the page that calls WebAuthn is served by the portal, so a hostile portal could serve
  code that takes the PRF output. It protects against a database leak, not against the portal.

**Implemented:** the printed recovery code (works everywhere, survives losing every device, and the
portal can't forge or use it). **Recommended later:** passkey PRF on iOS 18+ as a convenience
alongside the code, not instead of it.

## Lost devices and rotation

Remove a device (Settings → End-to-end encryption → Remove): the portal marks it revoked and deletes
its wraps, and the removing device **rotates**: a new chat key, endorsed by the current one, wrapped
only for active devices whose certificates verify, plus a **new recovery code** covering every key.
New messages use the new key. Old messages stay under their old keys (the lost device had them
already; re-encrypting history wouldn't take them back). Devices keep old keys to read old messages.

The lost device can't follow the rotation (no wrap, and it is never endorsed to it). A revoked device id
can't register again; the app starts over as a new, unapproved device.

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

## What breaks or changes when E2E is on

- **Web app history:** E2E chats list as "Encrypted chat" and messages read "[End-to-end encrypted:
  open this chat in the EdgeCoder app …]". The web app can't rename (409 `e2e_chat`) or continue them:
  web chat sends history to the model from the portal, which can't read it.
- **Web chat itself is not E2E** and can't be: the portal runs the inference for web chat.
- **iOS:** until it implements the client below, it sees placeholders like the web app.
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
- `portal_chat_e2e_wraps` (user, key id, recipient `device:<id>` or `recovery`, wrapped key)

All three tables are in the account-delete plan.

## API (portal)

```
GET    /me/chat-e2e?deviceId=…            status: setting, current key, keys, devices, this device's wraps
PUT    /me/chat-e2e { chatE2E, offProof? } on (needs a key) / off (with a key holder's proof)
POST   /me/chat-e2e/devices                register a device (pending)
POST   /me/chat-e2e/keys                   a new current key with wraps, certificates and recovery wraps
POST   /me/chat-e2e/devices/:id/approve    wraps and certificate for a device
DELETE /me/chat-e2e/devices/:id            revoke a device
GET    /me/chat-e2e/recovery               the recovery-code wraps
PUT    /portal/api/conversations/:id/sync  messages may carry `e2e` (content "", no extra); `e2eTitle`, `e2eMeta`
GET    /portal/api/conversations/:id/sync  returns envelopes untouched
```

The portal checks shapes and sizes only (base64url, lengths, versions); it never decrypts.

## What iOS and the web would need (not implemented)

- **iOS:** P256 key agreement key in the keychain (Secure Enclave where available); the same HKDF
  labels and AAD strings (CryptoKit `HKDF<SHA256>`, `AES.GCM`, `HMAC<SHA256>`); register, show the
  safety code, accept a key only for the commitment shown, recovery-code entry; open envelopes in the
  chat history views; approve other devices. Optional later: passkey PRF on iOS 18+.
- **Web:** the same in WebCrypto, with the device key in IndexedDB. But since the portal serves the
  page, web E2E only protects against database leaks, not the portal. Options: leave the web without
  access (today's implementation), or add a web client knowing that limit.

## Open questions for the owner

1. **Recovery method:** recovery code only (implemented), or also passkey PRF on iOS 18+ later?
   And should turning E2E on require the owner to type the code back before it counts as saved?
2. **Web app access:** keep E2E chats unreadable on the web (implemented), or build a web client that
   only protects against database leaks?
3. **Default:** should E2E stay opt-in per account, or become the default once iOS supports it?
4. **Padding:** pad envelopes to size buckets to hide message lengths (costs storage), or not (current)?
5. **Device key storage on desktop:** move the device key into the macOS keychain / Secure Enclave
   through a Tauri command before release?
6. **Approve the DB change** above.
