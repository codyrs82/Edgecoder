import CryptoKit
import Foundation

// End-to-end encrypted chats (docs/chat-e2e.md): the CryptoKit port of the desktop's primitives
// (desktop/src/lib/chat-e2e-crypto.ts). The AAD strings, HKDF labels and envelopes are the wire
// format: they must match the TypeScript byte for byte. ChatE2EVectorsTests checks this file
// against tests/security/fixtures/chat-e2e-vectors.json, which the desktop's tests make and check.
//   AES-256-GCM (96-bit nonce, 128-bit tag), HKDF-SHA256, ECDH P-256, HMAC-SHA256, SHA-256.

enum ChatE2EError: Error, Equatable {
    case decryptFailed, badEnvelope, unknownKey, commitMismatch, badRecoveryCode, badPasskey
}

/// An encrypted message, title or meta (`t` only on messages), or a recovery wrap.
struct ChatE2EEnvelope: Codable, Equatable {
    var v: Int = 1
    let kid: String
    var t: Int64?
    let n: String
    let c: String
    /// A cloud turn's reply (docs/chat-e2e.md "Cloud turns"): `kid` is the one-time turn key's
    /// (`t_…`), and this is that key wrapped under a chat key. Never on what a device seals.
    var w: ChatE2ETurnKeyWrap? = nil
    /// A web turn (docs/chat-e2e.md "Web turns"): `kid` is the key the web app made (`w_…`), and this
    /// is that key wrapped by the portal for each of the account's devices, by device id.
    var pw: [String: ChatE2EWebTurnWrap]? = nil

    /// The chat key it takes to open this (a cloud reply's: the one its turn key is wrapped under).
    /// A web turn needs none (it opens with this iPhone's device key): nil.
    var chatKid: String? { kid.hasPrefix("w_") ? nil : (w?.kid ?? kid) }
}

/// A web turn's key wrapped for one device (ECIES to its P-256 key; the portal's e2e-turn.ts wrapWebTurnKey).
struct ChatE2EWebTurnWrap: Codable, Equatable {
    let epk: String
    let n: String
    let c: String
}

/// This iPhone's device key, for opening web turns (their keys are wrapped to device keys).
struct ChatE2EThisDevice {
    let deviceId: String
    let key: ChatE2EDeviceKey
}

/// A turn key wrapped under a chat key (docs/chat-e2e.md "Cloud turns"): its 32 bytes under AES-GCM.
struct ChatE2ETurnKeyWrap: Codable, Equatable {
    var v: Int = 1
    let kid: String
    let n: String
    let c: String
}

/// Turn keys opened from cloud replies' wraps, per conversation and turn key (opened once per turn).
final class ChatE2ETurnKeyCache: @unchecked Sendable {
    static let shared = ChatE2ETurnKeyCache()
    private let lock = NSLock()
    private var keys: [String: ChatE2EKey] = [:]
    private var order: [String] = []

    func get(_ id: String) -> ChatE2EKey? {
        lock.lock(); defer { lock.unlock() }
        return keys[id]
    }

    func set(_ id: String, _ key: ChatE2EKey) {
        lock.lock(); defer { lock.unlock() }
        if keys.updateValue(key, forKey: id) == nil { order.append(id) }
        if order.count > 500 { keys[order.removeFirst()] = nil }
    }
}

/// The chat key wrapped for one device. v1: ECIES (ephemeral P-256, HKDF, AES-GCM). v2 (iOS 26+,
/// post-quantum): the same plus an ML-KEM-768 encapsulation to the device's ML-KEM key (`kct`), both
/// shared secrets through HKDF (docs/chat-e2e.md, "Post-quantum device wraps").
struct ChatE2EDeviceWrap: Codable, Equatable {
    var v: Int = 1
    let kid: String
    let epk: String
    /// v2 only: base64url ML-KEM-768 ciphertext (1088 bytes).
    var kct: String?
    let n: String
    let c: String

    init(v: Int = 1, kid: String, epk: String, kct: String? = nil, n: String, c: String) {
        self.v = v
        self.kid = kid
        self.epk = epk
        self.kct = kct
        self.n = n
        self.c = c
    }
}

/// The chat key wrapped under a passkey's PRF output (iOS 18+): which passkey, which salt.
struct ChatE2EPasskeyWrap: Codable, Equatable {
    var v: Int = 1
    let kid: String
    let cid: String
    let s: String
    let n: String
    let c: String
}

