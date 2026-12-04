import CryptoKit
import XCTest

/// The iPhone's end-to-end encryption client (Chat/ChatE2EClient.swift) against an in-memory portal:
/// passkey recovery (a PRF-derived key-encryption key wraps the chat keys; a new iPhone opens them and
/// approves itself), approval with matching codes, and opening pulled chats. The PRF output itself
/// needs a real passkey (PasskeyPRF, iOS 18+ on a device); here it is 32 random bytes.
@MainActor
final class ChatE2EClientTests: XCTestCase {
    /// Stores what the portal would (src/portal/chat-e2e.ts) and nothing more.
    final class FakePortal: ChatE2EAPI {
        var chatE2E = true
        var currentKeyId: String?
        var keys: [ChatE2EStatus.Key] = []
        var devices: [ChatE2EStatus.Device] = []
        var deviceWraps: [String: [String: ChatE2EDeviceWrap]] = [:] // deviceId → kid → wrap
        var recoveryWraps: [(keyId: String, wrapped: ChatE2EEnvelope)] = []
        var passkeyWraps: [String: [(keyId: String, wrapped: ChatE2EPasskeyWrap)]] = [:] // cid → wraps
        var offProof: String?
        /// The account's sign-in passkeys (GET /me/chat-e2e/account-passkeys).
        var accountPasskeys: [String] = []
        var putKeys: [ChatE2ENewKey] = []

