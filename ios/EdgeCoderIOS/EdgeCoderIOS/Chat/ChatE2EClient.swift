import CryptoKit
import Foundation
import Security

// End-to-end encrypted chats on the iPhone (docs/chat-e2e.md): a port of the desktop's ChatE2E
// (desktop/src/lib/chat-e2e.ts), the same steps in the same order.
//   - this iPhone's device key; registers it, shows its safety code, accepts a key only for the
//     commitment that code was shown for (approval from another device);
//   - the recovery code; approving other devices (matching codes);
//   - turning E2E on (the account key and its recovery code), off (with a key holder's proof),
//     and rotating (removing a device: a new key endorsed by the current one);
//   - sealing what the sync pushes (ChatSyncSealer) and opening what it pulls;
//   - passkey recovery (iOS 18+, WebAuthn PRF): wrap the keys this iPhone holds under one of the
//     account's passkeys, and open them again with that passkey on a new iPhone, which then approves itself;
//   - post-quantum wraps (iOS 26+, CryptoKit ML-KEM-768): this iPhone keeps an ML-KEM key too,
//     publishes it with a certificate once it holds a key, re-wraps its own keys as v2, wraps v2 to
//     every device with a certified ML-KEM key, and offers the chat-key rotation that finishes the
//     upgrade once every device is post-quantum (docs/chat-e2e.md, "Post-quantum device wraps").
// Hidden unless ChatE2EFeature.isAvailable (off by default, like the desktop's switch).

enum ChatE2EFeature {
    /// The same dev switch name as the desktop's localStorage flag. Set it with the launch argument
    /// `-edgecoder-dev-chat-e2e 1` (Xcode scheme) or `defaults write`; off in every build by default.
    static let devFlag = "edgecoder-dev-chat-e2e"
    static var isAvailable: Bool {
        UserDefaults.standard.string(forKey: devFlag) == "1" || UserDefaults.standard.bool(forKey: devFlag)
    }

