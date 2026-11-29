// OfflineLedger.swift
// EdgeCoderIOS
//
// Persists BLE credit transactions to UserDefaults while the device is
// offline. Once connectivity is restored the pending batch can be exported
// and synced to the coordinator, after which entries are removed.
//
// #63: only transactions carrying BOTH the requester's and the provider's Ed25519
// signature over the canonical v3 bytes (`BLETxV3`) are recorded.

import CryptoKit
import Foundation

/// The fields both parties sign (#63). Mirrors `BleTxV3Fields` in src/credits/ble-tx-v3.ts.
struct BLETxV3Fields: Codable, Equatable {
    let txId: String
    let requesterId: String
    let requesterAccountId: String
    let providerId: String
    let providerAccountId: String
    let taskHash: String
    let cpuMillis: Int64
    let creditMillis: Int64
}

/// Canonical signed bytes for a BLE credit transaction, byte for byte the same as
/// `bleTxV3CanonicalBytes` in src/credits/ble-tx-v3.ts (pinned by
/// tests/security/fixtures/ble-tx-v3-vectors.json). No JSONEncoder, no float formatting:
///
///   UTF-8 of "edgecoder-ble-tx-v3" \n txId \n requesterId \n requesterAccountId \n providerId \n
///            providerAccountId \n taskHash \n cpuMillis \n creditMillis   (no trailing newline)
enum BLETxV3 {
    static let domain = "edgecoder-ble-tx-v3"

    enum FieldError: Error, Equatable {
        case containsNewline(String)
        case negative(String)
    }

    static func canonicalBytes(_ f: BLETxV3Fields) throws -> Data {
        let strings: [(String, String)] = [
            ("txId", f.txId),
            ("requesterId", f.requesterId),
            ("requesterAccountId", f.requesterAccountId),
            ("providerId", f.providerId),
            ("providerAccountId", f.providerAccountId),
            ("taskHash", f.taskHash)
        ]
        var parts = [domain]
        for (name, value) in strings {
            // Check the UTF-8 bytes, so a "\r\n" grapheme cannot slip a newline past a Character test.
            if value.utf8.contains(0x0A) { throw FieldError.containsNewline(name) }
            parts.append(value)
        }
        guard f.cpuMillis >= 0 else { throw FieldError.negative("cpuMillis") }
        guard f.creditMillis >= 0 else { throw FieldError.negative("creditMillis") }
        // String(Int64) of a non-negative value is plain base-10: no sign, no leading zeros, no exponent.
        parts.append(String(f.cpuMillis))
        parts.append(String(f.creditMillis))
        return Data(parts.joined(separator: "\n").utf8)
    }

    /// Base64 Ed25519 signature over the canonical bytes (the Keychain agent key signs this).
    static func sign(_ f: BLETxV3Fields, with key: Curve25519.Signing.PrivateKey) throws -> String {
        try key.signature(for: canonicalBytes(f)).base64EncodedString()
    }

    static func isValidSignature(_ signatureBase64: String, for f: BLETxV3Fields, publicKey: Curve25519.Signing.PublicKey) -> Bool {
        guard let signature = Data(base64Encoded: signatureBase64), let bytes = try? canonicalBytes(f) else { return false }
        return publicKey.isValidSignature(signature, for: bytes)
    }

    /// round(seconds * 1000), half away from zero (same as Math.round for non-negative values).
    static func millis(_ seconds: Double) -> Int64 {
        guard seconds.isFinite, seconds >= 0, seconds < 9_000_000_000_000 else { return -1 }
        return Int64((seconds * 1000).rounded())
    }

    /// Quality multiplier in tenths, mirroring modelQualityMultiplierTenths in TS.
    static func qualityMultiplierTenths(_ paramSize: Double) -> Int64 {
        if paramSize >= 7 { return 10 }
        if paramSize >= 3 { return 7 }
        if paramSize >= 1.5 { return 5 }
        return 3
    }

    /// cpuMillis x 1 credit/s x quality multiplier, integer arithmetic, rounded half up (bleCreditMillis in TS).
    static func creditMillis(cpuMillis: Int64, modelParamSize: Double) -> Int64 {
        (cpuMillis * qualityMultiplierTenths(modelParamSize) + 5) / 10
    }