        func status(deviceId: String) async throws -> ChatE2EStatus {
            ChatE2EStatus(
                chatE2E: chatE2E, currentKeyId: currentKeyId, offProof: currentKeyId == nil ? nil : offProof, keys: keys, devices: devices,
                wraps: (deviceWraps[deviceId] ?? [:]).map { .init(keyId: $0.key, wrapped: $0.value) },
                passkeys: passkeyWraps.map { .init(credentialId: $0.key, keyIds: $0.value.map(\.keyId).sorted(), createdAtMs: 1) }
            )
        }
        func registerDevice(deviceId: String, publicKey: String, label: String) async throws {
            if devices.contains(where: { $0.deviceId == deviceId }) { return }
            devices.append(.init(deviceId: deviceId, publicKey: publicKey, label: label, status: "pending", cert: nil, certKeyId: nil, createdAtMs: 1))
        }
        func approve(deviceId: String, wraps: [(keyId: String, wrapped: ChatE2EDeviceWrap)], cert: String, certKeyId: String) async throws {
            guard let i = devices.firstIndex(where: { $0.deviceId == deviceId }) else { throw SyncHTTPError(status: 404) }
            for w in wraps { deviceWraps[deviceId, default: [:]][w.keyId] = w.wrapped }
            let d = devices[i]
            devices[i] = .init(deviceId: d.deviceId, publicKey: d.publicKey, label: d.label, status: "active", cert: cert, certKeyId: certKeyId, createdAtMs: 1, kemPublicKey: d.kemPublicKey, kemCert: d.kemCert, kemCertKeyId: d.kemCertKeyId)
        }
        var putKems: [(deviceId: String, kemPublicKey: String)] = []
        func putKem(deviceId: String, kemPublicKey: String, kemCert: String, kemCertKeyId: String) async throws {
            guard let i = devices.firstIndex(where: { $0.deviceId == deviceId && $0.status != "revoked" }) else { throw SyncHTTPError(status: 404) }
            putKems.append((deviceId, kemPublicKey))
            devices[i].kemPublicKey = kemPublicKey
            devices[i].kemCert = kemCert
            devices[i].kemCertKeyId = kemCertKeyId
        }
        func recovery() async throws -> [(keyId: String, wrapped: ChatE2EEnvelope)] { recoveryWraps }
        /// As src/portal/chat-e2e.ts putKey: a rotation must name the current key as its endorser.
        func putKey(_ k: ChatE2ENewKey) async throws {
            if let cur = currentKeyId, k.endorsedBy != cur { throw SyncHTTPError(status: 409) }
            putKeys.append(k)
            keys.append(.init(keyId: k.keyId, commit: k.commit, endorsedBy: k.endorsedBy, endorsement: k.endorsement, createdAtMs: Int64(keys.count + 1)))
            for w in k.wraps { deviceWraps[w.deviceId, default: [:]][k.keyId] = w.wrapped }
            for c in k.certs {
                guard let i = devices.firstIndex(where: { $0.deviceId == c.deviceId }) else { continue }
                let d = devices[i]
                devices[i] = .init(deviceId: d.deviceId, publicKey: d.publicKey, label: d.label, status: "active", cert: c.cert, certKeyId: k.keyId, createdAtMs: d.createdAtMs, kemPublicKey: d.kemPublicKey, kemCert: d.kemCert, kemCertKeyId: d.kemCertKeyId)
            }
            recoveryWraps = k.recovery.map { ($0.keyId, $0.wrapped) }
            currentKeyId = k.keyId
            offProof = nil
        }
        /// Fails the next setEnabled (a network drop after the key was accepted).
        var failNextSetEnabled = false
        func setEnabled(_ on: Bool, offProof proof: String?) async throws {
            if failNextSetEnabled { failNextSetEnabled = false; throw URLError(.networkConnectionLost) }
            if on && currentKeyId == nil { throw SyncHTTPError(status: 409) }
            chatE2E = on
            offProof = on ? nil : proof
        }
        func revokeDevice(deviceId: String) async throws {
            guard let i = devices.firstIndex(where: { $0.deviceId == deviceId }) else { throw SyncHTTPError(status: 404) }
            let d = devices[i]
            devices[i] = .init(deviceId: d.deviceId, publicKey: d.publicKey, label: d.label, status: "revoked", cert: nil, certKeyId: nil, createdAtMs: d.createdAtMs)
            deviceWraps[deviceId] = nil
        }
        func accountPasskeyIds() async throws -> [String] { accountPasskeys }
        func passkeys() async throws -> [ChatE2EPasskeyRecord] {
            passkeyWraps.map { cid, ws in ChatE2EPasskeyRecord(credentialId: cid, salt: ws[0].wrapped.s, createdAtMs: 1, wraps: ws.map { .init(keyId: $0.keyId, wrapped: $0.wrapped) }) }
        }
        func putPasskey(credentialId: String, wraps: [(keyId: String, wrapped: ChatE2EPasskeyWrap)]) async throws {
            passkeyWraps[credentialId] = wraps
        }
        func removePasskey(credentialId: String) async throws {
            passkeyWraps[credentialId] = nil
        }

        /// What a desktop does when it turns E2E on: a key, its own device wrap, a recovery wrap.
        func desktopTurnsOn(userId: String, code: String) throws -> ChatE2EKey {
            let k = try ChatE2EKey.generate()
            keys.append(.init(keyId: k.kid, commit: k.commit, endorsedBy: nil, endorsement: nil, createdAtMs: 1))
            currentKeyId = k.kid
            recoveryWraps = [(k.kid, try ChatE2ECrypto.wrapForRecovery(k, code: code, userId: userId))]
            return k
        }

        /// A desktop rotation: a new key endorsed by the old one and wrapped for `deviceId` only.
        func rotate(from old: ChatE2EKey, wrapFor deviceId: String, publicKey: String) throws -> ChatE2EKey {
            let k = try ChatE2EKey.generate()
            keys.append(.init(keyId: k.kid, commit: k.commit, endorsedBy: old.kid, endorsement: ChatE2ECrypto.endorseKey(by: old, nextKid: k.kid, nextCommit: k.commit), createdAtMs: 2))
            currentKeyId = k.kid
            deviceWraps[deviceId, default: [:]][k.kid] = try ChatE2ECrypto.wrapForDevice(k, deviceId: deviceId, devicePublicKey: publicKey)
            return k
        }
    }