/// An account chat key, unlocked in memory.
struct ChatE2EKey {
    let kid: String
    /// base64url HKDF output naming this exact key (what devices pin and safety codes show).
    let commit: String
    let raw: Data
    let enc: SymmetricKey

    init(kid: String, raw: Data) throws {
        guard raw.count == 32 else { throw ChatE2EError.badEnvelope }
        self.kid = kid
        self.raw = raw
        enc = SymmetricKey(data: ChatE2ECrypto.hkdf(raw, salt: ChatE2ECrypto.noSalt, info: "\(ChatE2ECrypto.label):message-key:\(kid)"))
        commit = ChatE2ECrypto.b64u(ChatE2ECrypto.hkdf(raw, salt: ChatE2ECrypto.noSalt, info: "\(ChatE2ECrypto.label):key-commit:\(kid)"))
    }

    /// A new key. `postQuantumOnly`: every wrap it gets at birth is v2, so its id starts with `kq_`
    /// (the id is bound into the commitment and endorsement, so the portal can't relabel a key).
    static func generate(postQuantumOnly: Bool = false) throws -> ChatE2EKey {
        try ChatE2EKey(kid: "\(postQuantumOnly ? "kq_" : "k_")\(ChatE2ECrypto.b64u(ChatE2ECrypto.randomBytes(12)))", raw: ChatE2ECrypto.randomBytes(32))
    }

    /// Born with v2 wraps only (ChatE2EKey.generate(postQuantumOnly:)).
    var isPostQuantumOnly: Bool { kid.hasPrefix("kq_") }
}

/// What a decrypted message holds (content and extra travel together in one envelope).
struct ChatE2EMessageBody: Decodable {
    let content: String
    let extra: SyncExtra?

    enum CodingKeys: String, CodingKey { case content, extra }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        content = try c.decode(String.self, forKey: .content)
        extra = (try? c.decodeIfPresent(SyncExtra.self, forKey: .extra)) ?? nil
    }
}

enum ChatE2ECrypto {
    static let version = 1
    static let label = "edgecoder-chat-e2e/v1"
    /// Labels of the post-quantum (v2) device wrap.
    static let label2 = "edgecoder-chat-e2e/v2"
    static let mlkemPublicKeyBytes = 1184
    static let mlkemCiphertextBytes = 1088
    static let noSalt = Data(count: 32)
    /// Bytes of a passkey PRF salt and of its output.
    static let prfBytes = 32

    // MARK: encoding