    /// How far a requester's creditMillis may be from the provider's own calculation (bleCreditToleranceMillis).
    static func creditToleranceMillis(_ expected: Int64) -> Int64 {
        max(1, (expected + 99) / 100)
    }

    static func sha256Hex(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

struct BLECreditTransactionRecord: Codable {
    let txId: String
    let requesterId: String
    let providerId: String
    let requesterAccountId: String
    let providerAccountId: String
    let credits: Double
    let cpuSeconds: Double
    let taskHash: String
    let timestamp: Double
    let requesterSignature: String
    let providerSignature: String
}

extension BLECreditTransactionRecord {
    /// A fully co-signed transaction, in the wire shape /credits/ble-sync takes
    /// (credits = creditMillis / 1000, cpuSeconds = cpuMillis / 1000).
    init(fields f: BLETxV3Fields, requesterSignature: String, providerSignature: String, timestamp: Date = Date()) {
        self.init(
            txId: f.txId,
            requesterId: f.requesterId,
            providerId: f.providerId,
            requesterAccountId: f.requesterAccountId,
            providerAccountId: f.providerAccountId,
            credits: Double(f.creditMillis) / 1000,
            cpuSeconds: Double(f.cpuMillis) / 1000,
            taskHash: f.taskHash,
            timestamp: timestamp.timeIntervalSince1970 * 1000,
            requesterSignature: requesterSignature,
            providerSignature: providerSignature
        )
    }
}

final class OfflineLedger {
    static let shared = OfflineLedger()
    private static let storageKey = "edgecoder.offlineLedger"

    private var transactions: [String: BLECreditTransactionRecord] = [:]

    init() {
        load()
    }

    /// Record a co-signed transaction. Duplicate `txId` values and transactions missing either
    /// signature are ignored (#63); returns whether it was recorded.
    @discardableResult
    func record(_ tx: BLECreditTransactionRecord) -> Bool {
        guard !tx.requesterSignature.isEmpty, !tx.providerSignature.isEmpty else { return false }
        guard transactions[tx.txId] == nil else { return false }
        transactions[tx.txId] = tx
        save()
        return true
    }

    /// Returns all transactions that have not yet been synced.
    func pending() -> [BLECreditTransactionRecord] {
        Array(transactions.values)
    }

    /// Remove transactions that have been confirmed by the coordinator.
    func markSynced(_ txIds: [String]) {
        for id in txIds {
            transactions.removeValue(forKey: id)
        }
        save()
    }

    /// Which txIds to stop retrying after a /credits/ble-sync answer (settledBleTxIds in TS):
    /// applied and duplicate ones, plus those that can never settle (bad signature or field).
    /// Missing keys, insufficient balance and account mismatches stay pending.
    static func settledTxIds(fromSyncResponse response: [String: Any]) -> [String] {
        let applied = (response["applied"] as? [String]) ?? []
        let final: Set<String> = ["duplicate", "invalid_signature", "invalid_field"]
        let skipped = (response["skipped"] as? [[String: Any]]) ?? []
        let done = skipped.compactMap { entry -> String? in
            guard let id = entry["txId"] as? String, let reason = entry["reason"] as? String, final.contains(reason) else { return nil }
            return id
        }
        return applied + done
    }

    // MARK: - Persistence (UserDefaults)

    private func save() {
        if let data = try? JSONEncoder().encode(Array(transactions.values)) {
            UserDefaults.standard.set(data, forKey: Self.storageKey)
        }
    }

    private func load() {
        guard let data = UserDefaults.standard.data(forKey: Self.storageKey),
              let records = try? JSONDecoder().decode([BLECreditTransactionRecord].self, from: data) else { return }
        for record in records {
            transactions[record.txId] = record
        }
    }
}

// MARK: - Sealed BLE requests (edgecoder-ble-seal/v1)

/// Sealed BLE requests: the responder side of src/mesh/ble/ble-seal.ts (same wire format, checked
/// against tests/security/fixtures/ble-seal-vectors.json by BLESealVectorCheck). A Mac seals a
/// prompt to this device's seal key, which the user pinned when allowing this device on the Mac, so
/// only this device can read it; the reply is sealed back so the Mac knows this device wrote it.
/// Kept in this file because it is built into both the app and the unit-test target.
///
///   ikm  = X25519(E, R) || X25519(S, R), salt = E.pub || S.pub || R.pub
///   kReq = HKDF-SHA256(ikm, salt, "edgecoder-ble-seal/v1 request", 32), kRep = "... reply"
///   AES-256-GCM, 12-byte nonce, ct = ciphertext || tag, aad "edgecoder-ble-seal/v1|<requestId>|<requesterId>"
///   and "edgecoder-ble-seal/v1 reply|<requestId>".
enum BLESeal {
    enum SealError: Error, Equatable {
        case malformed
        case keyMismatch
        case invalid
    }

    struct OpenedRequest {
        let requestId: String
        let requesterId: String
        /// The requester's static seal key (proven: the static-static term only opens with it).
        let senderKey: Data
        let plaintext: Data
        let task: String
        let issuedAtMs: Double
        let replyKey: SymmetricKey
    }

    /// This device's seal key, derived from its agent signing key so it stays the same across launches.
    static func sealKey(from signingKey: Curve25519.Signing.PrivateKey) -> Curve25519.KeyAgreement.PrivateKey {
        let derived = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: signingKey.rawRepresentation),
            salt: Data("edgecoder-ble-seal-key".utf8),
            info: Data("edgecoder-ble-seal-key/v1".utf8),
            outputByteCount: 32
        )
        let raw = derived.withUnsafeBytes { Data($0) }
        // 32 bytes is always a valid X25519 private key.
        return try! Curve25519.KeyAgreement.PrivateKey(rawRepresentation: raw)
    }