    /// Post-quantum (v2) device wraps need CryptoKit ML-KEM-768: iOS 26 or later. Older iPhones stay
    /// on the classical P-256 wrap and show as "Classic encryption" in the device list.
    static var postQuantumSupported: Bool {
        if #available(iOS 26.0, *) { return true }
        return false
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
        /// Post-quantum devices: ML-KEM-768 key and a key holder's certificate over it (absent from older portals).
        var kemPublicKey: String? = nil
        var kemCert: String? = nil
        var kemCertKeyId: String? = nil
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

/// POST /me/chat-e2e/keys: a new current key, its wraps and certificates, and (replacing the old) recovery wraps.
struct ChatE2ENewKey: Encodable, Equatable {
    struct Wrap: Encodable, Equatable { let deviceId: String; let wrapped: ChatE2EDeviceWrap }
    struct Cert: Encodable, Equatable { let deviceId: String; let cert: String }
    struct Recovery: Encodable, Equatable { let keyId: String; let wrapped: ChatE2EEnvelope }
    let keyId: String
    let commit: String
    var endorsedBy: String?
    var endorsement: String?
    let wraps: [Wrap]
    let certs: [Cert]
    let recovery: [Recovery]
}

protocol ChatE2EAPI {
    func status(deviceId: String) async throws -> ChatE2EStatus
    func registerDevice(deviceId: String, publicKey: String, label: String) async throws
    /// PUT /me/chat-e2e/devices/:id/kem: this device's ML-KEM-768 key and its certificate.
    func putKem(deviceId: String, kemPublicKey: String, kemCert: String, kemCertKeyId: String) async throws
    func putKey(_ k: ChatE2ENewKey) async throws
    func approve(deviceId: String, wraps: [(keyId: String, wrapped: ChatE2EDeviceWrap)], cert: String, certKeyId: String) async throws
    func setEnabled(_ on: Bool, offProof: String?) async throws
    func recovery() async throws -> [(keyId: String, wrapped: ChatE2EEnvelope)]
    func revokeDevice(deviceId: String) async throws
    func passkeys() async throws -> [ChatE2EPasskeyRecord]
    /// The signed-in account's own passkey credential ids (base64url): the only ones offered for recovery.
    func accountPasskeyIds() async throws -> [String]
    func putPasskey(credentialId: String, wraps: [(keyId: String, wrapped: ChatE2EPasskeyWrap)]) async throws
    func removePasskey(credentialId: String) async throws
}

/// How the sync pushes now (desktop pushMode): plain (E2E off), locked (on, but this iPhone can't
/// encrypt yet: nothing is sent), or sealed under the current key.
enum ChatE2EPushMode: Equatable {
    case plain
    case locked
    case sealed(kid: String)
}

/// What ConversationSync needs to push end-to-end encrypted chats (ChatE2EClient; tests stand in).
@MainActor
protocol ChatSyncSealer: AnyObject {
    func pushMode(userId: String) async -> ChatE2EPushMode
    func sealMessage(conversationId: String, _ m: SyncMessage) throws -> SyncMessage
    func sealTitle(conversationId: String, _ title: String) throws -> ChatE2EEnvelope
    /// A push was refused (409 e2e_required: turned on from another device): read the account's state again.
    func refreshAfterRefusal() async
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
    /// The ML-KEM-768 key (iOS 26+): "se" a Secure Enclave key's dataRepresentation, "sw" a 64-byte
    /// seed. Absent before post-quantum wraps, or on iOS before 26: made on the next load.
    var kemKind: String?
    var kemData: Data?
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
    case needsApproval, cannotRevokeSelf, noAccountPasskey
}

@MainActor
final class ChatE2EClient: ObservableObject {
    static let shared = ChatE2EClient(api: PortalChatE2EAPI(), store: ChatE2EKeychainStore())

    @Published private(set) var status: ChatE2EStatus?
    @Published private(set) var phase: ChatE2EPhase = .off
    /// A recovery code the owner hasn't confirmed saving yet. Set the moment the portal accepts the
    /// key with its recovery wraps (turning on, a rotation), before any later step that could fail,
    /// so a failure after that still shows the code. Cleared by recoveryCodeSaved() or signing out.
    @Published private(set) var pendingRecoveryCode: String?

    private let api: ChatE2EAPI
    private let store: ChatE2ELocalStore
    private let label: String
    private let useSecureEnclave: Bool
    private let postQuantum: Bool
    private var state: ChatE2ELocalState?
    private var device: ChatE2EDeviceKey?
    /// This iPhone's ML-KEM-768 key (iOS 26+ only).
    private var kem: ChatE2EKemKey?
    private var migrating = false
    private var keys: [String: ChatE2EKey] = [:]
    /// Called after this iPhone's E2E state changed here (on, off, approved, rotated): the sync pushes what waits.
    var onChange: (() -> Void)?

    init(api: ChatE2EAPI, store: ChatE2ELocalStore, label: String = "EdgeCoder iPhone", useSecureEnclave: Bool = SecureEnclave.isAvailable, postQuantum: Bool = ChatE2EFeature.postQuantumSupported) {
        self.api = api
        self.store = store
        self.label = label
        self.useSecureEnclave = useSecureEnclave
        self.postQuantum = postQuantum && ChatE2EFeature.postQuantumSupported
    }

    /// Whether this iPhone has an ML-KEM key (iOS 26+): it then gets v2 wraps and makes them.
    var isPostQuantum: Bool { kem != nil }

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
        loadKem()
    }

    /// This iPhone's ML-KEM key: loaded, or made (iOS 26+) and saved with the rest of the state.
    private func loadKem() {
        kem = nil
        guard postQuantum, var s = state else { return }
        if #available(iOS 26.0, *) {
            if let kind = s.kemKind, let data = s.kemData {
                if kind == "se", let k = try? SecureEnclave.MLKEM768.PrivateKey(dataRepresentation: data) { kem = ChatE2ESecureEnclaveKemKey(key: k); return }
                if kind == "sw", let k = try? MLKEM768.PrivateKey(seedRepresentation: data, publicKey: nil) { kem = ChatE2ESoftwareKemKey(key: k); return }
            }
            if useSecureEnclave, let se = try? SecureEnclave.MLKEM768.PrivateKey() {
                s.kemKind = "se"
                s.kemData = se.dataRepresentation
                kem = ChatE2ESecureEnclaveKemKey(key: se)
            } else if let sw = try? MLKEM768.PrivateKey() {
                s.kemKind = "sw"
                s.kemData = sw.seedRepresentation
                kem = ChatE2ESoftwareKemKey(key: sw)
            } else {
                return
            }
            state = s
            store.save(s)
        }
    }

