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

/// Cloud turns (docs/chat-e2e.md "Cloud turns"): a one-time turn key wrapped under the chat key, and
/// the cloud's replies sealed under it carrying the wrap (`w`). The fixture was made by the desktop's
/// newTurnKey (desktop/src/lib/chat-e2e-crypto.ts) and the portal's turnKeyFrom + sealTurnMessage
/// (src/portal/cloud-workspaces/e2e-turn.ts), with the chat key bytes 1…32.
final class ChatE2ECloudTurnTests: XCTestCase {
    struct Vector: Decodable {
        let chatKid: String
        let chatRaw: String
        let conversationId: String
        let turnKid: String
        let turnRaw: String
        let wrap: ChatE2ETurnKeyWrap
        let messageId: String
        let role: String
        let content: String
        let envelope: ChatE2EEnvelope
    }

    static let vectorJSON = #"""
    {"chatKid":"k_AAECAwQFBgcICQoL","chatRaw":"AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA","conversationId":"3f2a1c9e-1111-4222-8333-444455556666","turnKid":"t_aYM-0LYUc1z2jbMA","turnRaw":"47dx4vQGcAyaqWMSoHqVOD529aKsdB1ck_H-VRbqeV0","wrap":{"v":1,"kid":"k_AAECAwQFBgcICQoL","n":"X-8fZ3cXEgE09Jql","c":"kgzkEt1i3Z1_zPx7aH5G9s-W0kR0MpPzTIeEtnbAb3Cv87DtrB_g-2JGsQI1kHrD"},"messageId":"cloud-6b0c1d2e-0000-4000-8000-000000000001","role":"assistant","content":"Done: the tests pass. ✓","envelope":{"v":1,"kid":"t_aYM-0LYUc1z2jbMA","t":1765200000123,"n":"pw5Hg_1sdFkgFOim","c":"YTPBV4Cd6rVzwu0aZANp060dmUJ0PCgIyMedoVjcdVHsOIAaZQofroRS9BsCxYsw9NjFEvGAzO0D_COwZO1KL9ZWbvJcgslpEDtCnq8Kb8tB8LEVoZ87ubM-xpBnILXMmIzD","w":{"v":1,"kid":"k_AAECAwQFBgcICQoL","n":"X-8fZ3cXEgE09Jql","c":"kgzkEt1i3Z1_zPx7aH5G9s-W0kR0MpPzTIeEtnbAb3Cv87DtrB_g-2JGsQI1kHrD"}}}
    """#

    private var v: Vector!
    private var chat: ChatE2EKey!

    override func setUpWithError() throws {
        v = try JSONDecoder().decode(Vector.self, from: Data(Self.vectorJSON.utf8))
        chat = try ChatE2EKey(kid: v.chatKid, raw: ChatE2ECrypto.fromB64u(v.chatRaw))
    }

    private func ring(_ kid: String) -> ChatE2EKey? { kid == chat.kid ? chat : nil }

    func testOpensTheTypeScriptWrapAndCloudReply() throws {
        let turn = try ChatE2ECrypto.unwrapTurnKey(keys: ring, conversationId: v.conversationId, turnKid: v.turnKid, wrap: v.wrap)
        XCTAssertEqual(ChatE2ECrypto.b64u(turn.raw), v.turnRaw)
        XCTAssertEqual(turn.kid, v.turnKid)
        let r = try ChatE2ECrypto.decryptMessage(keys: ring, conversationId: v.conversationId, messageId: v.messageId, role: v.role, envelope: v.envelope, turnKeys: nil)
        XCTAssertEqual(r.body.content, v.content)
        XCTAssertEqual(r.updatedAtMs, 1_765_200_000_123)
    }

    func testWrapsTheSameBytesAsTypeScript() throws {
        let (turn, wrap) = try ChatE2ECrypto.newTurnKey(chat, conversationId: v.conversationId, raw: ChatE2ECrypto.fromB64u(v.turnRaw), turnKid: v.turnKid, nonce: ChatE2ECrypto.fromB64u(v.wrap.n))
        XCTAssertEqual(wrap, v.wrap)
        XCTAssertEqual(turn.kid, v.turnKid)
    }

    func testWrapRoundTripAndShape() throws {
        let (turn, wrap) = try ChatE2ECrypto.newTurnKey(chat, conversationId: "conv-1")
        XCTAssertTrue(ChatE2ECrypto.isTurnKid(turn.kid))
        XCTAssertEqual(turn.kid.count, 18)
        XCTAssertEqual(ChatE2ECrypto.b64u(turn.raw).count, 43)
        XCTAssertEqual(wrap.kid, chat.kid)
        XCTAssertEqual(wrap.c.count, 64)
        XCTAssertEqual(try ChatE2ECrypto.fromB64u(wrap.n).count, 12)
        let back = try ChatE2ECrypto.unwrapTurnKey(keys: ring, conversationId: "conv-1", turnKid: turn.kid, wrap: wrap)
        XCTAssertEqual(back.raw, turn.raw)
        // The wrap's JSON is exactly {v,kid,n,c}.
        let obj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(wrap)) as? [String: Any]
        XCTAssertEqual(Set(obj?.keys.map { $0 } ?? []), ["v", "kid", "n", "c"])
    }

    func testTheWrapIsBoundToItsConversationTurnAndKey() throws {
        let (turn, wrap) = try ChatE2ECrypto.newTurnKey(chat, conversationId: "conv-1")
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapTurnKey(keys: ring, conversationId: "conv-2", turnKid: turn.kid, wrap: wrap)) { XCTAssertEqual($0 as? ChatE2EError, .decryptFailed) }
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapTurnKey(keys: ring, conversationId: "conv-1", turnKid: "t_AAAAAAAAAAAAAAAA", wrap: wrap)) { XCTAssertEqual($0 as? ChatE2EError, .decryptFailed) }
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapTurnKey(keys: { _ in nil }, conversationId: "conv-1", turnKid: turn.kid, wrap: wrap)) { XCTAssertEqual($0 as? ChatE2EError, .unknownKey) }
        // A wrap must name a chat key, never another turn key; the turn id must be a turn id.
        let byTurn = ChatE2ETurnKeyWrap(kid: turn.kid, n: wrap.n, c: wrap.c)
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapTurnKey(keys: { _ in turn }, conversationId: "conv-1", turnKid: turn.kid, wrap: byTurn)) { XCTAssertEqual($0 as? ChatE2EError, .badEnvelope) }
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapTurnKey(keys: ring, conversationId: "conv-1", turnKid: "k_notaturnkey0000", wrap: wrap)) { XCTAssertEqual($0 as? ChatE2EError, .badEnvelope) }
    }

    func testTheVectorReplyIsBoundToItsConversation() throws {
        XCTAssertThrowsError(try ChatE2ECrypto.decryptMessage(keys: ring, conversationId: "another-conversation", messageId: v.messageId, role: v.role, envelope: v.envelope, turnKeys: nil))
        // Without the wrap, or as a person's message, a turn-key envelope doesn't open.
        var bare: ChatE2EEnvelope = v.envelope
        bare.w = nil
        XCTAssertThrowsError(try ChatE2ECrypto.decryptMessage(keys: ring, conversationId: v.conversationId, messageId: v.messageId, role: v.role, envelope: bare, turnKeys: nil)) { XCTAssertEqual($0 as? ChatE2EError, .unknownKey) }
        XCTAssertThrowsError(try ChatE2ECrypto.decryptMessage(keys: ring, conversationId: v.conversationId, messageId: v.messageId, role: "user", envelope: v.envelope, turnKeys: nil)) { XCTAssertEqual($0 as? ChatE2EError, .badEnvelope) }
    }

    func testAnOpenedTurnKeyIsCachedPerConversationAndTurn() throws {
        let cache = ChatE2ETurnKeyCache()
        _ = try ChatE2ECrypto.decryptMessage(keys: ring, conversationId: v.conversationId, messageId: v.messageId, role: v.role, envelope: v.envelope, turnKeys: cache)
        XCTAssertEqual(cache.get("\(v.conversationId):\(v.turnKid)").map { ChatE2ECrypto.b64u($0.raw) }, v.turnRaw)
        // Opened again without the chat key: the cached turn key does it.
        let r = try ChatE2ECrypto.decryptMessage(keys: { _ in nil }, conversationId: v.conversationId, messageId: v.messageId, role: v.role, envelope: v.envelope, turnKeys: cache)
        XCTAssertEqual(r.body.content, v.content)
    }

    func testAMessageSealedOnThisDeviceHasNoWrap() throws {
        let env = try ChatE2ECrypto.encryptMessage(chat, conversationId: "c", messageId: "m-12345678", role: "user", updatedAtMs: 1, content: "hi", extra: nil)
        XCTAssertFalse(String(data: try JSONEncoder().encode(env), encoding: .utf8)!.contains("\"w\""))
    }
}

/// Web turns (docs/chat-e2e.md "Web turns"): the web app makes a one-time key (`w_…`), the portal
/// wraps it to each device's P-256 key (`pw`) and seals the turn under it. The fixture is
/// tests/security/fixtures/chat-e2e-web-turn-vectors.json, made by the portal's e2e-turn.ts
/// (webTurnKeyFrom, sealTurnMessage) and checked by tests/security/chat-e2e-web-turn-vectors.test.ts.
final class ChatE2EWebTurnTests: XCTestCase {
    struct Device: Decodable { let deviceId: String; let privateKey: String; let publicKey: String }
    struct Message: Decodable { let messageId: String; let role: String; let updatedAtMs: Int64; let content: String; let envelope: ChatE2EEnvelope }
    struct Vector: Decodable {
        let conversationId: String
        let device: Device
        let turnKid: String
        let turnRaw: String
        let wrap: ChatE2EWebTurnWrap
        let message: Message
    }

    static let vectorJSON = #"""
    {"note":"Web turn vectors (docs/chat-e2e.md \"Web turns\"); made by tests/security/chat-e2e-web-turn-vectors.test.ts, checked by ChatE2EWebTurnVectorsTests.swift.","conversationId":"3f2a1c9e-1111-4222-8333-444455556666","device":{"deviceId":"d_vectordevice01","privateKey":"KioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKio","publicKey":"BAyQHUI8gxyoXifHPCY7oTJyG7nXqExPA4CypnVv1gEzHIhwI03sh4UEwXQUT6SxS2amUWkWBtgXPlW9N-OBVp4"},"turnKid":"w_AAECAwQFBgcICQoL","turnRaw":"ERERERERERERERERERERERERERERERERERERERERERE","wrap":{"epk":"BI93UIkEMj4xsoqMnVHOwucwkwo3zIdcbFpApHVuLXGtbR2_i0Hl6heNaJzCmdu3GDP0CSgJBpbJTJZfZHNvOH0","n":"W76l3KWi7ECAdJC3","c":"aKaN0PEz32bs4-PZKOuFqs_IJJa5EhgbKiWaQbXJelyi_2IOwwKywz3YpJnOiC2U"},"message":{"messageId":"web-6b0c1d2e-0000-4000-8000-000000000001","role":"user","updatedAtMs":1765200000123,"content":"Add a README ✓","envelope":{"v":1,"kid":"w_AAECAwQFBgcICQoL","t":1765200000123,"n":"3nYjxI8piOGJ1VcT","c":"Qi_C4pqiZwbNh2JEQnhx70XBncfJ_c5qO0wLvlA4KIBGGXsxwlur7ol1rUxDoGmaRVOz1dk7qnfsWlSXORzbB_jB8dM","pw":{"d_vectordevice01":{"epk":"BI93UIkEMj4xsoqMnVHOwucwkwo3zIdcbFpApHVuLXGtbR2_i0Hl6heNaJzCmdu3GDP0CSgJBpbJTJZfZHNvOH0","n":"W76l3KWi7ECAdJC3","c":"aKaN0PEz32bs4-PZKOuFqs_IJJa5EhgbKiWaQbXJelyi_2IOwwKywz3YpJnOiC2U"}}}}}
    """#

    private var v: Vector!
    private var device: ChatE2EThisDevice!

    override func setUpWithError() throws {
        v = try JSONDecoder().decode(Vector.self, from: Data(Self.vectorJSON.utf8))
        let key = try P256.KeyAgreement.PrivateKey(rawRepresentation: ChatE2ECrypto.fromB64u(v.device.privateKey))
        let soft = ChatE2ESoftwareDeviceKey(agreement: key)
        XCTAssertEqual(soft.publicKey, v.device.publicKey)
        device = ChatE2EThisDevice(deviceId: v.device.deviceId, key: soft)
    }

    func testOpensThePortalsWrapAndTheTurn() throws {
        let turn = try ChatE2ECrypto.unwrapWebTurnKey(conversationId: v.conversationId, turnKid: v.turnKid, wrap: v.wrap, deviceId: device.deviceId, device: device.key)
        XCTAssertEqual(ChatE2ECrypto.b64u(turn.raw), v.turnRaw)
        // The person's own message under a web turn's key opens (with this device), unlike a device turn's.
        let r = try ChatE2ECrypto.decryptMessage(keys: { _ in nil }, conversationId: v.conversationId, messageId: v.message.messageId, role: v.message.role, envelope: v.message.envelope, turnKeys: nil, device: device)
        XCTAssertEqual(r.body.content, v.message.content)
        XCTAssertNil(v.message.envelope.chatKid)
    }

    func testBoundToConversationDeviceAndKeyId() throws {
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapWebTurnKey(conversationId: "another-conversation", turnKid: v.turnKid, wrap: v.wrap, deviceId: device.deviceId, device: device.key))
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapWebTurnKey(conversationId: v.conversationId, turnKid: v.turnKid, wrap: v.wrap, deviceId: "d_anotherdevice1", device: device.key))
        XCTAssertThrowsError(try ChatE2ECrypto.unwrapWebTurnKey(conversationId: v.conversationId, turnKid: "t_AAECAwQFBgcICQoL", wrap: v.wrap, deviceId: device.deviceId, device: device.key))
        // No device given (E2E off here): it stays sealed.
        XCTAssertThrowsError(try ChatE2ECrypto.decryptMessage(keys: { _ in nil }, conversationId: v.conversationId, messageId: v.message.messageId, role: v.message.role, envelope: v.message.envelope, turnKeys: nil))
    }
}
