import CryptoKit
import Foundation
import Security

// End-to-end encrypted chats on the iPhone (docs/chat-e2e.md): the minimum to read them and to
// recover with a passkey. A port of the desktop's ChatE2E (desktop/src/lib/chat-e2e.ts) without
// turning E2E on or off, rotating keys or encrypting pushes; those stay on the desktop.
//   - this iPhone's device key; registers it, shows its safety code, accepts a key only for the
//     commitment that code was shown for (approval from another device);
//   - the recovery code; approving other devices (matching codes);
//   - passkey recovery (iOS 18+, WebAuthn PRF): wrap the keys this iPhone holds under a passkey,
//     and open them again with that passkey on a new iPhone, which then approves itself.
// Hidden unless ChatE2EFeature.isAvailable (off by default, like the desktop's switch).

enum ChatE2EFeature {
    /// The same dev switch name as the desktop's localStorage flag. Set it with the launch argument
    /// `-edgecoder-dev-chat-e2e 1` (Xcode scheme) or `defaults write`; off in every build by default.
    static let devFlag = "edgecoder-dev-chat-e2e"
    static var isAvailable: Bool {
        UserDefaults.standard.string(forKey: devFlag) == "1" || UserDefaults.standard.bool(forKey: devFlag)
    }

    /// Passkey recovery needs the WebAuthn PRF extension: iOS 18 or later.
    static var passkeyRecoverySupported: Bool {
        if #available(iOS 18.0, *) { return true }
        return false
    }
}

// MARK: - The portal's answers (src/portal/chat-e2e.ts)

struct ChatE2EStatus: Decodable, Equatable {
    struct Key: Decodable, Equatable {
        let keyId: String
        let commit: String
        let endorsedBy: String?
        let endorsement: String?
        let createdAtMs: Int64
    }
    struct Device: Decodable, Equatable {
        let deviceId: String
        let publicKey: String
        let label: String
        let status: String
        let cert: String?
        let certKeyId: String?
        let createdAtMs: Int64
    }
    struct Wrap: Decodable, Equatable {
        let keyId: String
        let wrapped: ChatE2EDeviceWrap
    }
    struct Passkey: Decodable, Equatable {
        let credentialId: String
        let keyIds: [String]
        let createdAtMs: Int64
    }

    let chatE2E: Bool
    let currentKeyId: String?
    let offProof: String?
    let keys: [Key]
    let devices: [Device]
    let wraps: [Wrap]
    /// Absent from portals older than passkey recovery.
    var passkeys: [Passkey]?
}

/// GET /me/chat-e2e/passkeys, one passkey.
struct ChatE2EPasskeyRecord: Decodable, Equatable {
    struct Wrap: Decodable, Equatable {
        let keyId: String
        let wrapped: ChatE2EPasskeyWrap
    }
    let credentialId: String
    let salt: String
    let createdAtMs: Int64
    let wraps: [Wrap]
}

protocol ChatE2EAPI {
    func status(deviceId: String) async throws -> ChatE2EStatus
    func registerDevice(deviceId: String, publicKey: String, label: String) async throws
    func approve(deviceId: String, wraps: [(keyId: String, wrapped: ChatE2EDeviceWrap)], cert: String, certKeyId: String) async throws
    func recovery() async throws -> [(keyId: String, wrapped: ChatE2EEnvelope)]
    func passkeys() async throws -> [ChatE2EPasskeyRecord]
    func putPasskey(credentialId: String, wraps: [(keyId: String, wrapped: ChatE2EPasskeyWrap)]) async throws
    func removePasskey(credentialId: String) async throws
}

/// What this iPhone keeps per account: its device key and the chat keys it trusts (kid → commit).
struct ChatE2ELocalState: Codable, Equatable {
    struct Expect: Codable, Equatable {
        let kid: String
        let commit: String
    }
    let userId: String
    let deviceId: String
    /// "se": a Secure Enclave key's opaque dataRepresentation; "sw": a software key's raw scalar.
    let keyKind: String
    let keyData: Data
    var trusted: [String: String] = [:]
    var expect: Expect?
}