    private static func key(_ b64: Any?) -> Data? {
        guard let s = b64 as? String, let d = Data(base64Encoded: s), d.count == 32 else { return nil }
        return d
    }

    private static func keys(own: Curve25519.KeyAgreement.PrivateKey, epk: Data, spk: Data, rpk: Data) throws -> (req: SymmetricKey, rep: SymmetricKey) {
        let e = try own.sharedSecretFromKeyAgreement(with: Curve25519.KeyAgreement.PublicKey(rawRepresentation: epk))
        let s = try own.sharedSecretFromKeyAgreement(with: Curve25519.KeyAgreement.PublicKey(rawRepresentation: spk))
        return derive(e, s, salt: epk + spk + rpk)
    }

    /// kReq and kRep from X25519(E, R) and X25519(S, R) (either side computes the same two secrets).
    private static func derive(_ e: SharedSecret, _ s: SharedSecret, salt: Data) -> (req: SymmetricKey, rep: SymmetricKey) {
        var ikm = e.withUnsafeBytes { Data($0) }
        ikm.append(s.withUnsafeBytes { Data($0) })
        let ikmKey = SymmetricKey(data: ikm)
        let req = HKDF<SHA256>.deriveKey(inputKeyMaterial: ikmKey, salt: salt, info: Data("edgecoder-ble-seal/v1 request".utf8), outputByteCount: 32)
        let rep = HKDF<SHA256>.deriveKey(inputKeyMaterial: ikmKey, salt: salt, info: Data("edgecoder-ble-seal/v1 reply".utf8), outputByteCount: 32)
        return (req, rep)
    }

