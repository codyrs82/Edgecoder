# Post-quantum cryptography

Status: **Phase 1 in progress** (December 2026). This page lists every place EdgeCoder uses
cryptography, says what a large quantum computer would break in each, and sets out the order we
move them to post-quantum (PQ) algorithms. Facts about third-party support were checked on
2026-12-03; sources are listed at the end.

## Why now, and what "quantum-safe" means here

A cryptographically relevant quantum computer (CRQC) would break every public-key algorithm we use
(X25519, Ed25519, ECDSA/ECDH P-256, secp256k1, RSA) using Shor's algorithm. It does not break
symmetric crypto or hashes in a practical sense: Grover's algorithm only halves the effective key
length, so AES-256, SHA-256, HMAC-SHA256 and scrypt keep about 128 bits of security, which is still
plenty.

There are two different risks:

- **Harvest now, decrypt later (class A).** An attacker who records encrypted traffic or ciphertext
  today can decrypt it once a CRQC exists. This is the urgent one: data that must stay secret for
  years is already exposed if it travels under classical key exchange. The fix is a hybrid key
  exchange (classical plus ML-KEM), which costs little and is widely supported now.
- **Forged signatures (class B).** A CRQC could forge signatures under keys that are still trusted
  when it exists. Signatures made and checked today can't be forged after the fact, so this only
  matters for keys that live a long time: release-signing keys, pinned registry and coordinator
  keys, and identity keys. The fix is hybrid signatures (Ed25519 plus ML-DSA) with a period where
  both are checked, then rotating the classical-only keys out.

NIST finalized ML-KEM (FIPS 203), ML-DSA (FIPS 204) and SLH-DSA (FIPS 205) in August 2024. NIST IR
8547 deprecates quantum-vulnerable public-key algorithms after 2030 and disallows them after 2035.
We use **hybrid** constructions throughout (classical plus PQ, secure if either holds), so a flaw in a
young PQ implementation can't make us weaker than we are today.

## Classes

| Class | Meaning | Urgency |
|---|---|---|
| **A** | Confidentiality under public-key key exchange: recordable now, decryptable later | High: fix first |
| **B** | Long-lived signature or identity key: forgeable once a CRQC exists, while the key is still trusted | Medium: plan, add hybrid, rotate |
| **C** | Symmetric, hash or short-lived: fine (Grover margin only) | None beyond keeping 256-bit keys |
| **D** | Controlled by a third party or protocol: we can only choose versions and settings | Watch |

## Inventory

File and line references are to `main` at the time of writing.

### Transport (TLS)