protocol ChatE2ELocalStore {
    func load(userId: String) -> ChatE2ELocalState?
    func save(_ s: ChatE2ELocalState)
}

enum ChatE2EPhase: Equatable {
    /// Not loaded, or the account never turned E2E on (it has no key).
    case off
    /// The account has a key this iPhone doesn't hold yet.
    case needsApproval
    /// This iPhone holds the current key.
    case ready
}

enum ChatE2EClientError: Error, Equatable {
    case notLoaded, notReady, cannotApprove, noPasskeyRecovery, passkeyNotSetUp, passkeyCoversOlderKeysOnly
}

@MainActor
final class ChatE2EClient: ObservableObject {
    static let shared = ChatE2EClient(api: PortalChatE2EAPI(), store: ChatE2EKeychainStore())

    @Published private(set) var status: ChatE2EStatus?
    @Published private(set) var phase: ChatE2EPhase = .off

    private let api: ChatE2EAPI
    private let store: ChatE2ELocalStore
    private let label: String
    private let useSecureEnclave: Bool
    private var state: ChatE2ELocalState?
    private var device: ChatE2EDeviceKey?
    private var keys: [String: ChatE2EKey] = [:]

    init(api: ChatE2EAPI, store: ChatE2ELocalStore, label: String = "EdgeCoder iPhone", useSecureEnclave: Bool = SecureEnclave.isAvailable) {
        self.api = api
        self.store = store
        self.label = label
        self.useSecureEnclave = useSecureEnclave
    }

    var deviceId: String? { state?.deviceId }
    var userId: String? { state?.userId }
    func hasKey(_ kid: String) -> Bool { keys[kid] != nil }

    // MARK: session

    /// Signed in as `userId`: this iPhone's device key for that account (made the first time).
    func load(userId: String) throws {
        if state?.userId == userId { return }
        unload()
        if let s = store.load(userId: userId), let d = try? Self.deviceKey(s) {
            state = s
            device = d
        } else {
            try newDevice(userId: userId)
        }
    }

    /// Signed out: unlocked keys are forgotten (the device key stays in the keychain).
    func unload() {
        state = nil
        device = nil
        keys.removeAll()
        status = nil
        phase = .off
    }