    /// Open a `sealed_task` message with this device's seal key.
    static func openRequest(_ json: [String: Any], own: Curve25519.KeyAgreement.PrivateKey) throws -> OpenedRequest {
        guard json["type"] as? String == "sealed_task", (json["v"] as? NSNumber)?.intValue == 1,
              let requestId = json["requestId"] as? String, let requesterId = json["requesterId"] as? String,
              let epk = key(json["epk"]), let spk = key(json["spk"]), let rpk = key(json["rpk"]),
              let nonceB64 = json["nonce"] as? String, let nonce = Data(base64Encoded: nonceB64), nonce.count == 12,
              let ctB64 = json["ct"] as? String, let ct = Data(base64Encoded: ctB64), ct.count >= 16 else {
            throw SealError.malformed
        }
        guard rpk == own.publicKey.rawRepresentation else { throw SealError.keyMismatch }
        let plaintext: Data
        let k: (req: SymmetricKey, rep: SymmetricKey)
        do {
            k = try keys(own: own, epk: epk, spk: spk, rpk: rpk)
            let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: nonce), ciphertext: ct.prefix(ct.count - 16), tag: ct.suffix(16))
            plaintext = try AES.GCM.open(box, using: k.req, authenticating: Data("edgecoder-ble-seal/v1|\(requestId)|\(requesterId)".utf8))
        } catch {
            throw SealError.invalid
        }
        guard let body = try? JSONSerialization.jsonObject(with: plaintext) as? [String: Any],
              let task = body["task"] as? String, let issued = (body["issuedAtMs"] as? NSNumber)?.doubleValue, issued.isFinite else {
            throw SealError.malformed
        }
        return OpenedRequest(requestId: requestId, requesterId: requesterId, senderKey: spk, plaintext: plaintext, task: task, issuedAtMs: issued, replyKey: k.rep)
    }

    /// The sealed answer (`sealed_result`). `nonce` is for the shared test vectors only.
    static func sealReply(replyKey: SymmetricKey, requestId: String, providerId: String, plaintext: Data, nonce: Data? = nil) throws -> [String: Any] {
        let n = try nonce.map { try AES.GCM.Nonce(data: $0) } ?? AES.GCM.Nonce()
        let box = try AES.GCM.seal(plaintext, using: replyKey, nonce: n, authenticating: Data("edgecoder-ble-seal/v1 reply|\(requestId)".utf8))
        return [
            "type": "sealed_result",
            "v": 1,
            "requestId": requestId,
            "providerId": providerId,
            "nonce": n.withUnsafeBytes { Data($0) }.base64EncodedString(),
            "ct": (box.ciphertext + box.tag).base64EncodedString()
        ]
    }

    /// The reply body as JSON bytes (status, output, cpuSeconds).
    static func replyPlaintext(ok: Bool, output: String, cpuSeconds: Double) -> Data {
        let body: [String: Any] = ["status": ok ? "completed" : "failed", "output": output, "cpuSeconds": cpuSeconds]
        return (try? JSONSerialization.data(withJSONObject: body)) ?? Data("{\"status\":\"failed\",\"output\":\"\",\"cpuSeconds\":0}".utf8)
    }

    // MARK: Requester side (sealBleTask / openBleResult in ble-seal.ts)

    struct SealedRequest {
        /// The `sealed_task` message to write to the device.
        let message: [String: Any]
        /// Opens the device's sealed answer (openReply).
        let replyKey: SymmetricKey
    }

    struct OpenedReply: Equatable {
        let ok: Bool
        let output: String
        let cpuSeconds: Double
    }

    /// The request body as JSON bytes ({task, issuedAtMs}).
    static func requestPlaintext(task: String, issuedAtMs: Int64) -> Data {
        let body: [String: Any] = ["task": task, "issuedAtMs": NSNumber(value: issuedAtMs)]
        return (try? JSONSerialization.data(withJSONObject: body)) ?? Data()
    }

    /// Seal `plaintext` (requestPlaintext) to the pinned `responderKey` (32 raw bytes). `ephemeral`
    /// and `nonce` are for the shared test vectors only; otherwise both are fresh.
    static func sealRequest(responderKey: Data, sender: Curve25519.KeyAgreement.PrivateKey, requestId: String, requesterId: String, plaintext: Data,
                            ephemeral: Curve25519.KeyAgreement.PrivateKey? = nil, nonce: Data? = nil) throws -> SealedRequest {
        guard responderKey.count == 32 else { throw SealError.malformed }
        let r = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: responderKey)
        let eph = ephemeral ?? Curve25519.KeyAgreement.PrivateKey()
        let epk = eph.publicKey.rawRepresentation
        let spk = sender.publicKey.rawRepresentation
        let k = derive(try eph.sharedSecretFromKeyAgreement(with: r), try sender.sharedSecretFromKeyAgreement(with: r), salt: epk + spk + responderKey)
        let n = try nonce.map { try AES.GCM.Nonce(data: $0) } ?? AES.GCM.Nonce()
        let box = try AES.GCM.seal(plaintext, using: k.req, nonce: n, authenticating: Data("edgecoder-ble-seal/v1|\(requestId)|\(requesterId)".utf8))
        let message: [String: Any] = [
            "type": "sealed_task",
            "v": 1,
            "requestId": requestId,
            "requesterId": requesterId,
            "epk": epk.base64EncodedString(),
            "spk": spk.base64EncodedString(),
            "rpk": responderKey.base64EncodedString(),
            "nonce": n.withUnsafeBytes { Data($0) }.base64EncodedString(),
            "ct": (box.ciphertext + box.tag).base64EncodedString()
        ]
        return SealedRequest(message: message, replyKey: k.rep)
    }

    /// The answer, only when it is a `sealed_result` for this request that opens with the reply key
    /// (so the pinned device wrote it). Anything else, including a plain refusal, is nil.
    static func openReply(_ json: [String: Any], replyKey: SymmetricKey, requestId: String) -> OpenedReply? {
        guard json["type"] as? String == "sealed_result", (json["v"] as? NSNumber)?.intValue == 1,
              json["requestId"] as? String == requestId,
              let nonceB64 = json["nonce"] as? String, let nonce = Data(base64Encoded: nonceB64), nonce.count == 12,
              let ctB64 = json["ct"] as? String, let ct = Data(base64Encoded: ctB64), ct.count >= 16,
              let box = try? AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: nonce), ciphertext: ct.prefix(ct.count - 16), tag: ct.suffix(16)),
              let plain = try? AES.GCM.open(box, using: replyKey, authenticating: Data("edgecoder-ble-seal/v1 reply|\(requestId)".utf8)),
              let body = try? JSONSerialization.jsonObject(with: plain) as? [String: Any],
              let status = body["status"] as? String, status == "completed" || status == "failed" else {
            return nil
        }
        return OpenedReply(ok: status == "completed", output: body["output"] as? String ?? "", cpuSeconds: (body["cpuSeconds"] as? NSNumber)?.doubleValue ?? 0)
    }
}

