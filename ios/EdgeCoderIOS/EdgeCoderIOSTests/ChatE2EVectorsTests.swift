import CryptoKit
import XCTest

/// The iPhone's CryptoKit port (Chat/ChatE2ECrypto.swift) against the vectors the desktop's
/// TypeScript makes and checks (tests/security/fixtures/chat-e2e-vectors.json, made by
/// desktop/tests/chat-e2e-vectors.test.ts from desktop/src/lib/chat-e2e-crypto.ts). Opening what
/// TypeScript sealed, and sealing the same bytes with the same nonce, proves both sides agree on
/// the HKDF labels, the AAD strings and the envelopes.
final class ChatE2EVectorsTests: XCTestCase {
    struct Vectors: Decodable {
        struct Key: Decodable { let kid: String; let raw: String; let commit: String; let endorsement: String? }
        struct Message: Decodable { let messageId: String; let role: String; let updatedAtMs: Int64; let content: String; let envelope: ChatE2EEnvelope }
        struct Title: Decodable { let value: String; let envelope: ChatE2EEnvelope }
        struct Meta: Decodable { let envelope: ChatE2EEnvelope }
        struct Device: Decodable { let deviceId: String; let privateKey: String; let publicKey: String; let wrap: ChatE2EDeviceWrap; let cert: String; let safetyCode: String }
        struct Recovery: Decodable { let code: String; let wrap: ChatE2EEnvelope }
        struct Passkey: Decodable { let credentialId: String; let prf: String; let salt: String; let wrap: ChatE2EPasskeyWrap; let otherPrf: String }
        let userId: String
        let conversationId: String
        let key: Key
        let nextKey: Key
        let offProof: String
        let message: Message
        let title: Title
        let meta: Meta
        let device: Device
        let recovery: Recovery
        let passkey: Passkey
    }

    static func fixtureURL(file: String = #filePath) -> URL {
        URL(fileURLWithPath: file)
            .deletingLastPathComponent() // EdgeCoderIOSTests
            .deletingLastPathComponent() // EdgeCoderIOS
            .deletingLastPathComponent() // ios
            .deletingLastPathComponent() // repo root
            .appendingPathComponent("tests/security/fixtures/chat-e2e-vectors.json")
    }

    private var v: Vectors!
    private var key: ChatE2EKey!