    final class MemoryStore: ChatE2ELocalStore {
        var states: [String: ChatE2ELocalState] = [:]
        func load(userId: String) -> ChatE2ELocalState? { states[userId] }
        func save(_ s: ChatE2ELocalState) { states[s.userId] = s }
    }

    let user = "u_owner_000001"
    let code = "0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ"

    private func phone(_ portal: FakePortal) throws -> ChatE2EClient {
        // Classic (P-256) wraps, as on an iPhone before iOS 26; ChatE2EPostQuantumTests covers v2.
        let c = ChatE2EClient(api: portal, store: MemoryStore(), useSecureEnclave: false, postQuantum: false)
        try c.load(userId: user)
        return c
    }

    func testPRFDerivedKeyWrapsAndUnwrapsOnlyWithTheSamePasskeyOutputAccountAndCredential() throws {
        let k = try ChatE2EKey.generate()
        let prf = ChatE2ECrypto.randomBytes(32)
        let salt = ChatE2ECrypto.randomBytes(32)
        let cid = ChatE2ECrypto.randomBytes(20)
        let w = try ChatE2ECrypto.wrapForPasskey(k, prf: prf, salt: salt, credentialId: cid, userId: user)
        XCTAssertEqual(w.cid, ChatE2ECrypto.b64u(cid))
        XCTAssertEqual(w.s, ChatE2ECrypto.b64u(salt))
        XCTAssertEqual(try ChatE2ECrypto.fromB64u(w.c).count, 48)
        XCTAssertEqual(try ChatE2ECrypto.unwrapWithPasskey(w, prf: prf, userId: user).raw, k.raw)
        let bad: [(ChatE2EPasskeyWrap, Data, String)] = [
            (w, ChatE2ECrypto.randomBytes(32), user),                 // another passkey (or salt)
            (w, prf, "u_someone_else"),                               // another account
            (ChatE2EPasskeyWrap(kid: w.kid, cid: String(repeating: "Q", count: 27), s: w.s, n: w.n, c: w.c), prf, user), // moved to another passkey
            (ChatE2EPasskeyWrap(kid: "k_other0000001", cid: w.cid, s: w.s, n: w.n, c: w.c), prf, user), // another key id
        ]
        for (wrap, p, u) in bad {
            XCTAssertThrowsError(try ChatE2ECrypto.unwrapWithPasskey(wrap, prf: p, userId: u)) { XCTAssertEqual($0 as? ChatE2EError, .badPasskey) }
        }
        XCTAssertThrowsError(try ChatE2ECrypto.wrapForPasskey(k, prf: Data(count: 16), salt: salt, credentialId: cid, userId: user))
        XCTAssertThrowsError(try ChatE2ECrypto.wrapForPasskey(k, prf: prf, salt: Data(count: 31), credentialId: cid, userId: user))
    }

    func testPasskeySetUpOnOneIPhoneRecoversANewIPhoneWhichApprovesItself() async throws {
        let portal = FakePortal()
        let k = try portal.desktopTurnsOn(userId: user, code: code)

        // First iPhone: recovers with the code, then sets up passkey recovery.
        let first = try phone(portal)
        try await first.refresh()
        XCTAssertEqual(first.phase, .needsApproval)
        try await first.recover(code: code)
        XCTAssertEqual(first.phase, .ready)
        let prf = ChatE2ECrypto.randomBytes(32)
        let salt = ChatE2ECrypto.randomBytes(32)
        let cid = ChatE2ECrypto.randomBytes(20)
        try await first.setUpPasskey(credentialId: cid, prf: prf, salt: salt)
        XCTAssertEqual(portal.passkeyWraps[ChatE2ECrypto.b64u(cid)]?.map(\.keyId), [k.kid])
        XCTAssertEqual(first.passkeySummaries.map(\.coversCurrentKey), [true])

        // A new iPhone (every device lost): the same passkey (synced in iCloud Keychain) opens the key.
        let second = try phone(portal)
        try await second.refresh()
        let request = try await second.passkeyRecoveryRequest()
        XCTAssertEqual(request, [cid: salt])
        do {
            try await second.recover(credentialId: cid, prf: ChatE2ECrypto.randomBytes(32))
            XCTFail("another passkey's output opened it")
        } catch {
            XCTAssertEqual(error as? ChatE2EError, .badPasskey)
        }
        XCTAssertEqual(second.phase, .needsApproval)
        try await second.recover(credentialId: cid, prf: prf)
        XCTAssertEqual(second.phase, .ready)
        XCTAssertTrue(second.hasKey(k.kid))
        let me = portal.devices.first { $0.deviceId == second.deviceId }
        XCTAssertEqual(me?.status, "active")
        XCTAssertEqual(me?.certKeyId, k.kid)
        XCTAssertTrue(ChatE2ECrypto.verifyDeviceCert(k, deviceId: me!.deviceId, publicKey: me!.publicKey, cert: me!.cert!))
    }