// MARK: - Pairing code (src/mesh/ble/ble-pair-code.ts)

/// The short code both screens show when allowing a nearby device, so the user can check it's the
/// right one (like Bluetooth pairing). Same as src/mesh/ble/ble-pair-code.ts, checked against
/// tests/security/fixtures/ble-pair-code-vectors.json by BLEPairCodeVectorsTests:
///   sort the two 32-byte seal keys bytewise; h = SHA-256("edgecoder-ble-pair-v1" || k1 || k2);
///   code = (h[0..4] as a big-endian UInt32) mod 1_000_000, 6 digits, shown "123 456".
enum BLEPairCode {
    static let domain = "edgecoder-ble-pair-v1"

    static func code(_ a: Data, _ b: Data) -> String? {
        guard a.count == 32, b.count == 32 else { return nil }
        let (k1, k2) = a.lexicographicallyPrecedes(b) ? (a, b) : (b, a)
        var input = Data(domain.utf8)
        input.append(k1)
        input.append(k2)
        let h = Array(SHA256.hash(data: input))
        let n = (UInt32(h[0]) << 24) | (UInt32(h[1]) << 16) | (UInt32(h[2]) << 8) | UInt32(h[3])
        let raw = String(n % 1_000_000)
        let digits = String(repeating: "0", count: 6 - raw.count) + raw
        return "\(digits.prefix(3)) \(digits.suffix(3))"
    }

    /// The code for two base64 seal keys, or nil when either isn't one.
    static func code(ownSealKey: String?, peerSealKey: String?) -> String? {
        guard let o = ownSealKey, let p = peerSealKey, BLEOfflineConsent.isSealKey(o), BLEOfflineConsent.isSealKey(p),
              let a = Data(base64Encoded: o), let b = Data(base64Encoded: p) else { return nil }
        return code(a, b)
    }
}

// MARK: - Allowed nearby devices (src/mesh/ble/ble-offline-consent.ts)