| Where | Algorithm today | Key lifetime | If broken by a CRQC | Class |
|---|---|---|---|---|
| Node clients and servers: agents to coordinators, portal to coordinators, coordinator to peers and LND, web tool fetches (undici `request` across `src/`, built-in `fetch`, `node:https`; `src/economy/lightning.ts:266` pins LND's CA) | TLS 1.3. Before Phase 1, Node's `"auto"` groups. On Node 22.20+ (OpenSSL 3.5) that already offered X25519MLKEM768; Phase 1 makes the order explicit (`src/security/pq-tls.ts`) | Per connection (ephemeral) | Recorded sessions decrypt: task prompts and code, chat content, tokens in headers. Only if classical key exchange was negotiated | A |
| Production Node versions | Server images `node:26-bookworm-slim` (`deploy/docker/Dockerfile.server:7`, agent, GPU, anchor proxy); workspace `node:22` (`deploy/docker/Dockerfile.workspace:23`); installer pins Node 22.23.4 (`deploy/install.sh:53`); `engines` `>=22.12 <27` | n/a | Node below 22.20 has OpenSSL 3.0 and can't negotiate ML-KEM; `engines` still allows 22.12 | A |
| Fly.io edge (fly-proxy) terminating TLS for `*.fly.dev` and custom domains | Fly-managed. No public statement on PQ support | Per connection | As above, for any hop that ends at Fly's edge and not Cloudflare | D |
| Fly private network (edge to machine, machine to machine, `.internal`, Postgres) | Fly-managed; Fly describes its backhaul as WireGuard (Curve25519 + ChaCha20-Poly1305). Not re-checked | Per handshake | Recorded internal traffic decrypts. WireGuard's optional PSK would add PQ protection, but Fly doesn't expose it | D |
| Cloudflare edge, browser to Cloudflare (portal; coordinators moving behind it) | Hybrid X25519MLKEM768 for every TLS 1.3 client that offers it (on since 2022, no setting) | Per connection | Only clients without PQ support (old browsers, old Node) are exposed | D (OK) |
| Cloudflare to origin (Fly) | "Automatic key exchange" prefers X25519MLKEM768 when the origin offers it. It is on by default for all zones | Per connection | Classical unless Fly's edge supports ML-KEM (unverified) | D |
| iOS app: URLSession (`ios/EdgeCoderIOS`) | System TLS. iOS 26 offers X25519MLKEM768 by default; iOS 17 to 18 (deployment target 17.0) don't | Per connection | iPhones on iOS 17 or 18 use classical key exchange | A/D |
| Desktop webview (WKWebView on macOS) | System TLS (same stack as Safari) | Per connection | Classical before macOS 26 | D |
| Desktop Rust (`desktop/src-tauri`, Tauri updater through reqwest) | rustls 0.23.46 with the **ring** provider (`Cargo.lock`). ring has no ML-KEM groups | Per connection | Update and metadata downloads are classical (they are public data anyway; integrity comes from minisign) | A (low) |

### Our own envelopes and encryption

| Where | Algorithm today | Key lifetime | If broken | Class |
|---|---|---|---|---|
| Task payload envelope, coordinator to agent and back (`src/security/envelope.ts:117` deriveSharedKey, `:162` createTaskEnvelope; agent keys `src/swarm/worker-runner.ts`; coordinator root `envelope.ts:97` derived from `COORDINATOR_PRIVATE_KEY_PEM`) | X25519 ECDH, HKDF-SHA256, AES-256-GCM. Coordinator ephemeral key re-derived per subtask from a long-lived root | Agent X25519 key: process lifetime or longer. Root: as long as the coordinator key | Anyone who recorded envelopes (for example at a TLS-terminating edge or in logs) and later solves X25519 reads task inputs and results | A |
| Chat end-to-end encryption (`desktop/src/lib/chat-e2e-crypto.ts`, `ios/.../Chat/ChatE2ECrypto.swift`, server schema `src/portal/chat-e2e.ts:38-48`; design `docs/chat-e2e.md`) | Chat key: 32 random bytes; messages AES-256-GCM via HKDF. **Device wrap: ECDH P-256 + HKDF + AES-GCM.** Recovery wrap: HKDF from 160-bit recovery code. Passkey wrap: HKDF from WebAuthn PRF | Chat key and device keys: months to years | The portal (or a DB thief) holds every device wrap. Solving P-256 for one device's public key gives the chat key, and with it every synced chat, including Code session account copies (`src/portal/conversation-sync.ts`, `code_session`) | **A (highest)** |
| Chat at rest without E2E (`src/portal/chat-crypto.ts:89`, `enc:v1:`) | AES-256-GCM with `PORTAL_CHAT_KEY` | Long-lived symmetric | Nothing quantum-specific | C |
| BLE mesh sealed tasks (`src/mesh/ble/ble-seal.ts:86-110`; iOS `BLESeal` in `OfflineLedger.swift`, `BLEMeshManager.swift:74`) | X25519 (seal key derived from the device signing key), HKDF, AES-256-GCM, `v:1` | Device lifetime | Someone who recorded the radio traffic can later read nearby prompts and results | A (local range) |
| BLE request guard (`src/mesh/ble/ble-request-guard.ts:46`) | HMAC-SHA256 with the mesh token | Token lifetime | n/a | C |
| Nostr Wallet Connect and DMs (`src/economy/direct/nip44.ts:24`, `nip04.ts:13`) | secp256k1 ECDH + ChaCha20/HMAC (NIP-44) or AES-CBC (NIP-04) | Wallet key lifetime | Recorded NWC requests (invoices, amounts) decrypt | D (Nostr protocol) |
| Tax data (`src/portal/tax/seal.ts:59`), cloud-bot secrets (`src/portal/cloud-bots/secrets.ts:51`), direct-pay secret box (`src/economy/direct/secret-box.ts:22`), queue data at rest (`src/db/queue-data-codec.ts:82`), agent key file (`src/security/key-storage.ts:39,66`) | AES-256-GCM; PBKDF2 or HKDF key derivation | Long-lived symmetric | Nothing quantum-specific | C |

### Signatures and identity

| Where | Algorithm today | Key lifetime | If broken | Class |
|---|---|---|---|---|
| Agent request signing (`src/security/request-signing.ts:75,104`; iOS `Security/RequestSigner.swift`, `KeychainEd25519.swift`) | Ed25519 over a canonical string with body hash, nonce, timestamp | Agent identity: long-lived | Impersonate an agent: claim tasks, submit results, earn credits | B |
| Portal to coordinator and coordinator to portal service signing (`src/security/service-request-signing.ts:113,156,194,232`) | Ed25519 | Long-lived service keys | Impersonate the portal or a coordinator on internal routes | B |
| Portal action tokens (`src/security/portal-action.ts:124,154`) | Ed25519, `v:1` | Long-lived, rotatable (`PORTAL_ACTION_VERIFY_KEYS`) | Forge owner-approved actions | B |
| Coordinator identity and mesh signatures (`src/swarm/coordinator/context.ts:505`, `src/mesh/peer.ts:15,35,40`) | Ed25519 | Long-lived (`COORDINATOR_PRIVATE_KEY_PEM`) | Impersonate a coordinator in the mesh; forge ledger records it signs | B |
| Coordinator registry (`src/discovery/registry.ts:237,260`, pinned keys `DEFAULT_REGISTRY_PUBLIC_KEYS`) | Ed25519, `v:1`, pinned in clients | Years | Point agents at a malicious coordinator | **B (high)** |
| Settlement receipts (`src/economy/direct/receipts.ts:63,70,81`) | Ed25519 | Coordinator key | Forge payment receipts | B |
| Ledger hash chains and quorum records (`src/ledger/chain.ts:35`, `src/ledger/record.ts:23`, `src/ledger/quorum.ts:11`) | SHA-256 chains, Ed25519 signatures | Permanent history | Hashes are fine (C). Signatures on old records could be forged later, but Bitcoin anchoring fixes their time | B/C |
| Bitcoin anchoring (`src/economy/anchoring.ts`) | OP_RETURN of a SHA-256 root | Permanent | The hash commitment holds. Spending keys are Bitcoin's (D) | C/D |
| Model manifests (`src/security/manifest-verifier.ts:110,152`) | Ed25519, `v2` | Signer peer key | Serve a malicious model with a valid manifest | B |
| Nostr discovery and brand posts (`src/discovery/nostr.ts:84,112`, `src/social/nostr-brand.ts:89`); MCP agent identity (`packages/mcp-server/src/identity.ts:34`) | secp256k1 BIP-340 Schnorr (Nostr protocol) | Long-lived | Forge discovery announcements. Clients only take hints from them; trust comes from the signed registry | D |
| Agent release signing (`scripts/release/minisign.mjs`, verifier `src/install/release-verify.ts:53-59`, pinned keys `deploy/install.sh:43-44`, `src/install/release-key.ts`) | minisign Ed25519 (prehashed BLAKE2b), two pinned keys for rotation | Years | Ship a malicious agent update to every installer and auto-updater | **B (highest)** |
| Desktop updater (`desktop/src-tauri/tauri.conf.json:68`, tauri-plugin-updater) | minisign Ed25519 | Years | Ship a malicious desktop update | **B (highest)** |
| Apple code signing and notarization (`.github/workflows/desktop-release.yml`, iOS App Store) | Apple-controlled (ECDSA/RSA certificates) | Apple's | Apple's problem; we follow their changes | D |
| Passkeys / WebAuthn (`src/portal/routes/passkey.ts`) | ES256 / EdDSA, chosen by the platform authenticator | Credential lifetime | Forge a sign-in assertion. Needs PQ authenticators (FIDO work in progress) | D |
| Lightning and Bitcoin (LND `deploy/lnd-mainnet`, `src/economy/lightning.ts`, on-chain direct pay) | secp256k1 ECDSA/Schnorr; LND's own TLS and macaroons | Protocol | Steal funds whose public key is exposed. Protocol change needed (BIP-360 is a draft) | D |

### Secrets, tokens and hashes (all class C)

Password hashing: scrypt (`src/portal/portal-utils.ts:73`). TOTP: HMAC-SHA1 per RFC 6238
(`src/portal/totp.ts:58`); the secret is not exposed by a CRQC. Session, CLI and API tokens: random
bytes, stored as SHA-256 (`src/portal/routes/hosted.ts:45`, `src/portal/cli-login.ts:58`). OAuth
state cookies: HMAC-SHA256 (`src/portal/oauth-state-cookie.ts:57`). 2FA key derivation: HKDF
(`src/portal/account-security.ts:121`). Local attestation: HMAC (`src/trust/local-attest.ts:23`).
Grover reduces each by half at most. Rule: keep symmetric keys and random tokens at 256 bits, and
don't add new 128-bit keys.

### Summary by class

- **A (harvest now, decrypt later):** every TLS hop that negotiates classical key exchange (old Node,
  iOS before 26, Fly edge and private network, desktop rustls with ring); chat E2E device wraps (P-256);
  task envelopes (X25519); BLE sealed tasks (X25519).
- **B (long-lived signatures):** release and updater signing (minisign), the pinned registry key,
  coordinator identity, portal service and action keys, agent identity, model manifests, receipts,
  ledger record signatures.
- **C (fine):** AES-256-GCM at rest everywhere, scrypt, PBKDF2, HKDF, HMAC, TOTP, SHA-256 hash
  chains, random tokens.
- **D (third party or protocol):** Cloudflare edge (already hybrid), Fly edge and WireGuard, Apple
  TLS and code signing, passkeys, Nostr, Lightning and Bitcoin.

## Where PQ support stands (checked 2026-12-03)

- **Node.js.** Node 22.20.0+ bundles OpenSSL 3.5, whose default TLS groups put X25519MLKEM768 first.
  We confirmed locally that Node 22.22.3 (OpenSSL 3.5.6) and Node 26.12.0 negotiate
  `kex=X25519MLKEM768` with Cloudflare by default, through `node:https` and `fetch`, and that Node 20
  (OpenSSL 3.0) can't parse the group. `ecdhCurve` / `tls.DEFAULT_ECDH_CURVE` accept the OpenSSL 3.5
  group list syntax. **node:crypto** ML-KEM (`crypto.encapsulate`) and ML-DSA (`generateKeyPair('ml-dsa-65')`)
  exist from Node 24.6/24.7 and in Node 26, **not in Node 22** (checked: `ERR_INVALID_ARG_VALUE` on 22.22).
  WebCrypto ML-DSA and ML-KEM are in Node 24.7+, and hybrid `MLKEM768-X25519` in Node 26.10+.
- **undici:** connection options go to `tls.connect`, so the process default applies. Confirmed by
  `tests/security/pq-tls.test.ts`.
- **Cloudflare:** browser to edge is hybrid by default for TLS 1.3 clients. Cloudflare to origin uses
  "automatic key exchange", which prefers X25519MLKEM768 when the origin supports it. It is on for
  all zones. A strict "post-quantum hybrid" origin requirement exists (it returns 525 if the origin
  can't do it).
- **Fly.io:** no public statement on PQ TLS at fly-proxy (unverified). We have to test it ourselves
  (see Phase 1).
- **Apple:** iOS, iPadOS and macOS 26 offer X25519MLKEM768 by default in URLSession and Network.framework.
  CryptoKit has `MLKEM768`/`MLKEM1024`, `MLDSA65`/`MLDSA87` and HPKE `XWingMLKEM768X25519`, all from
  OS 26.0.
- **Browsers (WebCrypto):** Chromium has ML-KEM, ML-DSA and X-Wing in WebCrypto (origin trial in 151;
  listed as a web API in 154 beta). Stable default is unverified. WebKit is "neutral" with no
  implementation; Firefox has none. The web app can't rely on WebCrypto PQ yet.
- **JS library:** `@noble/post-quantum` 0.7.x has ML-KEM, ML-DSA, SLH-DSA and `ml_kem768_x25519`. It is
  **self-audited only** (0.6.1, April 2026) and makes no constant-time claim.
- **Rust:** rustls with **aws-lc-rs** supports X25519MLKEM768 (first with the `prefer-post-quantum`
  feature). The **ring** provider has no ML-KEM. reqwest 0.13's default TLS now uses aws-lc-rs.
  RustCrypto `ml-kem` / `ml-dsa` say they have never been independently audited.
- **minisign and the Tauri updater:** Ed25519 only. tauri-plugin-updater 2.10 verifies through
  `minisign_verify`. A PQ signature has to be our own detached check.
- **Standards:** RFC 10024 (ECDHE-MLKEM for TLS, X25519MLKEM768 = 0x11EC, August 2026). RFC 10073
  (composite ML-DSA, including `id-MLDSA65-Ed25519-SHA512`, November 2026). X-Wing is still an
  Internet-Draft. FIPS 206 (FN-DSA) is not final. HQC was selected in 2025, with a draft standard
  expected 2027. NIST IR 8547: deprecated after 2030, disallowed after 2035.
- **Bitcoin:** BIP-360 (now Pay-to-Merkle-Root) is a draft soft fork, not activated.

## Roadmap

### Phase 1: hybrid key exchange on every hop we control, and crypto agility (this PR, then ops)

Done in code:

1. `src/security/pq-tls.ts`: every process entry point imports `src/security/pq-tls-init.ts` first.
   It sets `tls.DEFAULT_ECDH_CURVE` to `*X25519MLKEM768:*X25519:P-256:P-384` when the runtime's
   OpenSSL accepts it (key shares for both hybrid and X25519, so a classical server costs no extra
   round trip). On older runtimes it leaves Node's default silently. `EDGECODER_TLS_GROUPS` overrides
   it (`auto` turns it off). This covers undici, `fetch`, `node:https` and any Node TLS listener.
2. Task envelopes and results carry `alg` (`x25519-hkdf-sha256-aes-256-gcm`). Verifiers refuse an
   identifier they don't know, and treat an absent one as the original, so older agents and
   coordinators keep working.
3. `src/security/signature-algs.ts`: the one list of signing key types our verifiers accept
   (Ed25519 today), used by the portal-action and registry verifiers. Our signatures are all
   `crypto.sign(null, …)`, so the algorithm comes from the key's OID, never from the message.
4. Tests: `tests/security/pq-tls.test.ts` (option set; handshakes with an ML-KEM-only, X25519-only and
   P-256-only local server; undici; Node 20 fallback skips) and `tests/security/crypto-agility.test.ts`.

Still to do in Phase 1 (operations and small follow-ups):

- Raise `engines` to `>=22.20` so no supported runtime lacks ML-KEM TLS (Node 22.20+ bundles
  OpenSSL 3.5). Move the workspace image and the installer to the latest 22.x security release
  (22.23.5). **Owner decision** (it drops support for older Node installs).
- Measure Fly's edge: `openssl s_client -groups X25519MLKEM768 -connect <app>.fly.dev:443` (with
  OpenSSL 3.5+). If Fly supports it, Cloudflare to origin is already hybrid. If not, ask Fly. Either
  way, put coordinators behind Cloudflare (in progress) so clients get hybrid TLS at the edge.
- Desktop Rust: switch rustls to the aws-lc-rs provider (`prefer-post-quantum`), or move reqwest to
  its 0.13 default TLS. This needs **Cargo.lock changes, which the owner must approve**. aws-lc-rs
  also needs a C toolchain (and CMake on some targets) in the release build.
- Report `pqTlsStatus()` on `/health` or in the startup log so a node running old Node shows up.
- Mesh forwarding (`src/mesh/forwarded-agent-envelope.ts`) rebuilds the result without `alg`. That
  is fine for the one algorithm today, but it must carry `alg` before Phase 2 algorithms ship.
- The agent request-signing verifier (`src/security/request-signing.ts`) accepts any key type Node
  can verify. It should check `isSupportedSignatureKey` when an agent registers its key, so the
  allowlist covers agent keys too.

### Phase 2: hybrid PQ for data at rest under public-key wraps (chat E2E, task payloads, BLE)

Target: **X25519 + ML-KEM-768** combined in a KEM combiner (X-Wing on Apple and Node 26 WebCrypto
`MLKEM768-X25519`, or our own HKDF combiner over both shared secrets with both ciphertexts and public
keys in the info string). The format is new and versioned.

- **Chat E2E (highest A).** Add a device key type `v:2` with an X25519 + ML-KEM-768 public key next to
  the P-256 one. New wraps go out as `deviceWrap v:2` (combined secret → HKDF → AES-256-GCM). Migration:
  each device re-wraps the current chat key to every approved device's v2 key the next time it
  opens the key list. Once every device has a v2 wrap, it deletes the v1 wraps. **Then rotate the chat
  key (a new kid)**, because any v1 wrap captured before deletion still exposes the old key. Old
  messages stay under old kids, which is the accepted limit: anything already recorded under P-256
  stays exposed to a future CRQC. Recovery-code and passkey-PRF wraps are symmetric (C) and stay.
  Server schema (`src/portal/chat-e2e.ts`): accept `v: 1 | 2` and larger public keys (ML-KEM-768
  public key 1184 bytes, ciphertext 1088 bytes).

  | Client | ML-KEM source | Minimum |
  |---|---|---|
  | iOS app | CryptoKit `MLKEM768` / X-Wing | **iOS 26** (deployment target is 17.0 today) |
  | macOS desktop (webview) | WebKit has no WebCrypto ML-KEM. Options: a Tauri command calling CryptoKit through Swift, or Rust `ml-kem` | macOS 26 for CryptoKit |
  | Web app | No cross-browser WebCrypto ML-KEM. `@noble/post-quantum` would work, but the web app isn't an E2E client by design | n/a |

  Devices that can't do v2 keep v1 until they update. The account shows whether every device is
  quantum-safe.
- **Task envelopes.** Agents publish an ML-KEM-768 public key next to `x25519PublicKey` at
  registration. The coordinator picks `alg: "x25519mlkem768-hkdf-sha256-aes-256-gcm"` for agents that
  published one: X25519 ECDH plus ML-KEM encapsulation, both secrets into HKDF, and the KEM
  ciphertext in the envelope. Requires `crypto.encapsulate` (Node 24.7+), so agents on Node 22
  either move to Node 26 (which the server images already run) or use `@noble/post-quantum`. The
  re-derivable ephemeral key design (`deriveEnvelopeEphemeralKeyPair`) needs a change: ML-KEM
  encapsulation is randomized, so the coordinator stores the KEM shared secret with the claim (or
  derives the encapsulation randomness from the root secret through ML-KEM's deterministic
  `encapsulate(seed)` API, if we accept that).
- **BLE seal.** `v:2` sealed tasks with an ML-KEM-768 key next to the X25519 seal key. A larger
  ciphertext (about 1.1 KB) costs a few extra BLE frames per request.

### Phase 3: hybrid signatures for long-lived keys, a period that checks both, then require them

Target: **Ed25519 + ML-DSA-65**, both signatures over the same message (the RFC 10073 composite shape
`id-MLDSA65-Ed25519-SHA512`, or simply two detached signatures). Valid only if both verify.

1. **Release signing (agents) and the desktop updater.** Next to `SHA256SUMS.minisig` (Ed25519),
   publish `SHA256SUMS.mldsa` (ML-DSA-65 over the same bytes and the trusted comment). Pin the
   ML-DSA public key in `deploy/install.sh`, `src/install/release-key.ts` and the desktop app.
   - Rollout: dual-verify (accept when the minisign signature verifies; also check ML-DSA when present
     and fail if it is present but wrong) → after every supported installer has the pinned key,
     require both.
   - The Tauri updater can't check ML-DSA itself, so the desktop app checks the detached signature
     in a Rust pre-install hook before handing the bundle to the updater. This needs an ML-DSA crate
     or CryptoKit on macOS 26.
   - The installer's verifier runs on the pinned Node 22, which has no ML-DSA, so it needs Node 24.6+ or
     `@noble/post-quantum`.
2. **Registry and coordinator identity.** Registry documents get a `signatures: [{ alg, keyId, sig }]`
   array (format `v:2`). Clients accept v2 when every pinned key type present verifies, and keep
   reading v1 during the transition. Coordinator keys gain an ML-DSA half, and mesh and service
   signatures follow the same two-signature rule. Add `ml-dsa-65` to `SIGNATURE_KEY_TYPES` once every
   verifier runs Node 24.6+ (the server images already run Node 26).
3. **Agent identity and request signing.** Agents register a second (ML-DSA-65) key. ML-DSA-65
   signatures are 3,309 bytes (verified on Node 26), so a per-request header is large but workable
   (about 4.4 KB base64). Alternatively sign only registration and session establishment with
   ML-DSA, and use short-lived Ed25519 session keys certified by it. The second option is preferred:
   it keeps per-request overhead the same. iOS needs iOS 26 for CryptoKit `MLDSA65`.
4. **Portal action tokens, receipts, model manifests:** same pattern, with versioned (`v:2`) payloads
   carrying both signatures.

Then rotate out every Ed25519-only long-lived key.

## Out of our hands, and what to watch

- **Lightning and Bitcoin.** secp256k1 is protocol-level. What we can do now:
  - Never reuse addresses. Keep on-chain treasury funds in addresses whose public key has never been
    revealed (P2WPKH, not P2TR key-path or P2PK).
  - Don't publish xpubs or descriptors.
  - Sweep long-lived balances to fresh addresses.
  - Track BIP-360 (P2MR) and its separate PQ-signature BIP.
  - Lightning channel funding outputs reveal keys when they close; there is no PQ guidance for
    Lightning yet.
- **Passkeys and WebAuthn:** waiting on PQ authenticators (FIDO and platform vendors). TOTP and
  recovery codes remain.
- **Apple code signing and App Store**, **Cloudflare**, **Fly.io**: follow vendor changes. Ask Fly about
  PQ at fly-proxy and WireGuard PSK.
- **Nostr:** secp256k1 by protocol. Nostr is used for discovery hints only; trust stays with the
  signed registry.
- **Watch list:** WebKit WebCrypto ML-KEM; Chromium stable ML-KEM; Node 22 never gaining node:crypto
  ML-KEM (plan on Node 26); FIPS 206 (FN-DSA, smaller signatures); an independent audit of
  `@noble/post-quantum`; X-Wing RFC.

## Owner decisions needed

1. **Minimum iOS version for PQ features.** PQ chat E2E on iPhone needs iOS 26 (CryptoKit ML-KEM).
   Options: raise the deployment target from 17.0 to 26 for PQ features, or keep 17 and leave older
   iPhones on P-256 wraps (shown in the device list).
2. **New dependencies (lockfile changes):**
   - `@noble/post-quantum` (JS ML-KEM and ML-DSA for Node 22 agents and the installer; self-audited only).
   - Rust `rustls` `aws-lc-rs` + `prefer-post-quantum` features, or reqwest's default TLS, for the
     desktop app (adds aws-lc-sys; needs a C toolchain in CI).
   - Possibly RustCrypto `ml-dsa` for the desktop updater's pre-install check (unaudited) versus
     CryptoKit through Swift (macOS 26 only).
3. **Raise `engines.node` to `>=22.20`** (or to Node 24 or 26 for agents, which also brings node:crypto
   ML-KEM and ML-DSA for Phases 2 and 3).
4. **Chat-key rotation after the v2 migration.** It makes every device re-wrap and is the only way to
   stop already-captured P-256 wraps from exposing future messages.
5. **Whether to require PQ origin TLS at Cloudflare** ("post-quantum hybrid" requirement) once Fly
   is confirmed to support it. If Fly doesn't support it, that requirement would cause 525 errors.

## Sources (checked 2026-12-03)

- Node 22.20.0 (OpenSSL 3.5.2), 2025-09-24: https://nodejs.org/en/blog/release/v22.20.0
- Node 22.23.4 (OpenSSL 3.5.9), 2026-10-21: https://nodejs.org/en/blog/release/v22.23.4
- Node crypto (ML-KEM/ML-DSA, v24.6/24.7): https://nodejs.org/docs/latest-v24.x/api/crypto.html
- Node WebCrypto (ML-KEM/ML-DSA; hybrid KEMs in v26.10): https://nodejs.org/api/webcrypto.html
- Node TLS (`ecdhCurve`, `DEFAULT_ECDH_CURVE`): https://nodejs.org/docs/latest-v24.x/api/tls.html
- OpenSSL 3.5 release notes (default keyshares): https://openssl-library.org/news/openssl-3.5-notes
- Cloudflare PQ support table (updated 2026-06-24): https://developers.cloudflare.com/ssl/post-quantum-cryptography/pqc-support/
- Cloudflare PQ overview (updated 2026-07-03): https://developers.cloudflare.com/ssl/post-quantum-cryptography/
- Cloudflare PQ to origin (updated 2026-11-23): https://developers.cloudflare.com/ssl/post-quantum-cryptography/pqc-to-origin/
- Cloudflare changelog, automatic origin key exchange (2026-07-21): https://developers.cloudflare.com/changelog/post/2026-07-21-automatic-origin-key-exchange/
- Fly.io community thread, no staff answer (2026-07): https://community.fly.io/t/post-quantum-cryptography/28254
- Apple, quantum-secure TLS in iOS 26: https://support.apple.com/en-gb/122756
- Apple Platform Security, quantum-secure cryptography (2026-01-28): https://support.apple.com/en-au/guide/security/quantum-secure-cryptography-apple-devices-secc7c82e533/web
- CryptoKit MLKEM768: https://developer.apple.com/documentation/cryptokit/mlkem768
- CryptoKit quantum-secure workflows (X-Wing HPKE): https://developer.apple.com/documentation/cryptokit/enhancing-your-app-s-privacy-and-security-with-quantum-secure-workflows
- WICG Modern Algorithms in WebCrypto: https://wicg.github.io/webcrypto-modern-algos
- Chrome 154 beta (2026-09-02): https://developer.chrome.com/blog/chrome-154-beta
- @noble/post-quantum 0.7.1: https://jsr.io/@noble/post-quantum/0.7.1/README.md
- rustls aws-lc-rs provider and defaults: https://docs.rs/crate/rustls/latest/source/src/crypto/aws_lc_rs/mod.rs
- rustls ring provider (no ML-KEM): https://docs.rs/crate/rustls/latest/source/src/crypto/ring/mod.rs
- reqwest 0.13 features: https://docs.rs/crate/reqwest/latest/source/Cargo.toml.orig
- RustCrypto ml-kem: https://docs.rs/crate/ml-kem/latest/ ; ml-dsa: https://docs.rs/ml-dsa
- tauri-plugin-updater 2.10.1 (minisign_verify): https://docs.rs/crate/tauri-plugin-updater/2.10.1/source/src/updater.rs
- RFC 10024, ECDHE-MLKEM for TLS 1.3: https://datatracker.ietf.org/doc/rfc10024/
- Composite ML-DSA (RFC 10073): https://datatracker.ietf.org/doc/draft-ietf-lamps-pq-composite-sigs/
- X-Wing KEM draft: https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/
- NIST HQC selection (2025-03): https://www.nist.gov/news-events/news/2025/03/nist-selects-hqc-fifth-algorithm-post-quantum-encryption
- NIST IR 8547 final (reported 2026-10-28): https://www.helpnetsecurity.com/2026/10/28/nist-post-quantum-cryptography-migration-roadmap/
- BIP-360 (P2MR): https://github.com/bitcoin/bips/blob/master/bip-0360.mediawiki

Local checks (2026-12-03, this machine): `kex=X25519MLKEM768` from Cloudflare's `/cdn-cgi/trace`
with Node 22.22.3 and 26.12.0 defaults; `kex=X25519` when restricted to X25519. node:crypto
`generateKeyPairSync('ml-dsa-65')` fails on 22.22.3 and works on 26.12.0 (3,309-byte signatures).
Node 20.20.2 (OpenSSL 3.0.19) rejects the hybrid group.