    func testAPasskeyNotSetUpOrSetUpBeforeARotationDoesNotUnlockTheCurrentKey() async throws {
        let portal = FakePortal()
        let k1 = try portal.desktopTurnsOn(userId: user, code: code)
        let first = try phone(portal)
        try await first.refresh()
        try await first.recover(code: code)
        let prf = ChatE2ECrypto.randomBytes(32)
        let cid = ChatE2ECrypto.randomBytes(20)
        try await first.setUpPasskey(credentialId: cid, prf: prf, salt: ChatE2ECrypto.randomBytes(32))

        // The desktop rotates (a lost device). The first iPhone follows through the endorsement.
        let me = portal.devices.first { $0.deviceId == first.deviceId }!
        let k2 = try portal.rotate(from: k1, wrapFor: me.deviceId, publicKey: me.publicKey)
        try await first.refresh()
        XCTAssertTrue(first.hasKey(k2.kid))
        XCTAssertEqual(first.passkeySummaries.map(\.coversCurrentKey), [false])

        // Recovering with it now opens the older chats only: approval is still needed.
        let second = try phone(portal)
        try await second.refresh()
        do {
            try await second.recover(credentialId: cid, prf: prf)
            XCTFail("an old passkey wrap unlocked the current key")
        } catch {
            XCTAssertEqual(error as? ChatE2EClientError, .passkeyCoversOlderKeysOnly)
        }
        XCTAssertTrue(second.hasKey(k1.kid))
        XCTAssertEqual(second.phase, .needsApproval)
        do {
            try await second.recover(credentialId: ChatE2ECrypto.randomBytes(20), prf: prf)
            XCTFail("a passkey that was never set up")
        } catch {
            XCTAssertEqual(error as? ChatE2EClientError, .passkeyNotSetUp)
        }

        // "Update passkey recovery" on the first iPhone covers both keys.
        try await first.setUpPasskey(credentialId: cid, prf: prf, salt: ChatE2ECrypto.randomBytes(32))
        XCTAssertEqual(portal.passkeyWraps[ChatE2ECrypto.b64u(cid)]?.map(\.keyId).sorted(), [k1.kid, k2.kid].sorted())
        try await second.recover(credentialId: cid, prf: prf)
        XCTAssertEqual(second.phase, .ready)
    }

    func testSettingUpPasskeyRecoveryNeedsTheCurrentKey() async throws {
        let portal = FakePortal()
        _ = try portal.desktopTurnsOn(userId: user, code: code)
        let p = try phone(portal)
        try await p.refresh()
        do {
            try await p.setUpPasskey(credentialId: ChatE2ECrypto.randomBytes(20), prf: ChatE2ECrypto.randomBytes(32), salt: ChatE2ECrypto.randomBytes(32))
            XCTFail("set up without the key")
        } catch {
            XCTAssertEqual(error as? ChatE2EClientError, .notReady)
        }
        XCTAssertTrue(portal.passkeyWraps.isEmpty)
    }

