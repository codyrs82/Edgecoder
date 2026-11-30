import CryptoKit
import XCTest

/// What the iPhone seals for upload, checked from both sides (docs/chat-e2e.md): this test makes
/// tests/security/fixtures/chat-e2e-ios-vectors.json from Chat/ChatE2ECrypto.swift (messages,
/// titles, meta, a recovery code and wrap, a rotation: endorsement, device wrap and certificate,
/// the off proof), and desktop/tests/chat-e2e-vectors.test.ts opens all of it with the desktop's
/// TypeScript. Here every value is sealed again with the fixture's nonce and must match byte for byte.
/// Regenerate (only when the format changes on purpose):
///   TEST_RUNNER_WRITE_CHAT_E2E_IOS_VECTORS=1 xcodebuild test -scheme EdgeCoderIOSTests -only-testing:EdgeCoderIOSTests/ChatE2EUploadVectorsTests …
final class ChatE2EUploadVectorsTests: XCTestCase {
    struct Base: Decodable {
        struct Key: Decodable { let kid: String; let raw: String; let commit: String }
        struct Device: Decodable { let deviceId: String; let privateKey: String; let publicKey: String }
        let userId: String
        let conversationId: String
        let key: Key
        let device: Device
    }

    struct Vectors: Codable {
        struct Message: Codable {
            let messageId: String
            let role: String
            let updatedAtMs: Int64
            let content: String
            let notice: String?
            let envelope: ChatE2EEnvelope
        }
        struct Field<T: Codable>: Codable { let value: T; let envelope: ChatE2EEnvelope }
        struct Recovery: Codable { let code: String; let wraps: [ChatE2EEnvelope] }
        struct Rotation: Codable {
            let kid: String
            let raw: String
            let commit: String
            let endorsement: String
            let deviceWrap: ChatE2EDeviceWrap
            let deviceCert: String
        }
        let note: String
        let messages: [Message]
        let title: Field<String>
        let meta: Field<SyncMeta>
        let recovery: Recovery
        let rotation: Rotation
        let offProof: String
    }

    static var iosFixtureURL: URL {
        ChatE2EVectorsTests.fixtureURL().deletingLastPathComponent().appendingPathComponent("chat-e2e-ios-vectors.json")
    }

    private var base: Base!
    private var key: ChatE2EKey!

    override func setUpWithError() throws {
        base = try JSONDecoder().decode(Base.self, from: Data(contentsOf: ChatE2EVectorsTests.fixtureURL()))
        key = try ChatE2EKey(kid: base.key.kid, raw: ChatE2ECrypto.fromB64u(base.key.raw))
        XCTAssertEqual(key.commit, base.key.commit)
    }

    private static func nonce(_ i: UInt8) -> Data { Data((0..<12).map { UInt8($0) &+ i &* 16 }) }

    private func seal(_ m: (id: String, role: String, t: Int64, content: String, notice: String?), nonce: Data) throws -> ChatE2EEnvelope {
        try ChatE2ECrypto.encryptMessage(key, conversationId: base.conversationId, messageId: m.id, role: m.role, updatedAtMs: m.t, content: m.content, extra: m.notice.map { SyncExtra(notice: $0) }, nonce: nonce)
    }

    /// Writes the fixture (only with WRITE_CHAT_E2E_IOS_VECTORS=1).
    func testWriteFixtureWhenAsked() throws {
        guard ProcessInfo.processInfo.environment["WRITE_CHAT_E2E_IOS_VECTORS"] == "1" else { throw XCTSkip("not regenerating") }
        let inputs: [(id: String, role: String, t: Int64, content: String, notice: String?)] = [
            ("m-ios-0001", "user", 1_700_000_100_001, "Why does the test fail? ✓ ünïcödé / \"quoted\"", nil),
            ("m-ios-0002", "assistant", 1_700_000_100_002, "Because the clock is mocked.", "Web search was off for this reply."),
        ]
        let messages = try inputs.enumerated().map { i, m in
            Vectors.Message(messageId: m.id, role: m.role, updatedAtMs: m.t, content: m.content, notice: m.notice, envelope: try seal(m, nonce: Self.nonce(UInt8(i))))
        }
        let title = "Flaky test on the iPhone"
        let meta = SyncMeta(projectRoot: "/Users/me/project", permissionMode: "ask")
        let next = try ChatE2EKey.generate()
        let device = try deviceKey()
        let code = ChatE2ECrypto.generateRecoveryCode()
        let v = Vectors(
            note: "Made by ios/EdgeCoderIOS/EdgeCoderIOSTests/ChatE2EUploadVectorsTests.swift from Chat/ChatE2ECrypto.swift (what the iPhone uploads); opened by desktop/tests/chat-e2e-vectors.test.ts. Key and device from chat-e2e-vectors.json. Test keys only.",
            messages: messages,
            title: .init(value: title, envelope: try ChatE2ECrypto.encryptField(key, conversationId: base.conversationId, field: "title", value: title, nonce: Self.nonce(8))),
            meta: .init(value: meta, envelope: try ChatE2ECrypto.encryptField(key, conversationId: base.conversationId, field: "meta", value: meta, nonce: Self.nonce(9))),
            recovery: .init(code: code, wraps: [
                try ChatE2ECrypto.wrapForRecovery(key, code: code, userId: base.userId, nonce: Self.nonce(10)),
                try ChatE2ECrypto.wrapForRecovery(next, code: code, userId: base.userId, nonce: Self.nonce(11)),
            ]),
            rotation: .init(
                kid: next.kid, raw: ChatE2ECrypto.b64u(next.raw), commit: next.commit,
                endorsement: ChatE2ECrypto.endorseKey(by: key, nextKid: next.kid, nextCommit: next.commit),
                deviceWrap: try ChatE2ECrypto.wrapForDevice(next, deviceId: base.device.deviceId, devicePublicKey: device.publicKey),
                deviceCert: ChatE2ECrypto.certifyDevice(next, deviceId: base.device.deviceId, publicKey: base.device.publicKey)
            ),
            offProof: ChatE2ECrypto.offProof(next)
        )
        let e = JSONEncoder()
        e.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        try (e.encode(v) + Data("\n".utf8)).write(to: Self.iosFixtureURL)
    }