/// A device the user allowed under "Use my nearby devices over Bluetooth when offline", pinned by
/// the seal key it advertised at that moment (an agent id over BLE is self-asserted).
struct BLEOfflineDevice: Codable, Equatable {
    /// The device's EdgeCoder agent id, as it advertises it over Bluetooth.
    let agentId: String
    /// What the user calls it ("Cody's Mac"); shown as "Over Bluetooth: <name>".
    let name: String
    /// The seal key pinned when the user allowed it (base64, 32 raw X25519 bytes).
    let sealKey: String
}

/// The same list and rules as a Mac's ~/.edgecoder/ble-offline.json: prompts go only to these
/// devices, sealed to the pinned key, and only while `enabled`; and this device answers sealed
/// requests without a mesh token only from these devices (whether or not `enabled` is on, as on a
/// Mac). Nothing is allowed by default; the setting is on by default.
struct BLEOfflineConsent: Codable, Equatable {
    /// "Use my nearby devices over Bluetooth when offline" (default on).
    var enabled: Bool
    /// Devices the user allowed. Nothing else is ever sent a prompt.
    var devices: [BLEOfflineDevice]

    static let defaultConsent = BLEOfflineConsent(enabled: true, devices: [])
    static let maxDevices = 32

    /// "EC-" and the id's first 8 characters: its Bluetooth name.
    static func defaultDeviceName(_ agentId: String) -> String { "EC-\(agentId.prefix(8))" }

    /// /^[A-Za-z0-9._:-]{1,128}$/
    static func isAgentId(_ s: String) -> Bool {
        let scalars = s.unicodeScalars
        guard (1...128).contains(scalars.count) else { return false }
        return scalars.allSatisfy { $0.isASCII && (CharacterSet.alphanumerics.contains($0) || "._:-".unicodeScalars.contains($0)) }
    }

    /// /^[A-Za-z0-9+/]{43}=$/ (base64 of 32 bytes).
    static func isSealKey(_ s: String) -> Bool {
        let scalars = Array(s.unicodeScalars)
        guard scalars.count == 44, scalars[43] == "=" else { return false }
        return scalars[0..<43].allSatisfy { $0.isASCII && (CharacterSet.alphanumerics.contains($0) || $0 == "+" || $0 == "/") }
    }

