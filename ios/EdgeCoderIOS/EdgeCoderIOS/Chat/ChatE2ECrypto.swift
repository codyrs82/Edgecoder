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
}

/// The chat key wrapped for one device (ECIES: ephemeral P-256, HKDF, AES-GCM).
struct ChatE2EDeviceWrap: Codable, Equatable {
    var v: Int = 1
    let kid: String
    let epk: String
    let n: String
    let c: String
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

    static func generate() throws -> ChatE2EKey {
        try ChatE2EKey(kid: "k_\(ChatE2ECrypto.b64u(ChatE2ECrypto.randomBytes(12)))", raw: ChatE2ECrypto.randomBytes(32))
    }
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

    static func decryptMessage(keys: (String) -> ChatE2EKey?, conversationId: String, messageId: String, role: String, envelope env: ChatE2EEnvelope) throws -> (body: ChatE2EMessageBody, updatedAtMs: Int64) {
        guard env.v == 1, let t = env.t else { throw ChatE2EError.badEnvelope }
        guard let key = keys(env.kid) else { throw ChatE2EError.unknownKey }
        let plain = try open(key.enc, n: env.n, c: env.c, aad: messageAad(conversationId: conversationId, messageId: messageId, updatedAtMs: t, role: role, kid: env.kid))
        guard let body = try? JSONDecoder().decode(ChatE2EMessageBody.self, from: plain) else { throw ChatE2EError.badEnvelope }
        return (body, t)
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

    /// Unwrap with this device's key. The caller checks the commitment (a wrap proves nothing about who made it).
    static func unwrapForDevice(_ w: ChatE2EDeviceWrap, deviceId: String, device: ChatE2EDeviceKey) throws -> ChatE2EKey {
        guard w.v == 1 else { throw ChatE2EError.badEnvelope }
        let shared = try device.sharedSecret(with: publicKeyFrom(w.epk))
        let info = wrapInfo(deviceId, w.kid)
        let k = SymmetricKey(data: hkdf(shared, salt: (try fromB64u(w.epk)) + (try fromB64u(device.publicKey)), info: info))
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