    static func b64u(_ d: Data) -> String {
        d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    static func fromB64u(_ s: String) throws -> Data {
        guard s.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }), s.count % 4 != 1 else { throw ChatE2EError.badEnvelope }
        var t = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        if t.count % 4 != 0 { t += String(repeating: "=", count: 4 - t.count % 4) }
        guard let d = Data(base64Encoded: t) else { throw ChatE2EError.badEnvelope }
        return d
    }

    static func randomBytes(_ n: Int) -> Data {
        var out = Data(count: n)
        let ok = out.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, n, $0.baseAddress!) }
        precondition(ok == errSecSuccess, "SecRandomCopyBytes failed")
        return out
    }

    /// Crockford base32 (no I, L, O, U), as people type and read it.
    private static let b32 = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

    static func base32(_ bytes: Data) -> String {
        var bits = 0, value = 0
        var out = ""
        for b in bytes {
            value = (value << 8) | Int(b)
            bits += 8
            while bits >= 5 {
                out.append(b32[(value >> (bits - 5)) & 31])
                bits -= 5
            }
            value &= (1 << bits) - 1
        }
        if bits > 0 { out.append(b32[(value << (5 - bits)) & 31]) }
        return out
    }

    static func fromBase32(_ s: String) -> Data? {
        let clean = s.uppercased()
            .filter { !$0.isWhitespace && $0 != "-" }
            .map { $0 == "O" ? "0" : ($0 == "I" || $0 == "L") ? "1" : $0 }
        var bits = 0, value = 0
        var out = Data()
        for ch in clean {
            guard let v = b32.firstIndex(of: ch) else { return nil }
            value = (value << 5) | v
            bits += 5
            if bits >= 8 {
                out.append(UInt8((value >> (bits - 8)) & 255))
                bits -= 8
            }
            value &= (1 << bits) - 1
        }
        return out
    }

    static func group(_ s: String) -> String {
        stride(from: 0, to: s.count, by: 4).map { i -> String in
            let a = s.index(s.startIndex, offsetBy: i)
            let b = s.index(a, offsetBy: min(4, s.count - i))
            return String(s[a..<b])
        }.joined(separator: "-")
    }

    // MARK: AAD (the wire format)

    static func messageAad(conversationId: String, messageId: String, updatedAtMs: Int64, role: String, kid: String) -> String {
        "\(label):message:\(conversationId):\(messageId):\(updatedAtMs):\(role):\(kid)"
    }

    static func fieldAad(conversationId: String, field: String, kid: String) -> String {
        "\(label):\(field):\(conversationId):\(kid)"
    }

    static func passkeyWrapAad(userId: String, credentialId: String, kid: String) -> String {
        "\(label):passkey-wrap:\(userId):\(credentialId):\(kid)"
    }

    /// A turn key wrapped under chat key `kid`: bound to its conversation and its own id.
    static func turnKeyAad(conversationId: String, turnKid: String, kid: String) -> String {
        "\(label):turnkey:\(conversationId):\(turnKid):\(kid)"
    }

    // MARK: HKDF, AES-GCM, HMAC

    static func hkdf(_ ikm: Data, salt: Data, info: String, count: Int = 32) -> Data {
        let k = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: ikm), salt: salt, info: Data(info.utf8), outputByteCount: count)
        return k.withUnsafeBytes { Data($0) }
    }

    /// AES-256-GCM with a fresh random nonce (a given one only for the shared test vectors).
    static func seal(_ key: SymmetricKey, _ plaintext: Data, aad: String, nonce: Data? = nil) throws -> (n: String, c: String) {
        let iv = nonce ?? randomBytes(12)
        let box = try AES.GCM.seal(plaintext, using: key, nonce: AES.GCM.Nonce(data: iv), authenticating: Data(aad.utf8))
        return (b64u(iv), b64u(box.ciphertext + box.tag))
    }

    static func open(_ key: SymmetricKey, n: String, c: String, aad: String) throws -> Data {
        let iv = try fromB64u(n)
        let ct = try fromB64u(c)
        guard iv.count == 12, ct.count >= 16 else { throw ChatE2EError.badEnvelope }
        do {
            let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: iv), ciphertext: ct.prefix(ct.count - 16), tag: ct.suffix(16))
            return try AES.GCM.open(box, using: key, authenticating: Data(aad.utf8))
        } catch {
            throw ChatE2EError.decryptFailed
        }
    }

    private static func macKey(_ key: ChatE2EKey, _ purpose: String) -> SymmetricKey {
        SymmetricKey(data: hkdf(key.raw, salt: noSalt, info: "\(label):\(purpose):\(key.kid)"))
    }

    private static func mac(_ key: ChatE2EKey, _ purpose: String, _ message: String) -> String {
        b64u(Data(HMAC<SHA256>.authenticationCode(for: Data(message.utf8), using: macKey(key, purpose))))
    }

    private static func verifyMac(_ key: ChatE2EKey, _ purpose: String, _ message: String, _ tag: String) -> Bool {
        guard let t = try? fromB64u(tag) else { return false }
        return HMAC<SHA256>.isValidAuthenticationCode(t, authenticating: Data(message.utf8), using: macKey(key, purpose))
    }

    // MARK: messages and fields

    /// JSON for a sealed value: keys sorted (the same bytes every time: `{"content":…,"extra":…}`,
    /// the desktop's order), "/" not escaped. Decrypting never depends on the byte form.
    static func json<T: Encodable>(_ value: T) throws -> Data {
        let e = JSONEncoder()
        e.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try e.encode(value)
    }

    /// A message's content and extra sealed together (desktop encryptMessage): `{ content, extra }`,
    /// extra null when there is none. The AAD binds the chat, message, time, role and key id.
    static func encryptMessage(_ key: ChatE2EKey, conversationId: String, messageId: String, role: String, updatedAtMs: Int64, content: String, extra: SyncExtra?, nonce: Data? = nil) throws -> ChatE2EEnvelope {
        struct Body: Encodable {
            let content: String
            let extra: SyncExtra?
            func encode(to encoder: Encoder) throws {
                var c = encoder.container(keyedBy: ChatE2EMessageBody.CodingKeys.self)
                try c.encode(content, forKey: .content)
                if let extra { try c.encode(extra, forKey: .extra) } else { try c.encodeNil(forKey: .extra) }
            }
        }
        let body = try json(Body(content: content, extra: extra.flatMap { $0.isEmptyForPush ? nil : $0 }))
        let (n, c) = try seal(key.enc, body, aad: messageAad(conversationId: conversationId, messageId: messageId, updatedAtMs: updatedAtMs, role: role, kid: key.kid), nonce: nonce)
        return ChatE2EEnvelope(kid: key.kid, t: updatedAtMs, n: n, c: c)
    }

    /// A title (a JSON string) or meta (a JSON object), sealed to its chat and field (desktop encryptField).
    static func encryptField<T: Encodable>(_ key: ChatE2EKey, conversationId: String, field: String, value: T, nonce: Data? = nil) throws -> ChatE2EEnvelope {
        let (n, c) = try seal(key.enc, json(value), aad: fieldAad(conversationId: conversationId, field: field, kid: key.kid), nonce: nonce)
        return ChatE2EEnvelope(kid: key.kid, n: n, c: c)
    }

    /// A printed recovery code: 160 random bits, Crockford base32 in groups of four (desktop generateRecoveryCode).
    static func generateRecoveryCode() -> String { group(base32(randomBytes(20))) }

    /// A message: sealed under a chat key, or (a cloud reply) under the turn key its `w` holds, or
    /// (a web turn) under the key its `pw` holds for this device.
    static func decryptMessage(keys: (String) -> ChatE2EKey?, conversationId: String, messageId: String, role: String, envelope env: ChatE2EEnvelope, turnKeys: ChatE2ETurnKeyCache? = .shared, device: ChatE2EThisDevice? = nil) throws -> (body: ChatE2EMessageBody, updatedAtMs: Int64) {
        guard env.v == 1, let t = env.t else { throw ChatE2EError.badEnvelope }
        let key = try messageKey(keys: keys, conversationId: conversationId, role: role, envelope: env, cache: turnKeys, device: device)
        let plain = try open(key.enc, n: env.n, c: env.c, aad: messageAad(conversationId: conversationId, messageId: messageId, updatedAtMs: t, role: role, kid: env.kid))
        guard let body = try? JSONDecoder().decode(ChatE2EMessageBody.self, from: plain) else { throw ChatE2EError.badEnvelope }
        return (body, t)
    }

    // MARK: cloud turns (docs/chat-e2e.md "Cloud turns")

    /// A turn key's id: `t_` and 16 base64url characters (never a chat key's, which start `k_`/`kq_`).
    static func isTurnKid(_ kid: String) -> Bool {
        kid.count == 18 && kid.hasPrefix("t_") && kid.dropFirst(2).allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }
    }

    /// A one-time key for one cloud turn (desktop newTurnKey): its raw bytes go to the portal for
    /// that turn only; `wrap` (under the current chat key) travels with every reply it seals, so any
    /// device with the chat key opens them. A given raw key, id and nonce only for tests.
    static func newTurnKey(_ chat: ChatE2EKey, conversationId: String, raw: Data? = nil, turnKid: String? = nil, nonce: Data? = nil) throws -> (key: ChatE2EKey, wrap: ChatE2ETurnKeyWrap) {
        let key = try ChatE2EKey(kid: turnKid ?? "t_\(b64u(randomBytes(12)))", raw: raw ?? randomBytes(32))
        let (n, c) = try seal(chat.enc, key.raw, aad: turnKeyAad(conversationId: conversationId, turnKid: key.kid, kid: chat.kid), nonce: nonce)
        return (key, ChatE2ETurnKeyWrap(kid: chat.kid, n: n, c: c))
    }

    /// The turn key a cloud reply was sealed with, opened with the chat key that wrapped it (desktop unwrapTurnKey).
    static func unwrapTurnKey(keys: (String) -> ChatE2EKey?, conversationId: String, turnKid: String, wrap w: ChatE2ETurnKeyWrap) throws -> ChatE2EKey {
        guard isTurnKid(turnKid), w.v == 1, !w.kid.hasPrefix("t_") else { throw ChatE2EError.badEnvelope }
        guard let chat = keys(w.kid) else { throw ChatE2EError.unknownKey }
        return try ChatE2EKey(kid: turnKid, raw: open(chat.enc, n: w.n, c: w.c, aad: turnKeyAad(conversationId: conversationId, turnKid: turnKid, kid: w.kid)))
    }

    /// The key a message envelope names (desktop keysFor): a chat key, or a cloud reply's turn key
    /// opened from its `w` (cached per conversation and turn key). Only the cloud's replies are sealed
    /// under a turn key, never a person's message: a turn-key "user" message is refused (the portal
    /// holds the turn key while the turn runs).
    static func messageKey(keys: (String) -> ChatE2EKey?, conversationId: String, role: String, envelope env: ChatE2EEnvelope, cache: ChatE2ETurnKeyCache? = .shared, device: ChatE2EThisDevice? = nil) throws -> ChatE2EKey {
        if env.kid.hasPrefix("w_") {
            // A web turn: the person's message and the cloud's replies, under the key the web made.
            guard let device, let w = env.pw?[device.deviceId] else { throw ChatE2EError.unknownKey }
            let id = "\(conversationId):\(env.kid)"
            if let hit = cache?.get(id) { return hit }
            let turn = try unwrapWebTurnKey(conversationId: conversationId, turnKid: env.kid, wrap: w, deviceId: device.deviceId, device: device.key)
            cache?.set(id, turn)
            return turn
        }
        guard env.kid.hasPrefix("t_") else {
            guard let key = keys(env.kid) else { throw ChatE2EError.unknownKey }
            return key
        }
        guard role != "user" else { throw ChatE2EError.badEnvelope }
        guard let w = env.w else { throw ChatE2EError.unknownKey }
        let id = "\(conversationId):\(env.kid)"
        if let hit = cache?.get(id) { return hit }
        let turn = try unwrapTurnKey(keys: keys, conversationId: conversationId, turnKid: env.kid, wrap: w)
        cache?.set(id, turn)
        return turn
    }

    // MARK: web turns (docs/chat-e2e.md "Web turns")

    /// A web turn's key id: `w_` and 16 base64url characters.
    static func isWebTurnKid(_ kid: String) -> Bool {
        kid.count == 18 && kid.hasPrefix("w_") && kid.dropFirst(2).allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }
    }

    /// HKDF info and AAD of a web turn key wrapped for one device (the portal's webTurnWrapInfo).
    static func webTurnWrapInfo(conversationId: String, deviceId: String, turnKid: String) -> String {
        "\(label):web-turn-wrap:\(conversationId):\(deviceId):\(turnKid)"
    }

    /// A web turn's key, opened with this iPhone's device key (desktop unwrapWebTurnKey). Anyone who
    /// knows the device's public key can make such a wrap (the portal does): what it opens is only as
    /// trusted as the portal, which served the web page that sent it.
    static func unwrapWebTurnKey(conversationId: String, turnKid: String, wrap w: ChatE2EWebTurnWrap, deviceId: String, device: ChatE2EDeviceKey) throws -> ChatE2EKey {
        guard isWebTurnKid(turnKid) else { throw ChatE2EError.badEnvelope }
        let shared = try device.sharedSecret(with: publicKeyFrom(w.epk))
        let info = webTurnWrapInfo(conversationId: conversationId, deviceId: deviceId, turnKid: turnKid)
        let k = SymmetricKey(data: hkdf(shared, salt: (try fromB64u(w.epk)) + (try fromB64u(device.publicKey)), info: info))
        let raw = try open(k, n: w.n, c: w.c, aad: info)
        guard raw.count == 32 else { throw ChatE2EError.badEnvelope }
        return try ChatE2EKey(kid: turnKid, raw: raw)
    }

    /// A title or meta: the decrypted JSON value's bytes (decode with the type expected).
    static func decryptField(keys: (String) -> ChatE2EKey?, conversationId: String, field: String, envelope env: ChatE2EEnvelope) throws -> Data {
        guard env.v == 1 else { throw ChatE2EError.badEnvelope }
        guard let key = keys(env.kid) else { throw ChatE2EError.unknownKey }
        return try open(key.enc, n: env.n, c: env.c, aad: fieldAad(conversationId: conversationId, field: field, kid: env.kid))
    }

    // MARK: device wraps (ECDH P-256 + HKDF + AES-GCM)

    static func publicKeyFrom(_ b64: String) throws -> P256.KeyAgreement.PublicKey {
        let raw = try fromB64u(b64)
        guard raw.count == 65, raw.first == 4 else { throw ChatE2EError.badEnvelope }
        do { return try P256.KeyAgreement.PublicKey(x963Representation: raw) } catch { throw ChatE2EError.badEnvelope }
    }

    private static func wrapInfo(_ deviceId: String, _ kid: String) -> String { "\(label):device-wrap:\(deviceId):\(kid)" }

    static func wrapForDevice(_ key: ChatE2EKey, deviceId: String, devicePublicKey: String) throws -> ChatE2EDeviceWrap {
        let recipient = try publicKeyFrom(devicePublicKey)
        let eph = P256.KeyAgreement.PrivateKey()
        let epk = eph.publicKey.x963Representation
        let shared = try eph.sharedSecretFromKeyAgreement(with: recipient).withUnsafeBytes { Data($0) }
        let info = wrapInfo(deviceId, key.kid)
        let k = SymmetricKey(data: hkdf(shared, salt: epk + (try fromB64u(devicePublicKey)), info: info))
        let (n, c) = try seal(k, key.raw, aad: info)
        return ChatE2EDeviceWrap(kid: key.kid, epk: b64u(epk), n: n, c: c)
    }

    /// Unwrap with this device's key (v2 also needs its ML-KEM key). The caller checks the commitment
    /// (a wrap proves nothing about who made it).
    static func unwrapForDevice(_ w: ChatE2EDeviceWrap, deviceId: String, device: ChatE2EDeviceKey, kem: ChatE2EKemKey? = nil) throws -> ChatE2EKey {
        if w.v == 2 {
            guard let kem else { throw ChatE2EError.unknownKey }
            return try unwrapForDeviceV2(w, deviceId: deviceId, device: device, kem: kem)
        }
        guard w.v == 1, w.kct == nil else { throw ChatE2EError.badEnvelope }
        let shared = try device.sharedSecret(with: publicKeyFrom(w.epk))
        let info = wrapInfo(deviceId, w.kid)
        let k = SymmetricKey(data: hkdf(shared, salt: (try fromB64u(w.epk)) + (try fromB64u(device.publicKey)), info: info))
        return try ChatE2EKey(kid: w.kid, raw: open(k, n: w.n, c: w.c, aad: info))
    }

    // MARK: post-quantum device wraps (v2: P-256 ECDH + ML-KEM-768, iOS 26+)
    //
    // The wire format (the Node reference and shared vectors: tests/security/chat-e2e-v2-wrap.test.ts):
    //   ss_e  = ECDH P-256 (fresh ephemeral, device's P-256 key), 32 bytes
    //   ss_k  = ML-KEM-768 encapsulation to the device's ML-KEM key, 32 bytes; kct its ciphertext
    //   info  = "<label2>:device-wrap:<deviceId>:<kid>"
    //   salt  = SHA-256("<label2>:device-wrap-transcript" ‖ epk ‖ device P-256 ‖ kct ‖ device ML-KEM)
    //   KEK   = HKDF-SHA256(ikm = ss_k ‖ ss_e, salt, info)
    //   c     = AES-256-GCM(KEK, chat key, aad = info)
    // Secure while either P-256 or ML-KEM-768 holds; every public value is bound by the salt.

    private static func wrapInfoV2(_ deviceId: String, _ kid: String) -> String { "\(label2):device-wrap:\(deviceId):\(kid)" }

    private static func kekV2(ssKem: Data, ssEcdh: Data, epk: Data, devicePublic: Data, kct: Data, kemPublic: Data, info: String) -> SymmetricKey {
        var h = SHA256()
        h.update(data: Data("\(label2):device-wrap-transcript".utf8))
        h.update(data: epk)
        h.update(data: devicePublic)
        h.update(data: kct)
        h.update(data: kemPublic)
        return SymmetricKey(data: hkdf(ssKem + ssEcdh, salt: Data(h.finalize()), info: info))
    }

    @available(iOS 26.0, macOS 26.0, *)
    static func wrapForDeviceV2(_ key: ChatE2EKey, deviceId: String, devicePublicKey: String, kemPublicKey: String, nonce: Data? = nil) throws -> ChatE2EDeviceWrap {
        let recipient = try publicKeyFrom(devicePublicKey)
        let kemRaw = try fromB64u(kemPublicKey)
        guard kemRaw.count == mlkemPublicKeyBytes, let kemPub = try? MLKEM768.PublicKey(rawRepresentation: kemRaw) else { throw ChatE2EError.badEnvelope }
        let eph = P256.KeyAgreement.PrivateKey()
        let epk = eph.publicKey.x963Representation
        let ssEcdh = try eph.sharedSecretFromKeyAgreement(with: recipient).withUnsafeBytes { Data($0) }
        let enc = try kemPub.encapsulate()
        let info = wrapInfoV2(deviceId, key.kid)
        let k = kekV2(ssKem: enc.sharedSecret.withUnsafeBytes { Data($0) }, ssEcdh: ssEcdh, epk: epk, devicePublic: try fromB64u(devicePublicKey), kct: enc.encapsulated, kemPublic: kemRaw, info: info)
        let (n, c) = try seal(k, key.raw, aad: info, nonce: nonce)
        return ChatE2EDeviceWrap(v: 2, kid: key.kid, epk: b64u(epk), kct: b64u(enc.encapsulated), n: n, c: c)
    }

    static func unwrapForDeviceV2(_ w: ChatE2EDeviceWrap, deviceId: String, device: ChatE2EDeviceKey, kem: ChatE2EKemKey) throws -> ChatE2EKey {
        guard w.v == 2, let kctB64 = w.kct else { throw ChatE2EError.badEnvelope }
        let kct = try fromB64u(kctB64)
        let epk = try fromB64u(w.epk)
        guard kct.count == mlkemCiphertextBytes else { throw ChatE2EError.badEnvelope }
        let ssEcdh = try device.sharedSecret(with: publicKeyFrom(w.epk))
        let ssKem: Data
        do { ssKem = try kem.decapsulate(kct) } catch { throw ChatE2EError.decryptFailed }
        let info = wrapInfoV2(deviceId, w.kid)
        let k = kekV2(ssKem: ssKem, ssEcdh: ssEcdh, epk: epk, devicePublic: try fromB64u(device.publicKey), kct: kct, kemPublic: try fromB64u(kem.publicKey), info: info)
        return try ChatE2EKey(kid: w.kid, raw: open(k, n: w.n, c: w.c, aad: info))
    }

    // MARK: recovery code

    private static func recoveryKey(code: String, userId: String, kid: String) throws -> SymmetricKey {
        guard let bytes = fromBase32(code), bytes.count == 20 else { throw ChatE2EError.badRecoveryCode }
        return SymmetricKey(data: hkdf(bytes, salt: Data("\(label):recovery-salt:\(userId)".utf8), info: "\(label):recovery-wrap:\(kid)"))
    }

    static func wrapForRecovery(_ key: ChatE2EKey, code: String, userId: String, nonce: Data? = nil) throws -> ChatE2EEnvelope {
        let (n, c) = try seal(recoveryKey(code: code, userId: userId, kid: key.kid), key.raw, aad: "\(label):recovery-wrap:\(userId):\(key.kid)", nonce: nonce)
        return ChatE2EEnvelope(kid: key.kid, n: n, c: c)
    }

    static func unwrapWithRecovery(_ env: ChatE2EEnvelope, code: String, userId: String) throws -> ChatE2EKey {
        guard env.v == 1 else { throw ChatE2EError.badEnvelope }
        do {
            return try ChatE2EKey(kid: env.kid, raw: open(recoveryKey(code: code, userId: userId, kid: env.kid), n: env.n, c: env.c, aad: "\(label):recovery-wrap:\(userId):\(env.kid)"))
        } catch ChatE2EError.decryptFailed {
            throw ChatE2EError.badRecoveryCode
        }
    }

    // MARK: passkey (WebAuthn PRF) wraps

    /// KEK = HKDF-SHA256(PRF output, salt "<label>:passkey-salt:<userId>", info "<label>:passkey-wrap:<kid>").
    private static func passkeyKek(prf: Data, userId: String, kid: String) throws -> SymmetricKey {
        guard prf.count == prfBytes else { throw ChatE2EError.badEnvelope }
        return SymmetricKey(data: hkdf(prf, salt: Data("\(label):passkey-salt:\(userId)".utf8), info: "\(label):passkey-wrap:\(kid)"))
    }

    static func wrapForPasskey(_ key: ChatE2EKey, prf: Data, salt: Data, credentialId: Data, userId: String, nonce: Data? = nil) throws -> ChatE2EPasskeyWrap {
        guard salt.count == prfBytes, !credentialId.isEmpty else { throw ChatE2EError.badEnvelope }
        let cid = b64u(credentialId)
        let (n, c) = try seal(passkeyKek(prf: prf, userId: userId, kid: key.kid), key.raw, aad: passkeyWrapAad(userId: userId, credentialId: cid, kid: key.kid), nonce: nonce)
        return ChatE2EPasskeyWrap(kid: key.kid, cid: cid, s: b64u(salt), n: n, c: c)
    }

    static func unwrapWithPasskey(_ w: ChatE2EPasskeyWrap, prf: Data, userId: String) throws -> ChatE2EKey {
        guard w.v == 1 else { throw ChatE2EError.badEnvelope }
        do {
            return try ChatE2EKey(kid: w.kid, raw: open(passkeyKek(prf: prf, userId: userId, kid: w.kid), n: w.n, c: w.c, aad: passkeyWrapAad(userId: userId, credentialId: w.cid, kid: w.kid)))
        } catch ChatE2EError.decryptFailed {
            throw ChatE2EError.badPasskey
        }
    }

    // MARK: trust

    static func endorseKey(by: ChatE2EKey, nextKid: String, nextCommit: String) -> String { mac(by, "endorse", "\(nextKid):\(nextCommit)") }
    static func verifyEndorsement(by: ChatE2EKey, nextKid: String, nextCommit: String, mac tag: String) -> Bool { verifyMac(by, "endorse", "\(nextKid):\(nextCommit)", tag) }
    static func offProof(_ key: ChatE2EKey) -> String { mac(key, "setting", "off:\(key.kid)") }
    static func verifyOffProof(_ key: ChatE2EKey, _ tag: String) -> Bool { verifyMac(key, "setting", "off:\(key.kid)", tag) }
    static func certifyDevice(_ key: ChatE2EKey, deviceId: String, publicKey: String) -> String { mac(key, "device-cert", "\(deviceId):\(publicKey)") }
    static func verifyDeviceCert(_ key: ChatE2EKey, deviceId: String, publicKey: String, cert: String) -> Bool { verifyMac(key, "device-cert", "\(deviceId):\(publicKey)", cert) }
    /// A device's ML-KEM-768 key vouched for by a key holder (desktop certifyDeviceKem): v2 wraps go only to a certified one.
    static func certifyDeviceKem(_ key: ChatE2EKey, deviceId: String, publicKey: String, kemPublicKey: String) -> String { mac(key, "device-cert", "kem:\(deviceId):\(publicKey):\(kemPublicKey)") }
    static func verifyDeviceKemCert(_ key: ChatE2EKey, deviceId: String, publicKey: String, kemPublicKey: String, cert: String) -> Bool { verifyMac(key, "device-cert", "kem:\(deviceId):\(publicKey):\(kemPublicKey)", cert) }

    /// The code both devices show while one approves the other (80 bits, four groups of base32).
    static func safetyCode(devicePublicKey: String, kid: String, commit: String) -> String {
        let h = Data(SHA256.hash(data: Data("\(label):safety:\(devicePublicKey):\(kid):\(commit)".utf8)))
        return group(base32(h.prefix(10)))
    }
}

