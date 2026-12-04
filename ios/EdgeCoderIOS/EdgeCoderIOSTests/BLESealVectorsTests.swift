import XCTest

/// Sealed BLE requests: `BLESeal` (Mesh/OfflineLedger.swift) must open the Node-sealed request in
/// tests/security/fixtures/ble-seal-vectors.json and seal the reply byte for byte; vitest checks the
/// same fixture against src/mesh/ble/ble-seal.ts. Also runs with plain swiftc via Scripts/ble-seal-vectors.
final class BLESealVectorsTests: XCTestCase {
    func testSwiftMatchesSharedSealVectors() throws {
        let fixture = try BLESealVectorCheck.loadFixture(at: BLESealVectorCheck.defaultFixtureURL())
        XCTAssertEqual(BLESealVectorCheck.run(fixture), [])
    }
}

/// "Use my nearby devices over Bluetooth when offline" on the iPhone: the same list and rules as a
/// Mac's ble-offline.json (src/mesh/ble/ble-offline-consent.ts, tests in tests/mesh/ble).
final class BLEOfflineConsentTests: XCTestCase {
    private let keyA = Data(repeating: 1, count: 32).base64EncodedString()
    private let keyB = Data(repeating: 2, count: 32).base64EncodedString()

    func testDefaultIsOnWithNothingAllowed() {
        let c = BLEOfflineConsent.parse(nil)
        XCTAssertTrue(c.enabled)
        XCTAssertEqual(c.devices, [])
        XCTAssertFalse(c.allows("mac-1"))
    }

    func testMalformedEntriesAreDroppedNeverWidened() {
        let c = BLEOfflineConsent.parse([
            "enabled": false,
            "devices": [
                ["agentId": "mac-1", "name": "  Cody's\u{0007}  Mac ", "sealKey": keyA],
                ["agentId": "mac-1", "name": "dup", "sealKey": keyB],
                ["agentId": "no key", "sealKey": keyA],
                ["agentId": "mac-2", "sealKey": "short"],
                ["agentId": "mac-3", "sealKey": keyB],
                NSNull()
            ] as [Any]
        ])
        XCTAssertFalse(c.enabled)
        XCTAssertEqual(c.devices, [
            BLEOfflineDevice(agentId: "mac-1", name: "Cody's Mac", sealKey: keyA),
            BLEOfflineDevice(agentId: "mac-3", name: "EC-mac-3", sealKey: keyB)
        ])
    }

    func testAtMost32Devices() {
        let many = (0..<40).map { ["agentId": "dev-\($0)", "sealKey": keyA] }
        XCTAssertEqual(BLEOfflineConsent.parse(["devices": many]).devices.count, BLEOfflineConsent.maxDevices)
    }

    func testSendingNeedsTheSettingAndTheMatchingKey() {
        var c = BLEOfflineConsent(enabled: true, devices: [BLEOfflineDevice(agentId: "mac-1", name: "Mac", sealKey: keyA)])
        XCTAssertTrue(c.usable(agentId: "mac-1", advertisedSealKey: keyA))
        XCTAssertFalse(c.usable(agentId: "mac-1", advertisedSealKey: keyB))
        XCTAssertFalse(c.usable(agentId: "mac-1", advertisedSealKey: nil))
        XCTAssertFalse(c.usable(agentId: "mac-2", advertisedSealKey: keyA))
        c.enabled = false
        XCTAssertFalse(c.usable(agentId: "mac-1", advertisedSealKey: keyA))
    }

    func testSealedRequestsAreAdmittedOnlyWithThePinnedKeyWhetherOrNotSendingIsOn() {
        let c = BLEOfflineConsent(enabled: false, devices: [BLEOfflineDevice(agentId: "mac-1", name: "Mac", sealKey: keyA)])
        XCTAssertTrue(c.admitsSealed(requesterId: "mac-1", senderKey: Data(repeating: 1, count: 32)))
        XCTAssertFalse(c.admitsSealed(requesterId: "mac-1", senderKey: Data(repeating: 2, count: 32)))
        XCTAssertFalse(c.admitsSealed(requesterId: "mac-2", senderKey: Data(repeating: 1, count: 32)))
    }

    /// F2 (security audit 2026-12-03): a plain task request names its requester without proving it,
    /// so a hosting iPhone runs none, even one naming an allowed device; only sealed requests run.
    func testPlainTaskRequestsRunNothingEvenFromAnAllowedDeviceId() {
        let c = BLEOfflineConsent(enabled: true, devices: [BLEOfflineDevice(agentId: "mac-1", name: "Mac", sealKey: keyA)])
        XCTAssertFalse(c.admitsUnsealedTask(requesterId: "mac-1"))
        XCTAssertFalse(c.admitsUnsealedTask(requesterId: "stranger"))
        XCTAssertFalse(BLEOfflineConsent.defaultConsent.admitsUnsealedTask(requesterId: "mac-1"))
    }

    func testStoreRoundTripsAndCleans() {
        let defaults = UserDefaults(suiteName: "BLEOfflineConsentTests-\(UUID().uuidString)")!
        let store = BLEOfflineConsentStore(defaults: defaults)
        XCTAssertEqual(store.load(), .defaultConsent)
        let saved = store.save(BLEOfflineConsent(enabled: false, devices: [
            BLEOfflineDevice(agentId: "mac-1", name: "", sealKey: keyA),
            BLEOfflineDevice(agentId: "bad id", name: "x", sealKey: keyA)
        ]))
        XCTAssertEqual(saved, BLEOfflineConsent(enabled: false, devices: [BLEOfflineDevice(agentId: "mac-1", name: "EC-mac-1", sealKey: keyA)]))
        XCTAssertEqual(store.load(), saved)
    }

    func testPromptKeepsTheLatestMessageWithinTheLimit() {
        let long = String(repeating: "a", count: 40_000)
        let p = BLEOfflinePrompt.build([("system", "Be brief."), ("user", "old"), ("assistant", "ok"), ("user", long)])
        XCTAssertLessThanOrEqual(p.utf8.count, BLEOfflinePrompt.maxBytes + 8)
        XCTAssertTrue(p.hasPrefix("System: Be brief.\n(Answer in plain text"))
        XCTAssertTrue(p.hasSuffix("\n\nAssistant:"))
        XCTAssertFalse(p.contains("User: old"))
        let short = BLEOfflinePrompt.build([("user", "hi"), ("assistant", "hello"), ("user", "how are you")])
        XCTAssertEqual(short, "(Answer in plain text: tools aren't available on this device.)\n\nUser: hi\n\nAssistant: hello\n\nUser: how are you\n\nAssistant:")
    }
}