    /// Signed out: unlocked keys are forgotten (the device key stays in the keychain).
    func unload() {
        state = nil
        device = nil
        kem = nil
        keys.removeAll()
        status = nil
        phase = .off
        pendingRecoveryCode = nil
    }

    /// The owner tapped "I saved it".
    func recoveryCodeSaved() { pendingRecoveryCode = nil }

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
        loadKem()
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
        if kem != nil, phase == .ready, !migrating {
            migrating = true
            defer { migrating = false }
            if try await migrateToPostQuantum(v) { return try await refresh() }
        }
        return v
    }

    // MARK: post-quantum (v2) wraps

    /// The v2 migration for this iPhone (it holds the current key and has an ML-KEM key):
    /// publish its ML-KEM key with a certificate under the current key (again if the portal lost or
    /// changed it), then re-wrap every key it holds as v2 for itself, which replaces its v1 wraps on
    /// the portal (one row per key and device). True when it changed something.
    private func migrateToPostQuantum(_ v: ChatE2EStatus) async throws -> Bool {
        guard let s = state, let d = device, let kem, let cur = current,
              let me = v.devices.first(where: { $0.deviceId == s.deviceId }), me.status == "active" else { return false }
        var changed = false
        let certified = me.kemPublicKey == kem.publicKey && me.kemCert != nil && me.kemCertKeyId.flatMap { keys[$0] }.map {
            ChatE2ECrypto.verifyDeviceKemCert($0, deviceId: s.deviceId, publicKey: d.publicKey, kemPublicKey: kem.publicKey, cert: me.kemCert!)
        } == true
        if !certified {
            try await api.putKem(deviceId: s.deviceId, kemPublicKey: kem.publicKey, kemCert: ChatE2ECrypto.certifyDeviceKem(cur, deviceId: s.deviceId, publicKey: d.publicKey, kemPublicKey: kem.publicKey), kemCertKeyId: cur.kid)
            changed = true
        }
        let v2 = Set(v.wraps.filter { $0.wrapped.v == 2 }.map(\.keyId))
        if keys.keys.contains(where: { !v2.contains($0) }) {
            let wraps = try keys.values.sorted { $0.kid < $1.kid }.map { (keyId: $0.kid, wrapped: try selfWrap($0)) }
            try await api.approve(deviceId: s.deviceId, wraps: wraps, cert: ChatE2ECrypto.certifyDevice(cur, deviceId: s.deviceId, publicKey: d.publicKey), certKeyId: cur.kid)
            changed = true
        }
        return changed
    }

    /// A key wrapped for this iPhone: v2 with its own ML-KEM key (iOS 26+), else v1.
    private func selfWrap(_ key: ChatE2EKey) throws -> ChatE2EDeviceWrap {
        let (s, d) = try need()
        if #available(iOS 26.0, *), let kem {
            return try ChatE2ECrypto.wrapForDeviceV2(key, deviceId: s.deviceId, devicePublicKey: d.publicKey, kemPublicKey: kem.publicKey)
        }
        return try ChatE2ECrypto.wrapForDevice(key, deviceId: s.deviceId, devicePublicKey: d.publicKey)
    }

    /// The ML-KEM key of `dev` when a key this iPhone holds certified it (the portal can't make one up).
    private func certifiedKem(_ dev: ChatE2EStatus.Device) -> String? {
        guard let kemPub = dev.kemPublicKey, let cert = dev.kemCert, let by = dev.kemCertKeyId.flatMap({ keys[$0] }),
              ChatE2ECrypto.verifyDeviceKemCert(by, deviceId: dev.deviceId, publicKey: dev.publicKey, kemPublicKey: kemPub, cert: cert) else { return nil }
        return kemPub
    }

    /// A key wrapped for another device: v2 when it has a certified ML-KEM key and this iPhone can do
    /// ML-KEM (iOS 26+), else v1 (older iPhones, the desktop).
    private func wrap(_ key: ChatE2EKey, for dev: ChatE2EStatus.Device) throws -> ChatE2EDeviceWrap {
        if dev.deviceId == state?.deviceId { return try selfWrap(key) }
        if #available(iOS 26.0, *), postQuantum, let kemPub = certifiedKem(dev) {
            return try ChatE2ECrypto.wrapForDeviceV2(key, deviceId: dev.deviceId, devicePublicKey: dev.publicKey, kemPublicKey: kemPub)
        }
        return try ChatE2ECrypto.wrapForDevice(key, deviceId: dev.deviceId, devicePublicKey: dev.publicKey)
    }

    /// The device list's encryption line: post-quantum (v2 wraps), or classic (P-256 wraps only).
    /// Same words as the desktop's list.
    static func cryptoLabel(postQuantum: Bool, label: String) -> String {
        if postQuantum { return "Post-quantum encryption" }
        return label.localizedCaseInsensitiveContains("iphone") ? "Classic encryption — update iOS for post-quantum" : "Classic encryption"
    }

    /// Whether a device gets post-quantum wraps (shown in Settings; "Classic encryption" otherwise).
    func isPostQuantum(deviceId: String) -> Bool {
        if deviceId == state?.deviceId { return kem != nil }
        return status?.devices.first(where: { $0.deviceId == deviceId }).flatMap(certifiedKem) != nil
    }

    /// The last step of the upgrade (owner decision, 2026-12-04): once every active device is
    /// post-quantum and the current key was ever wrapped classically (its id isn't `kq_`), rotate it,
    /// so a P-256 wrap someone recorded before the migration doesn't open new chats. Old chats stay
    /// under their old keys (forward-only). Needs a new recovery code, so the owner starts it.
    var canFinishPostQuantumUpgrade: Bool {
        guard kem != nil, phase == .ready, let cur = current, !cur.isPostQuantumOnly else { return false }
        let active = (status?.devices ?? []).filter { $0.status == "active" }
        return !active.isEmpty && active.allSatisfy { isPostQuantum(deviceId: $0.deviceId) }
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
                  let key = try? ChatE2ECrypto.unwrapForDevice(w, deviceId: s.deviceId, device: d, kem: kem),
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
        defer { onChange?() }
        guard let cur = current, let d = status?.devices.first(where: { $0.deviceId == deviceId && $0.status == "pending" }) else { throw ChatE2EClientError.cannotApprove }
        let wraps = try keys.values.map { (keyId: $0.kid, wrapped: try wrap($0, for: d)) }
        try await api.approve(deviceId: deviceId, wraps: wraps, cert: ChatE2ECrypto.certifyDevice(cur, deviceId: d.deviceId, publicKey: d.publicKey), certKeyId: cur.kid)
        try await refresh()
    }

    // MARK: turning it on and off, rotating (desktop enable / disable / rotate)

    /// Turn E2E on for the account. The first time this makes the account's chat key and returns
    /// the recovery code to show once (never stored anywhere readable). Turned on again after an
    /// "off": a rotation, so the old off proof can't be replayed. Otherwise (the key already
    /// exists, made here earlier or on another device): the setting only, and nil.
    /// The code is also in pendingRecoveryCode as soon as the portal has its wrap, so a failure in
    /// a later step (turning the setting on, reading the state back) doesn't lose it.
    @discardableResult
    func enable() async throws -> String? {
        let (s, d) = try need()
        let v = try await refresh()
        if let cur = v.currentKeyId, keys[cur] == nil { throw ChatE2EClientError.needsApproval }
        var recoveryCode: String?
        if v.currentKeyId != nil, !v.chatE2E, v.offProof != nil {
            recoveryCode = try await rotate()
        } else if v.currentKeyId == nil {
            let key = try ChatE2EKey.generate(postQuantumOnly: kem != nil)
            let code = ChatE2ECrypto.generateRecoveryCode()
            try await api.registerDevice(deviceId: s.deviceId, publicKey: d.publicKey, label: label)
            try await api.putKey(ChatE2ENewKey(
                keyId: key.kid, commit: key.commit,
                wraps: [.init(deviceId: s.deviceId, wrapped: try selfWrap(key))],
                certs: [.init(deviceId: s.deviceId, cert: ChatE2ECrypto.certifyDevice(key, deviceId: s.deviceId, publicKey: d.publicKey))],
                recovery: [.init(keyId: key.kid, wrapped: try ChatE2ECrypto.wrapForRecovery(key, code: code, userId: s.userId))]
            ))
            pendingRecoveryCode = code
            trust(key)
            recoveryCode = code
        }
        try await api.setEnabled(true, offProof: nil)
        try await refresh()
        onChange?()
        return recoveryCode
    }

    /// Turn the setting off with a key holder's proof: chats go up again sealed only at rest.
    func disable() async throws {
        try await refresh()
        try await api.setEnabled(false, offProof: current.map(ChatE2ECrypto.offProof))
        try await refresh()
        onChange?()
    }

    /// A new current key (after a lost device, or "Make a new recovery code" with no device
    /// removed): endorsed by the current one, wrapped only for active devices whose certificate
    /// verifies, and a new recovery code covering every key this iPhone holds (the portal deletes the
    /// old recovery wraps, so the old code stops working). Also in pendingRecoveryCode. Old
    /// messages stay under their old keys. Passkeys keep only the keys they had ("Update passkey
    /// recovery" asks the passkey again), so a lost device's passkey doesn't silently get the new key.
    @discardableResult
    func rotate(revoke: String? = nil) async throws -> String {
        let (s0, _) = try need()
        guard let cur = current, status != nil else { throw ChatE2EClientError.notReady }
        if let revoke {
            if revoke == s0.deviceId { throw ChatE2EClientError.cannotRevokeSelf }
            try await api.revokeDevice(deviceId: revoke)
            try await refresh()
        }
        let (s, d) = try need()
        var recipients: [ChatE2EStatus.Device] = []
        for dev in status?.devices ?? [] where dev.status == "active" && dev.deviceId != revoke {
            if dev.deviceId != s.deviceId {
                guard let byId = dev.certKeyId, let by = keys[byId], let cert = dev.cert,
                      ChatE2ECrypto.verifyDeviceCert(by, deviceId: dev.deviceId, publicKey: dev.publicKey, cert: cert) else { continue }
            }
            recipients.append(dev)
        }
        if !recipients.contains(where: { $0.deviceId == s.deviceId }) {
            recipients.append(.init(deviceId: s.deviceId, publicKey: d.publicKey, label: label, status: "active", cert: nil, certKeyId: nil, createdAtMs: 0))
        }
        // Every recipient post-quantum: the new key is born with v2 wraps only (a `kq_` id).
        let next = try ChatE2EKey.generate(postQuantumOnly: kem != nil && recipients.allSatisfy { isPostQuantum(deviceId: $0.deviceId) })
        var wraps: [ChatE2ENewKey.Wrap] = []
        var certs: [ChatE2ENewKey.Cert] = []
        for dev in recipients {
            wraps.append(.init(deviceId: dev.deviceId, wrapped: try wrap(next, for: dev)))
            certs.append(.init(deviceId: dev.deviceId, cert: ChatE2ECrypto.certifyDevice(next, deviceId: dev.deviceId, publicKey: dev.publicKey)))
        }
        let code = ChatE2ECrypto.generateRecoveryCode()
        let all = keys.values.sorted { $0.kid < $1.kid } + [next]
        let recovery = try all.map { ChatE2ENewKey.Recovery(keyId: $0.kid, wrapped: try ChatE2ECrypto.wrapForRecovery($0, code: code, userId: s.userId)) }
        try await api.putKey(ChatE2ENewKey(
            keyId: next.kid, commit: next.commit, endorsedBy: cur.kid,
            endorsement: ChatE2ECrypto.endorseKey(by: cur, nextKid: next.kid, nextCommit: next.commit),
            wraps: wraps, certs: certs, recovery: recovery
        ))
        // The portal replaced the recovery wraps: only this code opens them now. Shown even if a later step fails.
        pendingRecoveryCode = code
        trust(next)
        try await refresh()
        onChange?()
        return code
    }

    /// A key this iPhone made: trusted (and its commitment pinned) right away.
    private func trust(_ key: ChatE2EKey) {
        guard var s = state else { return }
        keys[key.kid] = key
        s.trusted[key.kid] = key.commit
        state = s
        store.save(s)
    }

    /// The account's devices that aren't removed, for Settings (this one marked).
    var activeDevices: [(deviceId: String, label: String, me: Bool, postQuantum: Bool)] {
        (status?.devices ?? []).filter { $0.status == "active" }.map { ($0.deviceId, $0.label, $0.deviceId == state?.deviceId, isPostQuantum(deviceId: $0.deviceId)) }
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
        onChange?()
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
        let wraps = try keys.values.map { (keyId: $0.kid, wrapped: try selfWrap($0)) }
        try await api.approve(deviceId: s.deviceId, wraps: wraps, cert: ChatE2ECrypto.certifyDevice(cur, deviceId: s.deviceId, publicKey: d.publicKey), certKeyId: cur.kid)
        try await refresh()
    }

    // MARK: passkey recovery (the PRF output comes from PasskeyPRF on iOS 18+)

    /// Recovery passkeys and whether each opens the current key.
    var passkeySummaries: [(credentialId: String, coversCurrentKey: Bool)] {
        guard let v = status else { return [] }
        return (v.passkeys ?? []).map { ($0.credentialId, v.currentKeyId.map($0.keyIds.contains) ?? false) }
    }

    /// How a recovery passkey is named in Settings, here and on the desktop: "Passkey" and the
    /// start of its credential id (the portal stores no name for it).
    static func passkeyLabel(_ credentialId: String) -> String { "Passkey \(credentialId.prefix(6))" }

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
        onChange?()
    }

    /// The account's own passkeys (credential ids) to offer when setting up recovery: another
    /// account's passkey saved on this iPhone isn't one of them (the portal refuses it too).
    func accountPasskeyIds() async throws -> [Data] {
        let ids = try await api.accountPasskeyIds().compactMap { try? ChatE2ECrypto.fromB64u($0) }.filter { !$0.isEmpty }
        guard !ids.isEmpty else { throw ChatE2EClientError.noAccountPasskey }
        return ids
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

// MARK: - Sealing what the sync pushes (desktop ChatSyncCrypto)

extension ChatE2EClient: ChatSyncSealer {
    /// Off is believed only with a key holder's proof: the portal alone can't make an iPhone that
    /// holds the key send plaintext again. Not readable (offline, not loaded): locked, never plain.
    func pushMode(userId: String) async -> ChatE2EPushMode {
        if state?.userId != userId { try? load(userId: userId) }
        guard state != nil else { return .locked }
        if status == nil { _ = try? await refresh() }
        guard let v = status else { return .locked }
        let cur = current
        if !v.chatE2E {
            if let cur, !(v.offProof.map { ChatE2ECrypto.verifyOffProof(cur, $0) } ?? false) { return .sealed(kid: cur.kid) }
            return .plain
        }
        return cur.map { .sealed(kid: $0.kid) } ?? .locked
    }

    func sealMessage(conversationId: String, _ m: SyncMessage) throws -> SyncMessage {
        guard let cur = current else { throw ChatE2EClientError.notReady }
        let env = try ChatE2ECrypto.encryptMessage(cur, conversationId: conversationId, messageId: m.messageId, role: m.role, updatedAtMs: m.updatedAtMs, content: m.content, extra: m.extra)
        var out = SyncMessage(messageId: m.messageId, role: m.role, content: "", createdAtMs: m.createdAtMs, updatedAtMs: m.updatedAtMs, inProgress: m.inProgress)
        out.e2e = env
        return out
    }

    func sealTitle(conversationId: String, _ title: String) throws -> ChatE2EEnvelope {
        guard let cur = current else { throw ChatE2EClientError.notReady }
        return try ChatE2ECrypto.encryptField(cur, conversationId: conversationId, field: "title", value: title)
    }

    func refreshAfterRefusal() async { _ = try? await refresh() }
}

// MARK: - Code session copies (CodeSessionE2E)

extension ChatE2EClient {
    /// The chat keys this iPhone holds, to open a Code session's encrypted account copy (a key id it
    /// doesn't hold refreshes the account's state, at most once a minute). None without the switch.
    func codeKeyRing(kids: Set<String>) async -> CodeSessionE2E.Keys {
        guard ChatE2EFeature.isAvailable, let userId else { return { _ in nil } }
        await ensureLoaded(userId: userId, kids: kids)
        let ring = keys
        return { ring[$0] }
    }

    /// This iPhone's device key, to open web turns (docs/chat-e2e.md "Web turns"); nil: E2E is off here.
    /// Only Code sessions' account copies pass it: a web turn anywhere else is refused.
    func codeThisDevice() -> ChatE2EThisDevice? {
        guard ChatE2EFeature.isAvailable, let s = state, let device else { return nil }
        return ChatE2EThisDevice(deviceId: s.deviceId, key: device)
    }

    /// The key to seal a write for an away Mac's encrypted session; nil: E2E is off here (write as before).
    func codeSealingKey() async -> ChatE2EKey? {
        guard ChatE2EFeature.isAvailable, let userId, case .sealed = await pushMode(userId: userId) else { return nil }
        return current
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

    func putKey(_ k: ChatE2ENewKey) async throws {
        _ = try await call("/me/chat-e2e/keys", method: "POST", body: k)
    }

    func putKem(deviceId: String, kemPublicKey: String, kemCert: String, kemCertKeyId: String) async throws {
        _ = try await call("/me/chat-e2e/devices/\(deviceId)/kem", method: "PUT", body: ["kemPublicKey": kemPublicKey, "kemCert": kemCert, "kemCertKeyId": kemCertKeyId])
    }

    func setEnabled(_ on: Bool, offProof: String?) async throws {
        struct Body: Encodable { let chatE2E: Bool; var offProof: String? }
        _ = try await call("/me/chat-e2e", method: "PUT", body: Body(chatE2E: on, offProof: offProof))
    }

    func revokeDevice(deviceId: String) async throws {
        _ = try await call("/me/chat-e2e/devices/\(deviceId)", method: "DELETE")
    }

    func accountPasskeyIds() async throws -> [String] {
        struct R: Decodable { let credentialIds: [String] }
        return try JSONDecoder().decode(R.self, from: await call("/me/chat-e2e/account-passkeys")).credentialIds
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