/// This device's key-agreement key: in the Secure Enclave where there is one, else in software
/// (kept in the keychain either way; ChatE2EKeychainStore).
protocol ChatE2EDeviceKey {
    /// base64url uncompressed point (65 bytes), what the portal lists.
    var publicKey: String { get }
    func sharedSecret(with: P256.KeyAgreement.PublicKey) throws -> Data
}

struct ChatE2ESoftwareDeviceKey: ChatE2EDeviceKey {
    let agreement: P256.KeyAgreement.PrivateKey
    var publicKey: String { ChatE2ECrypto.b64u(agreement.publicKey.x963Representation) }
    func sharedSecret(with other: P256.KeyAgreement.PublicKey) throws -> Data {
        try agreement.sharedSecretFromKeyAgreement(with: other).withUnsafeBytes { Data($0) }
    }
}

struct ChatE2ESecureEnclaveDeviceKey: ChatE2EDeviceKey {
    let agreement: SecureEnclave.P256.KeyAgreement.PrivateKey
    var publicKey: String { ChatE2ECrypto.b64u(agreement.publicKey.x963Representation) }
    func sharedSecret(with other: P256.KeyAgreement.PublicKey) throws -> Data {
        try agreement.sharedSecretFromKeyAgreement(with: other).withUnsafeBytes { Data($0) }
    }
}