    private static func deviceKey(_ s: ChatE2ELocalState) throws -> ChatE2EDeviceKey {
        if s.keyKind == "se" { return ChatE2ESecureEnclaveDeviceKey(agreement: try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: s.keyData)) }
        return ChatE2ESoftwareDeviceKey(agreement: try P256.KeyAgreement.PrivateKey(rawRepresentation: s.keyData))
    }

    private func newDevice(userId: String) throws {
        let s: ChatE2ELocalState
        let deviceId = "d_\(ChatE2ECrypto.b64u(ChatE2ECrypto.randomBytes(12)))"
        if useSecureEnclave, let se = try? SecureEnclave.P256.KeyAgreement.PrivateKey() {
            s = ChatE2ELocalState(userId: userId, deviceId: deviceId, keyKind: "se", keyData: se.dataRepresentation)
            device = ChatE2ESecureEnclaveDeviceKey(agreement: se)
        } else {
            let sw = P256.KeyAgreement.PrivateKey()
            s = ChatE2ELocalState(userId: userId, deviceId: deviceId, keyKind: "sw", keyData: sw.rawRepresentation)
            device = ChatE2ESoftwareDeviceKey(agreement: sw)
        }
        state = s
        keys.removeAll()
        store.save(s)
    }

    private func need() throws -> (ChatE2ELocalState, ChatE2EDeviceKey) {
        guard let s = state, let d = device else { throw ChatE2EClientError.notLoaded }
        return (s, d)
    }

    // MARK: state from the portal

    /// Read the account's state, register this iPhone (accounts that use E2E only), open what it may trust.
    @discardableResult
    func refresh() async throws -> ChatE2EStatus {
        var (s, d) = try need()
        var v = try await api.status(deviceId: s.deviceId)
        var me = v.devices.first { $0.deviceId == s.deviceId }
        if let m = me, m.status == "revoked" || m.publicKey != d.publicKey {
            // Removed (or the id is taken by another key): start over as a new device.
            try newDevice(userId: s.userId)
            (s, d) = try need()
            v = try await api.status(deviceId: s.deviceId)
            me = nil
        }
        if me == nil, v.currentKeyId != nil {
            try await api.registerDevice(deviceId: s.deviceId, publicKey: d.publicKey, label: label)
            v = try await api.status(deviceId: s.deviceId)
        }
        unlock(v)
        status = v
        updatePhase()
        return v
    }

    private func updatePhase() {
        guard let cur = status?.currentKeyId else { phase = .off; return }
        phase = keys[cur] != nil ? .ready : .needsApproval
    }

    /// Opens wraps for keys this iPhone trusts (pinned, the one its code was shown for, or endorsed by one it holds).
    private func unlock(_ v: ChatE2EStatus) {
        guard var s = state, let d = device else { return }
        let wraps = Dictionary(v.wraps.map { ($0.keyId, $0.wrapped) }, uniquingKeysWith: { a, _ in a })
        var changed = false
        func tryOpen(_ kid: String, _ expected: String) {
            guard keys[kid] == nil, let w = wraps[kid], w.kid == kid,
                  let key = try? ChatE2ECrypto.unwrapForDevice(w, deviceId: s.deviceId, device: d),
                  key.commit == expected else { return }
            keys[kid] = key
            if s.trusted[kid] != expected { s.trusted[kid] = expected; changed = true }
        }
        for (kid, commit) in s.trusted { tryOpen(kid, commit) }
        if let e = s.expect, keys[e.kid] == nil {
            tryOpen(e.kid, e.commit)
            if keys[e.kid] != nil { s.expect = nil; changed = true }
        }
        var progress = true
        while progress {
            progress = false
            for k in v.keys where keys[k.keyId] == nil {
                guard let byId = k.endorsedBy, let mac = k.endorsement, let by = keys[byId],
                      ChatE2ECrypto.verifyEndorsement(by: by, nextKid: k.keyId, nextCommit: k.commit, mac: mac) else { continue }
                tryOpen(k.keyId, k.commit)
                if keys[k.keyId] != nil { progress = true }
            }
        }
        state = s
        if changed { store.save(s) }
    }

    private var current: ChatE2EKey? { status?.currentKeyId.flatMap { keys[$0] } }

    // MARK: approval

    /// This iPhone, waiting for approval: the code to compare with the approving device.
    func mySafetyCode() throws -> String? {
        var (s, d) = try need()
        guard let v = status, let cur = v.keys.first(where: { $0.keyId == v.currentKeyId }), keys[cur.keyId] == nil else { return nil }
        if s.expect != .init(kid: cur.keyId, commit: cur.commit) {
            s.expect = .init(kid: cur.keyId, commit: cur.commit)
            state = s
            store.save(s)
        }
        return ChatE2ECrypto.safetyCode(devicePublicKey: d.publicKey, kid: cur.keyId, commit: cur.commit)
    }

    struct PendingDevice: Equatable, Identifiable {
        let deviceId: String
        let label: String
        let code: String
        var id: String { deviceId }
    }

    /// Devices waiting for approval, each with the code it should be showing.
    func pendingDevices() -> [PendingDevice] {
        guard let cur = current, let v = status else { return [] }
        return v.devices.filter { $0.status == "pending" }.map {
            PendingDevice(deviceId: $0.deviceId, label: $0.label, code: ChatE2ECrypto.safetyCode(devicePublicKey: $0.publicKey, kid: cur.kid, commit: cur.commit))
        }
    }

    /// Approve a waiting device (only after the owner saw the same code on both): every key this iPhone holds.
    func approve(deviceId: String) async throws {
        guard let cur = current, let d = status?.devices.first(where: { $0.deviceId == deviceId && $0.status == "pending" }) else { throw ChatE2EClientError.cannotApprove }
        let wraps = try keys.values.map { (keyId: $0.kid, wrapped: try ChatE2ECrypto.wrapForDevice($0, deviceId: d.deviceId, devicePublicKey: d.publicKey)) }
        try await api.approve(deviceId: deviceId, wraps: wraps, cert: ChatE2ECrypto.certifyDevice(cur, deviceId: d.deviceId, publicKey: d.publicKey), certKeyId: cur.kid)
        try await refresh()
    }

    // MARK: recovery (code or passkey): open keys, trust them, approve this iPhone

    func recover(code: String) async throws {
        let (s, _) = try need()
        var opened: [ChatE2EKey] = []
        for r in try await api.recovery() {
            do { opened.append(try ChatE2ECrypto.unwrapWithRecovery(r.wrapped, code: code, userId: s.userId)) } catch ChatE2EError.badRecoveryCode { throw ChatE2EError.badRecoveryCode } catch {}
        }
        guard !opened.isEmpty else { throw ChatE2EError.badRecoveryCode }
        try await adoptAndApproveSelf(opened)
    }

    /// Keys opened by something only the owner has (AES-GCM authenticates: the portal can't forge
    /// one that opens): trusted, then this iPhone approves itself under the current key.
    private func adoptAndApproveSelf(_ opened: [ChatE2EKey]) async throws {
        var (s, d) = try need()
        for k in opened {
            keys[k.kid] = k
            s.trusted[k.kid] = k.commit
        }
        s.expect = nil
        state = s
        store.save(s)
        try await refresh()
        guard let cur = current else { throw ChatE2EClientError.passkeyCoversOlderKeysOnly }
        (s, d) = try need()
        try? await api.registerDevice(deviceId: s.deviceId, publicKey: d.publicKey, label: label)
        let wraps = try keys.values.map { (keyId: $0.kid, wrapped: try ChatE2ECrypto.wrapForDevice($0, deviceId: s.deviceId, devicePublicKey: d.publicKey)) }
        try await api.approve(deviceId: s.deviceId, wraps: wraps, cert: ChatE2ECrypto.certifyDevice(cur, deviceId: s.deviceId, publicKey: d.publicKey), certKeyId: cur.kid)
        try await refresh()
    }

    // MARK: passkey recovery (the PRF output comes from PasskeyPRF on iOS 18+)

    /// Recovery passkeys and whether each opens the current key.
    var passkeySummaries: [(credentialId: String, coversCurrentKey: Bool)] {
        guard let v = status else { return [] }
        return (v.passkeys ?? []).map { ($0.credentialId, v.currentKeyId.map($0.keyIds.contains) ?? false) }
    }

    /// Set up (or update) passkey recovery: every key this iPhone holds, wrapped under the PRF
    /// output the passkey gave for `salt`. Needs this iPhone to hold the current key.
    func setUpPasskey(credentialId: Data, prf: Data, salt: Data) async throws {
        let (s, _) = try need()
        guard current != nil else { throw ChatE2EClientError.notReady }
        let wraps = try keys.values.sorted { $0.kid < $1.kid }.map {
            (keyId: $0.kid, wrapped: try ChatE2ECrypto.wrapForPasskey($0, prf: prf, salt: salt, credentialId: credentialId, userId: s.userId))
        }
        try await api.putPasskey(credentialId: ChatE2ECrypto.b64u(credentialId), wraps: wraps)
        try await refresh()
    }

    /// The passkeys to ask (credential id → PRF salt) for "Recover with passkey".
    func passkeyRecoveryRequest() async throws -> [Data: Data] {
        var out: [Data: Data] = [:]
        for p in try await api.passkeys() {
            if let cid = try? ChatE2ECrypto.fromB64u(p.credentialId), let salt = try? ChatE2ECrypto.fromB64u(p.salt), salt.count == ChatE2ECrypto.prfBytes { out[cid] = salt }
        }
        guard !out.isEmpty else { throw ChatE2EClientError.noPasskeyRecovery }
        return out
    }

    /// Open the keys a passkey wrapped (with the PRF output it just gave) and approve this iPhone.
    func recover(credentialId: Data, prf: Data) async throws {
        let (s, _) = try need()
        let cid = ChatE2ECrypto.b64u(credentialId)
        guard let p = try await api.passkeys().first(where: { $0.credentialId == cid }) else { throw ChatE2EClientError.passkeyNotSetUp }
        var opened: [ChatE2EKey] = []
        for w in p.wraps where w.wrapped.kid == w.keyId && w.wrapped.cid == cid {
            opened.append(try ChatE2ECrypto.unwrapWithPasskey(w.wrapped, prf: prf, userId: s.userId))
        }
        guard !opened.isEmpty else { throw ChatE2EError.badPasskey }
        try await adoptAndApproveSelf(opened)
    }

    func removePasskey(credentialId: String) async throws {
        try await api.removePasskey(credentialId: credentialId)
        try await refresh()
    }

    // MARK: reading synced chats

    private var lastRefreshForUnknownKey: Date?

    /// Signed in as `userId` with the switch on: loaded and refreshed (for the sync's pulls). A key
    /// id this iPhone doesn't hold (a rotation elsewhere) refreshes again, at most once a minute.
    func ensureLoaded(userId: String, kids: Set<String> = []) async {
        guard ChatE2EFeature.isAvailable else { return }
        if state?.userId != userId { try? load(userId: userId) }
        if status == nil {
            _ = try? await refresh()
        } else if kids.contains(where: { keys[$0] == nil }), Date().timeIntervalSince(lastRefreshForUnknownKey ?? .distantPast) > 60 {
            lastRefreshForUnknownKey = Date()
            _ = try? await refresh()
        }
    }

    /// A pulled page with every envelope this iPhone can open opened. Ones it can't keep the
    /// portal's placeholder text (and the "Encrypted chat" title).
    func open(conversationId: String, head: SyncPulledHead, messages: [SyncMessage]) -> (SyncPulledHead, [SyncMessage]) {
        let ring: (String) -> ChatE2EKey? = { [keys] in keys[$0] }
        var h = head
        if let env = head.e2eTitle, let data = try? ChatE2ECrypto.decryptField(keys: ring, conversationId: conversationId, field: "title", envelope: env),
           let title = try? JSONDecoder().decode(String.self, from: data) {
            h.title = title
        }
        if let env = head.e2eMeta, let data = try? ChatE2ECrypto.decryptField(keys: ring, conversationId: conversationId, field: "meta", envelope: env),
           let meta = try? JSONDecoder().decode(SyncMeta.self, from: data) {
            h.meta = meta
        }
        let out = messages.map { m -> SyncMessage in
            guard let env = m.e2e, let r = try? ChatE2ECrypto.decryptMessage(keys: ring, conversationId: conversationId, messageId: m.messageId, role: m.role, envelope: env) else { return m }
            // The portal's updatedAtMs is kept for sync bookkeeping (the AAD's time may differ when it clamped).
            return SyncMessage(messageId: m.messageId, role: m.role, content: r.body.content, createdAtMs: m.createdAtMs, updatedAtMs: m.updatedAtMs, inProgress: m.inProgress, extra: r.body.extra)
        }
        return (h, out)
    }
}