    /// A consent from untrusted JSON: anything malformed (or without a pinned key) is dropped, never widened.
    static func parse(_ raw: Any?) -> BLEOfflineConsent {
        let o = raw as? [String: Any] ?? [:]
        let enabled = o["enabled"] as? Bool ?? defaultConsent.enabled
        var devices: [BLEOfflineDevice] = []
        var seen = Set<String>()
        for item in o["devices"] as? [Any] ?? [] {
            let d = item as? [String: Any]
            let agentId = (d?["agentId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let sealKey = (d?["sealKey"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard isAgentId(agentId), isSealKey(sealKey), !seen.contains(agentId) else { continue }
            seen.insert(agentId)
            let name = cleanName(d?["name"] as? String ?? "")
            devices.append(BLEOfflineDevice(agentId: agentId, name: name.isEmpty ? defaultDeviceName(agentId) : name, sealKey: sealKey))
            if devices.count >= maxDevices { break }
        }
        return BLEOfflineConsent(enabled: enabled, devices: devices)
    }

    /// Control characters to spaces, runs of whitespace to one space, trimmed, at most 60 characters.
    static func cleanName(_ raw: String) -> String {
        let noControls = String(String.UnicodeScalarView(raw.unicodeScalars.map { $0.value < 0x20 || $0.value == 0x7F ? " " : $0 }))
        let collapsed = noControls.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
        return String(collapsed.prefix(60)).trimmingCharacters(in: .whitespaces)
    }

    var json: [String: Any] {
        ["enabled": enabled, "devices": devices.map { ["agentId": $0.agentId, "name": $0.name, "sealKey": $0.sealKey] }]
    }

    /// The key pinned for `agentId`, when the user allowed it (whether or not sending is on).
    func pinnedSealKey(_ agentId: String) -> String? {
        devices.first(where: { $0.agentId == agentId })?.sealKey
    }

    /// Whether a prompt may go to `agentId` right now (allowed and sending on; the key is checked when sending).
    func allows(_ agentId: String) -> Bool {
        enabled && devices.contains(where: { $0.agentId == agentId })
    }

    /// Usable now: allowed, sending on, and advertising the key pinned for it.
    func usable(agentId: String, advertisedSealKey: String?) -> Bool {
        allows(agentId) && advertisedSealKey != nil && pinnedSealKey(agentId) == advertisedSealKey
    }

    /// Whether to answer a sealed request from `requesterId` that proved `senderKey`: only when it is
    /// the key pinned for that device here (a Mac's senderAllowed in worker-runner.ts).
    func admitsSealed(requesterId: String, senderKey: Data) -> Bool {
        guard let pinned = pinnedSealKey(requesterId) else { return false }
        return pinned == senderKey.base64EncodedString()
    }
}

/// Where the consent is kept on this device (UserDefaults, the same JSON as a Mac's ble-offline.json).
final class BLEOfflineConsentStore {
    static let shared = BLEOfflineConsentStore()
    static let storageKey = "edgecoder.bleOffline"
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    /// The saved consent; the default (on, no devices) when there is none or it can't be read.
    func load() -> BLEOfflineConsent {
        guard let data = defaults.data(forKey: Self.storageKey), let raw = try? JSONSerialization.jsonObject(with: data) else {
            return .defaultConsent
        }
        return BLEOfflineConsent.parse(raw)
    }

    /// Save (cleaned by the same rules as loading) and return what was saved.
    @discardableResult
    func save(_ consent: BLEOfflineConsent) -> BLEOfflineConsent {
        let clean = BLEOfflineConsent.parse(consent.json)
        if let data = try? JSONSerialization.data(withJSONObject: clean.json) {
            defaults.set(data, forKey: Self.storageKey)
        }
        return clean
    }
}

/// The conversation as one plain-text prompt within `maxBytes` (bluetoothPrompt in
/// src/inference-api/bluetooth-failover.ts): the system prompt first (at most a third of the room),
/// then as many of the latest messages as fit, oldest first, ending with "Assistant:".
enum BLEOfflinePrompt {
    /// What any device takes, with room to spare (an iPhone takes 16 KiB; a Mac lists every peer as a phone too).
    static let maxBytes = 15_000

    private static func cut(_ s: String, _ max: Int, fromEnd: Bool = false) -> String {
        guard s.utf8.count > max else { return s }
        guard max > 0 else { return "\u{2026}" }
        var out = fromEnd ? String(s.suffix(max)) : String(s.prefix(max))
        while out.utf8.count > max { out = fromEnd ? String(out.dropFirst()) : String(out.dropLast()) }
        return fromEnd ? "\u{2026}\(out)" : "\(out)\u{2026}"
    }

    /// `messages` as (role, content) with role "system", "user" or "assistant".
    static func build(_ messages: [(role: String, content: String)], maxBytes: Int = maxBytes) -> String {
        let note = "(Answer in plain text: tools aren't available on this device.)"
        let tail = "\n\nAssistant:"
        func line(_ m: (role: String, content: String)) -> String {
            "\(m.role == "system" ? "System" : m.role == "user" ? "User" : "Assistant"): \(m.content)"
        }
        let system = messages.filter { $0.role == "system" }.map(line).joined(separator: "\n\n")
        let head = cut(system.isEmpty ? note : "\(system)\n\(note)", maxBytes / 3)
        var room = maxBytes - head.utf8.count - tail.utf8.count - 2
        var kept: [String] = []
        for m in messages.filter({ $0.role != "system" }).reversed() where room > 0 {
            let l = line(m)
            let size = l.utf8.count + 2
            if size <= room {
                kept.insert(l, at: 0)
                room -= size
            } else {
                // The latest message always goes, cut to what's left; older ones that don't fit are left out.
                if kept.isEmpty { kept.insert(cut(l, room - 2, fromEnd: true), at: 0) }
                break
            }
        }
        return ([head] + kept).joined(separator: "\n\n") + tail
    }
}