    func testApprovalAcceptsOnlyTheKeyTheSafetyCodeWasShownFor() async throws {
        let portal = FakePortal()
        let k = try portal.desktopTurnsOn(userId: user, code: code)
        let p = try phone(portal)
        try await p.refresh()
        let myCode = try XCTUnwrap(try p.mySafetyCode())
        let me = portal.devices.first { $0.deviceId == p.deviceId }!
        // The desktop computes the same code from the pending public key and the true commitment.
        XCTAssertEqual(ChatE2ECrypto.safetyCode(devicePublicKey: me.publicKey, kid: k.kid, commit: k.commit), myCode)

        // A portal that wraps its own key under the same id is ignored (its commitment differs).
        let forged = try ChatE2EKey(kid: k.kid, raw: ChatE2ECrypto.randomBytes(32))
        portal.deviceWraps[me.deviceId] = [k.kid: try ChatE2ECrypto.wrapForDevice(forged, deviceId: me.deviceId, devicePublicKey: me.publicKey)]
        try await p.refresh()
        XCTAssertEqual(p.phase, .needsApproval)

        // The real approval.
        portal.deviceWraps[me.deviceId] = [k.kid: try ChatE2ECrypto.wrapForDevice(k, deviceId: me.deviceId, devicePublicKey: me.publicKey)]
        try await p.refresh()
        XCTAssertEqual(p.phase, .ready)
    }

    func testAnIPhoneThatHoldsTheKeyApprovesAPendingDesktop() async throws {
        let portal = FakePortal()
        let k = try portal.desktopTurnsOn(userId: user, code: code)
        let p = try phone(portal)
        try await p.refresh()
        try await p.recover(code: code)
        let desktop = P256.KeyAgreement.PrivateKey()
        let desktopPub = ChatE2ECrypto.b64u(desktop.publicKey.x963Representation)
        try await portal.registerDevice(deviceId: "d_newdesktop01", publicKey: desktopPub, label: "EdgeCoder desktop (Mac)")
        try await p.refresh()
        let pending = p.pendingDevices()
        XCTAssertEqual(pending.map(\.code), [ChatE2ECrypto.safetyCode(devicePublicKey: desktopPub, kid: k.kid, commit: k.commit)])
        try await p.approve(deviceId: "d_newdesktop01")
        let w = try XCTUnwrap(portal.deviceWraps["d_newdesktop01"]?[k.kid])
        XCTAssertEqual(try ChatE2ECrypto.unwrapForDevice(w, deviceId: "d_newdesktop01", device: ChatE2ESoftwareDeviceKey(agreement: desktop)).commit, k.commit)
    }

    func testPulledEncryptedChatsOpenAndReplaceThePlaceholders() async throws {
        let portal = FakePortal()
        let k = try portal.desktopTurnsOn(userId: user, code: code)
        let p = try phone(portal)
        try await p.refresh()
        let conv = "0b6f6c2e-6a1e-4d55-9b1e-1f7f0f9c0a11"
        let msgAad = ChatE2ECrypto.messageAad(conversationId: conv, messageId: "m-00000001", updatedAtMs: 5, role: "assistant", kid: k.kid)
        let body = try JSONSerialization.data(withJSONObject: ["content": "Secret answer", "extra": NSNull()])
        let sealed = try ChatE2ECrypto.seal(k.enc, body, aad: msgAad)
        let titleSealed = try ChatE2ECrypto.seal(k.enc, Data("\"Real title\"".utf8), aad: ChatE2ECrypto.fieldAad(conversationId: conv, field: "title", kid: k.kid))
        let head = SyncPulledHead(conversationId: conv, title: "Encrypted chat", source: "chat", createdAtMs: 1, updatedAtMs: 5, meta: nil, e2eTitle: ChatE2EEnvelope(kid: k.kid, n: titleSealed.n, c: titleSealed.c))
        var msg = SyncMessage(messageId: "m-00000001", role: "assistant", content: ConversationSyncLogic.e2ePlaceholder, createdAtMs: 1, updatedAtMs: 5)
        msg.e2e = ChatE2EEnvelope(kid: k.kid, t: 5, n: sealed.n, c: sealed.c)

        // Locked: placeholders stay, and are stored as such.
        let (lockedHead, lockedMsgs) = p.open(conversationId: conv, head: head, messages: [msg])
        XCTAssertEqual(lockedHead.title, "Encrypted chat")
        XCTAssertEqual(lockedMsgs[0].content, ConversationSyncLogic.e2ePlaceholder)
        let rec = ConversationSyncRecord(conversationId: conv, userId: user)
        let first = ConversationSyncLogic.merge(local: nil, head: lockedHead, messages: lockedMsgs, record: rec, adoptIds: false)

        // Unlocked: the same page opens, and the merge replaces the placeholder (same updatedAtMs).
        try await p.recover(code: code)
        let (openHead, openMsgs) = p.open(conversationId: conv, head: head, messages: [msg])
        XCTAssertEqual(openHead.title, "Real title")
        XCTAssertEqual(openMsgs[0].content, "Secret answer")
        XCTAssertNil(openMsgs[0].e2e)
        let second = ConversationSyncLogic.merge(local: first.conversation, head: openHead, messages: openMsgs, record: first.record, adoptIds: false)
        XCTAssertTrue(second.changed)
        XCTAssertEqual(second.conversation.messages.first?.content, "Secret answer")
        XCTAssertEqual(second.conversation.title, "Real title")
    }

