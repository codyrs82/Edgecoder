import CryptoKit
import XCTest

/// Post-quantum device wraps (docs/chat-e2e.md, "Post-quantum device wraps"; iOS 26+): the v2 wrap
/// (P-256 ECDH + ML-KEM-768 through HKDF) against the Node reference's vectors
/// (tests/security/fixtures/chat-e2e-v2-vectors.json, tests/security/chat-e2e-v2-wrap.test.ts), and
/// the client's migration: publish a certified ML-KEM key, re-wrap its own keys as v2, wrap v2 to
/// other post-quantum devices and v1 to classic ones, and the rotation that finishes the upgrade.
@MainActor
final class ChatE2EPostQuantumTests: XCTestCase {
    typealias FakePortal = ChatE2EClientTests.FakePortal
    let user = "u_owner_000001"

    struct Vectors: Decodable {
        struct Device: Decodable { let deviceId: String; let p256Private: String; let publicKey: String; let kemSeed: String; let kemPublicKey: String }
        struct Key: Decodable { let kid: String; let raw: String; let commit: String }
        let device: Device
        let key: Key
        let node: ChatE2EDeviceWrap
        let ios: ChatE2EDeviceWrap?
    }

    private func vectors() throws -> Vectors {
        let url = ChatE2EVectorsTests.fixtureURL().deletingLastPathComponent().appendingPathComponent("chat-e2e-v2-vectors.json")
        return try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: url))
    }

    private func phone(_ portal: FakePortal, store: ChatE2EClientTests.MemoryStore = .init(), label: String = "EdgeCoder iPhone", postQuantum: Bool = true) throws -> ChatE2EClient {
        let c = ChatE2EClient(api: portal, store: store, label: label, useSecureEnclave: false, postQuantum: postQuantum)
        try c.load(userId: user)
        return c
    }

    private func requirePQ() throws {
        guard ChatE2EFeature.postQuantumSupported else { throw XCTSkip("ML-KEM needs iOS 26") }
    }

    // MARK: - the wire format

    func testOpensTheNodeReferenceVectorAndTheKeyMatchesItsCommitment() throws {
        try requirePQ()
        guard #available(iOS 26.0, *) else { return }
        let v = try vectors()
        let device = ChatE2ESoftwareDeviceKey(agreement: try P256.KeyAgreement.PrivateKey(rawRepresentation: ChatE2ECrypto.fromB64u(v.device.p256Private)))
        XCTAssertEqual(device.publicKey, v.device.publicKey)
        let kem = ChatE2ESoftwareKemKey(key: try MLKEM768.PrivateKey(seedRepresentation: ChatE2ECrypto.fromB64u(v.device.kemSeed), publicKey: nil))
        XCTAssertEqual(kem.publicKey, v.device.kemPublicKey)
        let key = try ChatE2ECrypto.unwrapForDevice(v.node, deviceId: v.device.deviceId, device: device, kem: kem)
        XCTAssertEqual(ChatE2ECrypto.b64u(key.raw), v.key.raw)
        XCTAssertEqual(key.commit, v.key.commit)
        if let ios = v.ios { XCTAssertEqual(ChatE2ECrypto.b64u(try ChatE2ECrypto.unwrapForDevice(ios, deviceId: v.device.deviceId, device: device, kem: kem).raw), v.key.raw) }
        // A wrap made here for the same device: the line below goes into the fixture's "ios"
        // (the Node test opens it).
        let mine = try ChatE2ECrypto.wrapForDeviceV2(key, deviceId: v.device.deviceId, devicePublicKey: v.device.publicKey, kemPublicKey: v.device.kemPublicKey)
        let json = try String(data: ChatE2ECrypto.json(mine), encoding: .utf8)!
        print("CHAT_E2E_V2_IOS_VECTOR \(json)")
        XCTAssertEqual(try ChatE2ECrypto.fromB64u(mine.kct!).count, 1088)
        XCTAssertEqual(mine.kct!.count, 1451)
    }

    func testV2NeedsBothHalvesAndBindsEveryPublicValue() throws {
        try requirePQ()
        guard #available(iOS 26.0, *) else { return }
        let p256 = P256.KeyAgreement.PrivateKey()
        let device = ChatE2ESoftwareDeviceKey(agreement: p256)
        let kem = ChatE2ESoftwareKemKey(key: try MLKEM768.PrivateKey())
        let key = try ChatE2EKey.generate(postQuantumOnly: true)
        XCTAssertTrue(key.kid.hasPrefix("kq_"))
        let w = try ChatE2ECrypto.wrapForDeviceV2(key, deviceId: "d_pqdevice0001", devicePublicKey: device.publicKey, kemPublicKey: kem.publicKey)
        XCTAssertEqual(try ChatE2ECrypto.unwrapForDevice(w, deviceId: "d_pqdevice0001", device: device, kem: kem).raw, key.raw)
        // Without the ML-KEM key it can't be opened at all, and another ML-KEM or P-256 key fails.
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapForDevice(w, deviceId: "d_pqdevice0001", device: device))
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapForDevice(w, deviceId: "d_pqdevice0001", device: device, kem: ChatE2ESoftwareKemKey(key: try MLKEM768.PrivateKey())))
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapForDevice(w, deviceId: "d_pqdevice0001", device: ChatE2ESoftwareDeviceKey(agreement: .init()), kem: kem))
        var kct = try ChatE2ECrypto.fromB64u(w.kct!)
        kct[7] ^= 1
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapForDevice(.init(v: 2, kid: w.kid, epk: w.epk, kct: ChatE2ECrypto.b64u(kct), n: w.n, c: w.c), deviceId: "d_pqdevice0001", device: device, kem: kem))
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapForDevice(w, deviceId: "d_otherdevice1", device: device, kem: kem))
        // Relabelled v1 (a downgrade): refused.
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapForDevice(.init(v: 1, kid: w.kid, epk: w.epk, kct: w.kct, n: w.n, c: w.c), deviceId: "d_pqdevice0001", device: device, kem: kem))
    }

    // MARK: - the client

    func testTurningOnOnAPostQuantumIPhoneMakesAKqKeyWithAV2WrapAndACertifiedMLKEMKey() async throws {
        try requirePQ()
        let portal = FakePortal()
        portal.chatE2E = false
        let p = try phone(portal)
        XCTAssertTrue(p.isPostQuantum)
        try await p.refresh()
        _ = try await p.enable()
        let kid = try XCTUnwrap(portal.currentKeyId)
        XCTAssertTrue(kid.hasPrefix("kq_"))
        let me = try XCTUnwrap(p.deviceId)
        XCTAssertEqual(portal.deviceWraps[me]?[kid]?.v, 2)
        XCTAssertEqual(portal.putKems.map(\.deviceId), [me])
        XCTAssertTrue(p.isPostQuantum(deviceId: me))
        XCTAssertFalse(p.canFinishPostQuantumUpgrade) // born post-quantum: nothing to finish
        XCTAssertEqual(p.phase, .ready)
    }

    func testAnUpdatedIPhoneMigratesItsOwnWrapsThenOffersTheRotationThatFinishesTheUpgrade() async throws {
        try requirePQ()
        let portal = FakePortal()
        portal.chatE2E = false
        let store = ChatE2EClientTests.MemoryStore()
        // Before iOS 26: classic.
        let old = try phone(portal, store: store, postQuantum: false)
        try await old.refresh()
        let code = try await old.enable()
        XCTAssertNotNil(code)
        let k1 = try XCTUnwrap(portal.currentKeyId)
        XCTAssertTrue(k1.hasPrefix("k_"))
        let me = try XCTUnwrap(old.deviceId)
        XCTAssertEqual(portal.deviceWraps[me]?[k1]?.v, 1)
        // The same iPhone after updating to iOS 26 (same keychain state).
        let p = try phone(portal, store: store)
        try await p.refresh()
        XCTAssertEqual(p.phase, .ready)
        XCTAssertEqual(portal.putKems.map(\.deviceId), [me])
        XCTAssertEqual(portal.deviceWraps[me]?[k1]?.v, 2) // the v1 wrap is replaced, not kept beside it
        XCTAssertTrue(p.canFinishPostQuantumUpgrade)
        // Refreshing again changes nothing (no loop, no second publish).
        try await p.refresh()
        XCTAssertEqual(portal.putKems.count, 1)
        // Finish: a new kq_ key endorsed by the old one, a new recovery code; the old key stays for history.
        let newCode = try await p.rotate()
        XCTAssertNotEqual(newCode, code)
        let k2 = try XCTUnwrap(portal.currentKeyId)
        XCTAssertTrue(k2.hasPrefix("kq_"))
        XCTAssertEqual(portal.deviceWraps[me]?[k2]?.v, 2)
        XCTAssertTrue(p.hasKey(k1))
        XCTAssertFalse(p.canFinishPostQuantumUpgrade)
    }

    func testWrapsV2OnlyToCertifiedPostQuantumDevicesAndV1ToClassicOnes() async throws {
        try requirePQ()
        let portal = FakePortal()
        portal.chatE2E = false
        let a = try phone(portal, label: "EdgeCoder iPhone")
        try await a.refresh()
        _ = try await a.enable()
        // A second iPhone (iOS 26) and an older one (iOS 17) join and are approved.
        let b = try phone(portal, label: "EdgeCoder iPhone")
        let c = try phone(portal, label: "EdgeCoder iPhone", postQuantum: false)
        for x in [b, c] {
            try await x.refresh()
            _ = try x.mySafetyCode()
        }
        try await a.refresh()
        for d in a.pendingDevices() { try await a.approve(deviceId: d.deviceId) }
        let k1 = try XCTUnwrap(portal.currentKeyId)
        let bId = try XCTUnwrap(b.deviceId), cId = try XCTUnwrap(c.deviceId)
        // Approval goes out v1 (a waiting device has no certified ML-KEM key yet)...
        XCTAssertEqual(portal.deviceWraps[bId]?[k1]?.v, 1)
        // ...and the new iPhone upgrades itself on its next refresh.
        try await b.refresh()
        try await c.refresh()
        XCTAssertEqual(b.phase, .ready)
        XCTAssertEqual(c.phase, .ready)
        XCTAssertEqual(portal.deviceWraps[bId]?[k1]?.v, 2)
        XCTAssertEqual(portal.deviceWraps[cId]?[k1]?.v, 1)
        try await a.refresh()
        XCTAssertTrue(a.isPostQuantum(deviceId: bId))
        XCTAssertFalse(a.isPostQuantum(deviceId: cId))
        XCTAssertEqual(ChatE2EClient.cryptoLabel(postQuantum: false, label: "EdgeCoder iPhone"), "Classic encryption — update iOS for post-quantum")
        XCTAssertEqual(ChatE2EClient.cryptoLabel(postQuantum: false, label: "EdgeCoder desktop (Mac)"), "Classic encryption")
        XCTAssertFalse(a.canFinishPostQuantumUpgrade) // the older iPhone is classic
        // A rotation: v2 to both post-quantum iPhones, v1 to the older one; the key isn't kq_.
        _ = try await a.rotate()
        let k2 = try XCTUnwrap(portal.currentKeyId)
        XCTAssertTrue(k2.hasPrefix("k_"))
        XCTAssertEqual(portal.deviceWraps[try XCTUnwrap(a.deviceId)]?[k2]?.v, 2)
        XCTAssertEqual(portal.deviceWraps[bId]?[k2]?.v, 2)
        XCTAssertEqual(portal.deviceWraps[cId]?[k2]?.v, 1)
        try await b.refresh()
        XCTAssertTrue(b.hasKey(k2))
        // A KEM key the portal swaps in (its certificate no longer verifies) gets v1, never v2 to the portal's key.
        let i = try XCTUnwrap(portal.devices.firstIndex { $0.deviceId == bId })
        portal.devices[i].kemPublicKey = ChatE2ESoftwareKemKeyFactory.publicKey()
        try await a.refresh()
        XCTAssertFalse(a.isPostQuantum(deviceId: bId))
        // Remove the older iPhone. b's ML-KEM key is still the swapped one, so this key isn't kq_.
        try await a.rotate(revoke: cId)
        XCTAssertTrue(try XCTUnwrap(portal.currentKeyId).hasPrefix("k_"))
        // b notices on its next refresh and publishes its own key again; then the upgrade can finish.
        try await b.refresh()
        try await a.refresh()
        XCTAssertTrue(a.isPostQuantum(deviceId: bId))
        XCTAssertTrue(a.canFinishPostQuantumUpgrade)
        _ = try await a.rotate()
        let k4 = try XCTUnwrap(portal.currentKeyId)
        XCTAssertTrue(k4.hasPrefix("kq_"))
        XCTAssertEqual(portal.deviceWraps[bId]?[k4]?.v, 2)
    }
}

/// A fresh ML-KEM public key (for a portal that swaps one in).
enum ChatE2ESoftwareKemKeyFactory {
    static func publicKey() -> String {
        if #available(iOS 26.0, *), let k = try? MLKEM768.PrivateKey() { return ChatE2ECrypto.b64u(k.publicKey.rawRepresentation) }
        return ""
    }
}