    private func deviceKey() throws -> ChatE2ESoftwareDeviceKey {
        ChatE2ESoftwareDeviceKey(agreement: try P256.KeyAgreement.PrivateKey(rawRepresentation: ChatE2ECrypto.fromB64u(base.device.privateKey)))
    }

    private func fixture() throws -> Vectors {
        try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: Self.iosFixtureURL))
    }

    func testMessagesSealAgainByteForByteAndOpen() throws {
        let v = try fixture()
        XCTAssertEqual(v.messages.count, 2)
        for m in v.messages {
            let again = try seal((m.messageId, m.role, m.updatedAtMs, m.content, m.notice), nonce: ChatE2ECrypto.fromB64u(m.envelope.n))
            XCTAssertEqual(again, m.envelope)
            XCTAssertEqual(m.envelope.kid, key.kid)
            XCTAssertEqual(m.envelope.t, m.updatedAtMs)
            let opened = try ChatE2ECrypto.decryptMessage(keys: { $0 == self.key.kid ? self.key : nil }, conversationId: base.conversationId, messageId: m.messageId, role: m.role, envelope: m.envelope)
            XCTAssertEqual(opened.body.content, m.content)
            XCTAssertEqual(opened.body.extra?.notice, m.notice)
        }
        // The body is the desktop's shape: content first, extra null when there is none.
        let plain = try ChatE2ECrypto.open(key.enc, n: v.messages[0].envelope.n, c: v.messages[0].envelope.c,
                                           aad: ChatE2ECrypto.messageAad(conversationId: base.conversationId, messageId: v.messages[0].messageId, updatedAtMs: v.messages[0].updatedAtMs, role: v.messages[0].role, kid: key.kid))
        XCTAssertTrue(String(decoding: plain, as: UTF8.self).hasSuffix(#","extra":null}"#))
    }

    func testTitleAndMetaSealAgainByteForByte() throws {
        let v = try fixture()
        XCTAssertEqual(try ChatE2ECrypto.encryptField(key, conversationId: base.conversationId, field: "title", value: v.title.value, nonce: ChatE2ECrypto.fromB64u(v.title.envelope.n)), v.title.envelope)
        XCTAssertEqual(try ChatE2ECrypto.encryptField(key, conversationId: base.conversationId, field: "meta", value: v.meta.value, nonce: ChatE2ECrypto.fromB64u(v.meta.envelope.n)), v.meta.envelope)
        XCTAssertNil(v.title.envelope.t)
    }

    func testRecoveryCodeAndRotationOpenHere() throws {
        let v = try fixture()
        XCTAssertNotNil(v.recovery.code.range(of: #"^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$"#, options: .regularExpression))
        let next = try ChatE2EKey(kid: v.rotation.kid, raw: ChatE2ECrypto.fromB64u(v.rotation.raw))
        XCTAssertEqual(next.commit, v.rotation.commit)
        XCTAssertEqual(try ChatE2ECrypto.unwrapWithRecovery(v.recovery.wraps[0], code: v.recovery.code, userId: base.userId).raw, key.raw)
        XCTAssertEqual(try ChatE2ECrypto.unwrapWithRecovery(v.recovery.wraps[1], code: v.recovery.code, userId: base.userId).raw, next.raw)
        XCTAssertEqual(try ChatE2ECrypto.wrapForRecovery(key, code: v.recovery.code, userId: base.userId, nonce: ChatE2ECrypto.fromB64u(v.recovery.wraps[0].n)), v.recovery.wraps[0])
        XCTAssertTrue(ChatE2ECrypto.verifyEndorsement(by: key, nextKid: next.kid, nextCommit: next.commit, mac: v.rotation.endorsement))
        XCTAssertEqual(try ChatE2ECrypto.unwrapForDevice(v.rotation.deviceWrap, deviceId: base.device.deviceId, device: deviceKey()).raw, next.raw)
        XCTAssertEqual(ChatE2ECrypto.certifyDevice(next, deviceId: base.device.deviceId, publicKey: base.device.publicKey), v.rotation.deviceCert)
        XCTAssertEqual(ChatE2ECrypto.offProof(next), v.offProof)
    }

    func testGeneratedRecoveryCodesAre160BitsInEightGroups() {
        let a = ChatE2ECrypto.generateRecoveryCode()
        XCTAssertNotEqual(a, ChatE2ECrypto.generateRecoveryCode())
        XCTAssertNotNil(a.range(of: #"^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$"#, options: .regularExpression))
        XCTAssertEqual(ChatE2ECrypto.fromBase32(a)?.count, 20)
    }
}