    func testSyncPayloadsCarryEnvelopesAndASealedPushCarriesNoPlaintext() throws {
        let json = #"{"conversation":{"conversationId":"c1","title":"Encrypted chat","source":"chat","createdAtMs":1,"updatedAtMs":2,"meta":null,"e2eTitle":{"v":1,"kid":"k_abcdefghijkl","n":"AAAAAAAAAAAAAAAA","c":"QQQQ"},"e2eMeta":null},"messages":[{"messageId":"m1","role":"user","content":"x","createdAtMs":1,"updatedAtMs":2,"e2e":{"v":1,"kid":"k_abcdefghijkl","t":2,"n":"AAAAAAAAAAAAAAAA","c":"QQQQ"}},{"messageId":"m2","role":"user","content":"y","createdAtMs":1,"e2e":{"weird":true}}],"next":null}"#
        let page = try JSONDecoder().decode(SyncPullResponse.self, from: Data(json.utf8))
        XCTAssertEqual(page.conversation.e2eTitle?.kid, "k_abcdefghijkl")
        XCTAssertNil(page.conversation.e2eMeta)
        XCTAssertEqual(page.messages[0].e2e?.t, 2)
        XCTAssertNil(page.messages[1].e2e) // an unknown shape never fails the page
        // Opened on pull (ChatE2EClient.open), a message has no envelope; a plain one pushes as before.
        let plain = SyncMessage(messageId: "m1", role: "user", content: "x", createdAtMs: 1, updatedAtMs: 2, extra: SyncExtra(notice: "n"))
        let plainJSON = try JSONSerialization.jsonObject(with: JSONEncoder().encode(plain)) as! [String: Any]
        XCTAssertNil(plainJSON["e2e"])
        XCTAssertEqual((plainJSON["extra"] as? [String: Any])?["notice"] as? String, "n")
        // Sealed: the envelope, content "", and no extra (the portal refuses an envelope beside plaintext).
        var sealed = SyncMessage(messageId: "m1", role: "user", content: "", createdAtMs: 1, updatedAtMs: 2, extra: SyncExtra(notice: "n"))
        sealed.e2e = page.messages[0].e2e
        let sealedJSON = try JSONSerialization.jsonObject(with: JSONEncoder().encode(sealed)) as! [String: Any]
        XCTAssertEqual(sealedJSON["content"] as? String, "")
        XCTAssertNil(sealedJSON["extra"])
        XCTAssertEqual((sealedJSON["e2e"] as? [String: Any])?["kid"] as? String, "k_abcdefghijkl")
    }
}