// MARK: - Portal and keychain

struct PortalChatE2EAPI: ChatE2EAPI {
    var baseURL: URL { APIClient.shared.config.portalBaseURL }

    private struct DeviceWrapItem: Encodable { let keyId: String; let wrapped: ChatE2EDeviceWrap }
    private struct PasskeyWrapItem: Encodable { let keyId: String; let wrapped: ChatE2EPasskeyWrap }
    private struct RecoveryItem: Decodable { let keyId: String; let wrapped: ChatE2EEnvelope }

    private func call(_ path: String, method: String = "GET", query: [URLQueryItem] = [], body: Encodable? = nil) async throws -> Data {
        var comps = URLComponents(url: baseURL.appending(path: path), resolvingAgainstBaseURL: false)
        if !query.isEmpty { comps?.queryItems = query }
        guard let url = comps?.url else { throw APIClientError.invalidURL }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = 30
        req.httpShouldHandleCookies = true
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(AnyEncodable(body))
        }
        let (data, response) = try await URLSession.shared.data(for: req)
        guard let http = response as? HTTPURLResponse else { throw SyncHTTPError(status: 0) }
        guard (200...299).contains(http.statusCode) else { throw SyncHTTPError(status: http.statusCode) }
        return data
    }

    func status(deviceId: String) async throws -> ChatE2EStatus {
        try JSONDecoder().decode(ChatE2EStatus.self, from: await call("/me/chat-e2e", query: [URLQueryItem(name: "deviceId", value: deviceId)]))
    }

    func registerDevice(deviceId: String, publicKey: String, label: String) async throws {
        _ = try await call("/me/chat-e2e/devices", method: "POST", body: ["deviceId": deviceId, "publicKey": publicKey, "label": label])
    }

    func approve(deviceId: String, wraps: [(keyId: String, wrapped: ChatE2EDeviceWrap)], cert: String, certKeyId: String) async throws {
        struct Body: Encodable { let wraps: [DeviceWrapItem]; let cert: String; let certKeyId: String }
        _ = try await call("/me/chat-e2e/devices/\(deviceId)/approve", method: "POST", body: Body(wraps: wraps.map { DeviceWrapItem(keyId: $0.keyId, wrapped: $0.wrapped) }, cert: cert, certKeyId: certKeyId))
    }

    func recovery() async throws -> [(keyId: String, wrapped: ChatE2EEnvelope)] {
        struct R: Decodable { let recovery: [RecoveryItem] }
        return try JSONDecoder().decode(R.self, from: await call("/me/chat-e2e/recovery")).recovery.map { ($0.keyId, $0.wrapped) }
    }

    func passkeys() async throws -> [ChatE2EPasskeyRecord] {
        struct R: Decodable { let passkeys: [ChatE2EPasskeyRecord] }
        return try JSONDecoder().decode(R.self, from: await call("/me/chat-e2e/passkeys")).passkeys
    }

    func putPasskey(credentialId: String, wraps: [(keyId: String, wrapped: ChatE2EPasskeyWrap)]) async throws {
        struct Body: Encodable { let wraps: [PasskeyWrapItem] }
        _ = try await call("/me/chat-e2e/passkeys/\(credentialId)", method: "PUT", body: Body(wraps: wraps.map { PasskeyWrapItem(keyId: $0.keyId, wrapped: $0.wrapped) }))
    }

    func removePasskey(credentialId: String) async throws {
        _ = try await call("/me/chat-e2e/passkeys/\(credentialId)", method: "DELETE")
    }
}

/// The device key and trusted commitments, per account, in the keychain (this device only, after first unlock).
struct ChatE2EKeychainStore: ChatE2ELocalStore {
    private let service = "io.edgecoder.chat-e2e"

    func load(userId: String) -> ChatE2ELocalState? {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: userId, kSecReturnData as String: true]
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return try? JSONDecoder().decode(ChatE2ELocalState.self, from: data)
    }

    func save(_ s: ChatE2ELocalState) {
        guard let data = try? JSONEncoder().encode(s) else { return }
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: s.userId]
        let attrs: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        if SecItemUpdate(q as CFDictionary, attrs as CFDictionary) == errSecItemNotFound {
            SecItemAdd(q.merging(attrs) { _, b in b } as CFDictionary, nil)
        }
    }
}