    override func setUpWithError() throws {
        v = try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: Self.fixtureURL()))
        key = try ChatE2EKey(kid: v.key.kid, raw: ChatE2ECrypto.fromB64u(v.key.raw))
    }

    private func ring(_ kid: String) -> ChatE2EKey? { kid == key.kid ? key : nil }

    func testKeyCommitmentEndorsementAndOffProofMatchTypeScript() throws {
        XCTAssertEqual(key.commit, v.key.commit)
        let next = try ChatE2EKey(kid: v.nextKey.kid, raw: ChatE2ECrypto.fromB64u(v.nextKey.raw))
        XCTAssertEqual(next.commit, v.nextKey.commit)
        XCTAssertEqual(ChatE2ECrypto.endorseKey(by: key, nextKid: next.kid, nextCommit: next.commit), v.nextKey.endorsement)
        XCTAssertTrue(ChatE2ECrypto.verifyEndorsement(by: key, nextKid: next.kid, nextCommit: next.commit, mac: v.nextKey.endorsement!))
        XCTAssertFalse(ChatE2ECrypto.verifyEndorsement(by: next, nextKid: next.kid, nextCommit: next.commit, mac: v.nextKey.endorsement!))
        XCTAssertEqual(ChatE2ECrypto.offProof(key), v.offProof)
        XCTAssertTrue(ChatE2ECrypto.verifyOffProof(key, v.offProof))
    }

    func testOpensMessagesTitlesAndMetaSealedByTypeScript() throws {
        let m = try ChatE2ECrypto.decryptMessage(keys: ring, conversationId: v.conversationId, messageId: v.message.messageId, role: v.message.role, envelope: v.message.envelope)
        XCTAssertEqual(m.body.content, v.message.content)
        XCTAssertEqual(m.updatedAtMs, v.message.updatedAtMs)
        XCTAssertEqual(m.body.extra?.toolEvents?.first?.tool, "run_shell")
        XCTAssertEqual(m.body.extra?.toolEvents?.first?.command, "npm test")
        XCTAssertEqual(m.body.extra?.usage?.cSats, 3)
        // Moved to another message, chat or role: it doesn't open.
        XCTAssertThrowsError(try ChatE2ECrypto.decryptMessage(keys: ring, conversationId: v.conversationId, messageId: "m-00000002", role: v.message.role, envelope: v.message.envelope)) { XCTAssertEqual($0 as? ChatE2EError, .decryptFailed) }
        XCTAssertThrowsError(try ChatE2ECrypto.decryptMessage(keys: ring, conversationId: "other", messageId: v.message.messageId, role: v.message.role, envelope: v.message.envelope))
        XCTAssertThrowsError(try ChatE2ECrypto.decryptMessage(keys: ring, conversationId: v.conversationId, messageId: v.message.messageId, role: "user", envelope: v.message.envelope))
        XCTAssertThrowsError(try ChatE2ECrypto.decryptMessage(keys: { _ in nil }, conversationId: v.conversationId, messageId: v.message.messageId, role: v.message.role, envelope: v.message.envelope)) { XCTAssertEqual($0 as? ChatE2EError, .unknownKey) }

        let title = try JSONDecoder().decode(String.self, from: ChatE2ECrypto.decryptField(keys: ring, conversationId: v.conversationId, field: "title", envelope: v.title.envelope))
        XCTAssertEqual(title, v.title.value)
        let meta = try JSONDecoder().decode(SyncMeta.self, from: ChatE2ECrypto.decryptField(keys: ring, conversationId: v.conversationId, field: "meta", envelope: v.meta.envelope))
        XCTAssertEqual(meta, SyncMeta(projectRoot: "/Users/me/project", permissionMode: "ask"))
        // A title can't be read as meta (the field is in the AAD).
        XCTAssertThrowsError(try ChatE2ECrypto.decryptField(keys: ring, conversationId: v.conversationId, field: "meta", envelope: v.title.envelope))
    }

    func testDeviceWrapCertificateAndSafetyCodeMatchTypeScript() throws {
        let device = ChatE2ESoftwareDeviceKey(agreement: try P256.KeyAgreement.PrivateKey(rawRepresentation: ChatE2ECrypto.fromB64u(v.device.privateKey)))
        XCTAssertEqual(device.publicKey, v.device.publicKey)
        let opened = try ChatE2ECrypto.unwrapForDevice(v.device.wrap, deviceId: v.device.deviceId, device: device)
        XCTAssertEqual(opened.commit, v.key.commit)
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapForDevice(v.device.wrap, deviceId: "d_anotherdevice", device: device))
        XCTAssertEqual(ChatE2ECrypto.certifyDevice(key, deviceId: v.device.deviceId, publicKey: v.device.publicKey), v.device.cert)
        XCTAssertTrue(ChatE2ECrypto.verifyDeviceCert(key, deviceId: v.device.deviceId, publicKey: v.device.publicKey, cert: v.device.cert))
        XCTAssertEqual(ChatE2ECrypto.safetyCode(devicePublicKey: v.device.publicKey, kid: v.key.kid, commit: v.key.commit), v.device.safetyCode)
        // And the other way: a wrap made here opens with the same device key.
        let w = try ChatE2ECrypto.wrapForDevice(key, deviceId: v.device.deviceId, devicePublicKey: v.device.publicKey)
        XCTAssertEqual(try ChatE2ECrypto.unwrapForDevice(w, deviceId: v.device.deviceId, device: device).raw, key.raw)
    }

    func testRecoveryWrapMatchesTypeScriptByteForByte() throws {
        XCTAssertEqual(try ChatE2ECrypto.unwrapWithRecovery(v.recovery.wrap, code: v.recovery.code, userId: v.userId).commit, v.key.commit)
        // Typed differently (lower case, spaces, O for 0): the same code.
        let typed = v.recovery.code.lowercased().replacingOccurrences(of: "-", with: " ").replacingOccurrences(of: "0", with: "o")
        XCTAssertEqual(try ChatE2ECrypto.unwrapWithRecovery(v.recovery.wrap, code: typed, userId: v.userId).commit, v.key.commit)
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapWithRecovery(v.recovery.wrap, code: "1111-2222-3333-4444-5555-6666-7777-8888", userId: v.userId)) { XCTAssertEqual($0 as? ChatE2EError, .badRecoveryCode) }
        let resealed = try ChatE2ECrypto.wrapForRecovery(key, code: v.recovery.code, userId: v.userId, nonce: ChatE2ECrypto.fromB64u(v.recovery.wrap.n))
        XCTAssertEqual(resealed.c, v.recovery.wrap.c)
    }

    func testPasskeyWrapMatchesTypeScriptByteForByte() throws {
        let prf = try ChatE2ECrypto.fromB64u(v.passkey.prf)
        let salt = try ChatE2ECrypto.fromB64u(v.passkey.salt)
        let cid = try ChatE2ECrypto.fromB64u(v.passkey.credentialId)
        XCTAssertEqual(try ChatE2ECrypto.unwrapWithPasskey(v.passkey.wrap, prf: prf, userId: v.userId).commit, v.key.commit)
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapWithPasskey(v.passkey.wrap, prf: ChatE2ECrypto.fromB64u(v.passkey.otherPrf), userId: v.userId)) { XCTAssertEqual($0 as? ChatE2EError, .badPasskey) }
        let resealed = try ChatE2ECrypto.wrapForPasskey(key, prf: prf, salt: salt, credentialId: cid, userId: v.userId, nonce: ChatE2ECrypto.fromB64u(v.passkey.wrap.n))
        XCTAssertEqual(resealed, v.passkey.wrap)
    }

    func testBase32AndBase64urlHelpers() throws {
        XCTAssertEqual(ChatE2ECrypto.fromBase32(ChatE2ECrypto.base32(Data(0..<20))), Data(0..<20))
        XCTAssertNil(ChatE2ECrypto.fromBase32("U"))
        XCTAssertEqual(ChatE2ECrypto.group("ABCDEFGHJ"), "ABCD-EFGH-J")
        XCTAssertThrowsError(try ChatE2ECrypto.fromB64u("not base64!"))
        XCTAssertEqual(try ChatE2ECrypto.fromB64u(ChatE2ECrypto.b64u(Data([0xfb, 0xff, 0xfe]))), Data([0xfb, 0xff, 0xfe]))
    }
}