/// This device's ML-KEM-768 decapsulation key (post-quantum wraps, iOS 26+): in the Secure Enclave
/// where there is one, else in software (its 64-byte seed kept in the keychain with the rest of the state).
protocol ChatE2EKemKey {
    /// base64url raw ML-KEM-768 encapsulation key (1184 bytes), what the portal lists.
    var publicKey: String { get }
    func decapsulate(_ ciphertext: Data) throws -> Data
}

@available(iOS 26.0, macOS 26.0, *)
struct ChatE2ESoftwareKemKey: ChatE2EKemKey {
    let key: MLKEM768.PrivateKey
    var publicKey: String { ChatE2ECrypto.b64u(key.publicKey.rawRepresentation) }
    func decapsulate(_ ciphertext: Data) throws -> Data { try key.decapsulate(ciphertext).withUnsafeBytes { Data($0) } }
}

@available(iOS 26.0, macOS 26.0, *)
struct ChatE2ESecureEnclaveKemKey: ChatE2EKemKey {
    let key: SecureEnclave.MLKEM768.PrivateKey
    var publicKey: String { ChatE2ECrypto.b64u(key.publicKey.rawRepresentation) }
    func decapsulate(_ ciphertext: Data) throws -> Data { try key.decapsulate(ciphertext).withUnsafeBytes { Data($0) } }
}
