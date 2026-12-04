import CryptoKit
import XCTest

/// The iPhone encrypting what it uploads (docs/chat-e2e.md): turning E2E on, off and rotating
/// (ChatE2EClient, as the desktop's chat-e2e.ts does), and ConversationSync pushing only sealed
/// messages and titles while it's on, against an in-memory portal (ChatE2EClientTests.FakePortal)
/// and an in-memory sync API.
@MainActor
final class ChatE2EUploadTests: XCTestCase {
    typealias FakePortal = ChatE2EClientTests.FakePortal
    let user = "u_owner_000001"
    let code = "0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ"

    private func phone(_ portal: FakePortal, label: String = "EdgeCoder iPhone") throws -> ChatE2EClient {
        let c = ChatE2EClient(api: portal, store: ChatE2EClientTests.MemoryStore(), label: label, useSecureEnclave: false, postQuantum: false)
        try c.load(userId: user)
        return c
    }

    // MARK: - on, off, rotate

    func testTurningOnMakesTheAccountKeyAndARecoveryCodeThatOpensIt() async throws {
        let portal = FakePortal()
        portal.chatE2E = false
        let p = try phone(portal)
        try await p.refresh()
        XCTAssertEqual(p.phase, .off)
        let v1 = await p.pushMode(userId: user)
        XCTAssertEqual(v1, .plain)

        let v2 = try await p.enable()
        let code = try XCTUnwrap(v2)
        XCTAssertNotNil(code.range(of: #"^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$"#, options: .regularExpression))
        XCTAssertTrue(portal.chatE2E)
        let kid = try XCTUnwrap(portal.currentKeyId)
        XCTAssertEqual(p.phase, .ready)
        let v3 = await p.pushMode(userId: user)
        XCTAssertEqual(v3, .sealed(kid: kid))
        // This iPhone is the first active device, certified under the key.
        let me = try XCTUnwrap(portal.devices.first { $0.deviceId == p.deviceId })
        XCTAssertEqual(me.status, "active")
        XCTAssertEqual(me.certKeyId, kid)
        // The code opens the key on a new device (another iPhone, or a desktop).
        let k = try ChatE2ECrypto.unwrapWithRecovery(portal.recoveryWraps[0].wrapped, code: code, userId: user)
        XCTAssertEqual(k.kid, kid)
        XCTAssertEqual(portal.keys.first?.commit, k.commit)
        let second = try phone(portal)
        try await second.refresh()
        XCTAssertEqual(second.phase, .needsApproval)
        let v4 = await second.pushMode(userId: user)
        XCTAssertEqual(v4, .locked)
        try await second.recover(code: code)
        XCTAssertEqual(second.phase, .ready)
        // On again while on: no new key, no new code.
        let v5 = try await p.enable()
        XCTAssertNil(v5)
        XCTAssertEqual(portal.putKeys.count, 1)
    }

    func testOffNeedsAKeyHoldersProofAndOnAgainRotates() async throws {
        let portal = FakePortal()
        portal.chatE2E = false
        let p = try phone(portal)
        let v6 = try await p.enable()
        let code1 = try XCTUnwrap(v6)
        let k1 = try XCTUnwrap(portal.currentKeyId)

        // The portal flips the setting by itself: this iPhone keeps sealing.
        portal.chatE2E = false
        try await p.refresh()
        let v7 = await p.pushMode(userId: user)
        XCTAssertEqual(v7, .sealed(kid: k1))

        // A real "off" from this iPhone: a proof only a key holder can make.
        try await p.disable()
        XCTAssertFalse(portal.chatE2E)
        let proof = try XCTUnwrap(portal.offProof)
        let k = try ChatE2ECrypto.unwrapWithRecovery(portal.recoveryWraps[0].wrapped, code: code1, userId: user)
        XCTAssertTrue(ChatE2ECrypto.verifyOffProof(k, proof))
        let v8 = await p.pushMode(userId: user)
        XCTAssertEqual(v8, .plain)

        // On again: a new key endorsed by the old one, so the old proof can't turn it off again.
        let v9 = try await p.enable()
        let code = try XCTUnwrap(v9)
        let k2 = try XCTUnwrap(portal.currentKeyId)
        XCTAssertNotEqual(k1, k2)
        XCTAssertEqual(portal.keys.last?.endorsedBy, k1)
        let v10 = await p.pushMode(userId: user)
        XCTAssertEqual(v10, .sealed(kid: k2))
        XCTAssertEqual(Set(portal.recoveryWraps.map(\.keyId)), [k1, k2])
        for r in portal.recoveryWraps { XCTAssertEqual(try ChatE2ECrypto.unwrapWithRecovery(r.wrapped, code: code, userId: user).kid, r.keyId) }
    }

    func testRemovingADeviceRotatesToApprovedDevicesOnlyAndPasskeysKeepOlderKeys() async throws {
        let portal = FakePortal()
        portal.chatE2E = false
        let p = try phone(portal)
        _ = try await p.enable()
        let k1 = try XCTUnwrap(portal.currentKeyId)

        // A desktop approved from this iPhone (matching codes) and one that will be lost.
        let desktop = P256.KeyAgreement.PrivateKey()
        let desktopPub = ChatE2ECrypto.b64u(desktop.publicKey.x963Representation)
        try await portal.registerDevice(deviceId: "d_desktop00001", publicKey: desktopPub, label: "EdgeCoder desktop (Mac)")
        let lost = try phone(portal, label: "Old iPhone")
        try await lost.refresh()
        try await p.refresh()
        try await p.approve(deviceId: "d_desktop00001")
        try await p.approve(deviceId: XCTUnwrap(lost.deviceId))
        // A device the portal marked active by itself, with no valid certificate: never wrapped to.
        let rogue = P256.KeyAgreement.PrivateKey()
        portal.devices.append(.init(deviceId: "d_rogue000001", publicKey: ChatE2ECrypto.b64u(rogue.publicKey.x963Representation), label: "Rogue", status: "active", cert: String(repeating: "A", count: 43), certKeyId: k1, createdAtMs: 9))
        // A recovery passkey covering the current key.
        let prf = ChatE2ECrypto.randomBytes(32)
        let cid = ChatE2ECrypto.randomBytes(20)
        try await p.setUpPasskey(credentialId: cid, prf: prf, salt: ChatE2ECrypto.randomBytes(32))
        try await p.refresh()

        let newCode = try await p.rotate(revoke: XCTUnwrap(lost.deviceId))
        let k2 = try XCTUnwrap(portal.currentKeyId)
        XCTAssertNotEqual(k1, k2)
        XCTAssertEqual(portal.devices.first { $0.deviceId == lost.deviceId }?.status, "revoked")
        let put = try XCTUnwrap(portal.putKeys.last)
        XCTAssertEqual(put.endorsedBy, k1)
        XCTAssertEqual(Set(put.wraps.map(\.deviceId)), [try XCTUnwrap(p.deviceId), "d_desktop00001"])
        // The desktop opens the new key and follows it: endorsed by the key it already trusts.
        let next = try ChatE2ECrypto.unwrapForDevice(XCTUnwrap(portal.deviceWraps["d_desktop00001"]?[k2]), deviceId: "d_desktop00001", device: ChatE2ESoftwareDeviceKey(agreement: desktop))
        let old = try ChatE2ECrypto.unwrapForDevice(XCTUnwrap(portal.deviceWraps["d_desktop00001"]?[k1]), deviceId: "d_desktop00001", device: ChatE2ESoftwareDeviceKey(agreement: desktop))
        XCTAssertTrue(ChatE2ECrypto.verifyEndorsement(by: old, nextKid: next.kid, nextCommit: next.commit, mac: try XCTUnwrap(put.endorsement)))
        XCTAssertTrue(ChatE2ECrypto.verifyDeviceCert(next, deviceId: "d_desktop00001", publicKey: desktopPub, cert: try XCTUnwrap(put.certs.first { $0.deviceId == "d_desktop00001" }?.cert)))
        // The new code opens every key; the lost device can't follow.
        XCTAssertEqual(Set(put.recovery.map(\.keyId)), [k1, k2])
        for r in put.recovery { XCTAssertEqual(try ChatE2ECrypto.unwrapWithRecovery(r.wrapped, code: newCode, userId: user).kid, r.keyId) }
        try await lost.refresh()
        XCTAssertFalse(lost.hasKey(k2))
        // The passkey still opens the older key only, until "Update passkey recovery" asks it again.
        XCTAssertEqual(p.passkeySummaries.map(\.coversCurrentKey), [false])
        do {
            _ = try await p.rotate(revoke: XCTUnwrap(p.deviceId))
            XCTFail("removed itself")
        } catch {
            XCTAssertEqual(error as? ChatE2EClientError, .cannotRevokeSelf)
        }
    }

    func testTheRecoveryCodeIsPublishedOnceThePortalHasItEvenIfTurningOnFailsAfter() async throws {
        let portal = FakePortal()
        portal.chatE2E = false
        let p = try phone(portal)
        try await p.refresh()
        portal.failNextSetEnabled = true
        do { _ = try await p.enable(); XCTFail("setEnabled failure swallowed") } catch { XCTAssertEqual((error as? URLError)?.code, .networkConnectionLost) }
        // The key and its recovery wrap are on the portal; the code that opens it is still shown.
        XCTAssertEqual(portal.putKeys.count, 1)
        XCTAssertFalse(portal.chatE2E)
        let code = try XCTUnwrap(p.pendingRecoveryCode)
        let k = try ChatE2ECrypto.unwrapWithRecovery(portal.recoveryWraps[0].wrapped, code: code, userId: user)
        XCTAssertEqual(k.kid, portal.currentKeyId)

        // Trying again turns the setting on with the same key: no new code, the unsaved one stays up.
        let again = try await p.enable()
        XCTAssertNil(again)
        XCTAssertTrue(portal.chatE2E)
        XCTAssertEqual(portal.putKeys.count, 1)
        XCTAssertEqual(p.pendingRecoveryCode, code)
        p.recoveryCodeSaved()
        XCTAssertNil(p.pendingRecoveryCode)
    }

    func testMakingANewRecoveryCodeRotatesWithoutRemovingADeviceAndTheNewCodeOpensEveryKey() async throws {
        let portal = FakePortal()
        portal.chatE2E = false
        let p = try phone(portal)
        let first = try await p.enable()
        let oldCode = try XCTUnwrap(first)
        p.recoveryCodeSaved()
        let k1 = try XCTUnwrap(portal.currentKeyId)
        // An approved desktop keeps up.
        let desktop = P256.KeyAgreement.PrivateKey()
        let desktopPub = ChatE2ECrypto.b64u(desktop.publicKey.x963Representation)
        try await portal.registerDevice(deviceId: "d_desktop00001", publicKey: desktopPub, label: "EdgeCoder desktop (Mac)")
        try await p.refresh()
        try await p.approve(deviceId: "d_desktop00001")

        let code1 = try await p.rotate()
        XCTAssertEqual(p.pendingRecoveryCode, code1)
        let code2 = try await p.rotate()
        XCTAssertEqual(p.pendingRecoveryCode, code2)
        let k3 = try XCTUnwrap(portal.currentKeyId)
        XCTAssertEqual(portal.keys.count, 3)
        XCTAssertTrue(portal.devices.allSatisfy { $0.status == "active" })
        XCTAssertNotNil(portal.deviceWraps["d_desktop00001"]?[k3])
        // The last code opens every key; the older codes open nothing (the portal replaced the wraps).
        XCTAssertEqual(Set(portal.recoveryWraps.map(\.keyId)), Set(portal.keys.map(\.keyId)))
        for r in portal.recoveryWraps {
            XCTAssertEqual(try ChatE2ECrypto.unwrapWithRecovery(r.wrapped, code: code2, userId: user).kid, r.keyId)
            for stale in [oldCode, code1] { XCTAssertThrowsError(try ChatE2ECrypto.unwrapWithRecovery(r.wrapped, code: stale, userId: user)) }
        }
        // A new iPhone recovers with it and reads from the first key on.
        let fresh = try phone(portal)
        try await fresh.refresh()
        try await fresh.recover(code: code2)
        XCTAssertEqual(fresh.phase, .ready)
        XCTAssertTrue(fresh.hasKey(k1))
        XCTAssertTrue(portal.chatE2E)
    }

    func testAnIPhoneWithoutTheKeyCanNeitherTurnOnNorRotate() async throws {
        let portal = FakePortal()
        portal.chatE2E = false
        let first = try phone(portal)
        _ = try await first.enable()
        let p = try phone(portal)
        try await p.refresh()
        do { _ = try await p.enable(); XCTFail("turned on without the key") } catch { XCTAssertEqual(error as? ChatE2EClientError, .needsApproval) }
        do { _ = try await p.rotate(); XCTFail("rotated without the key") } catch { XCTAssertEqual(error as? ChatE2EClientError, .notReady) }
        XCTAssertEqual(portal.putKeys.count, 1)
    }

    func testPasskeySetupOffersOnlyTheAccountsPasskeys() async throws {
        let portal = FakePortal()
        let p = try phone(portal)
        do { _ = try await p.accountPasskeyIds(); XCTFail("no passkeys") } catch { XCTAssertEqual(error as? ChatE2EClientError, .noAccountPasskey) }
        let mine = ChatE2ECrypto.randomBytes(20)
        portal.accountPasskeys = [ChatE2ECrypto.b64u(mine)]
        let v11 = try await p.accountPasskeyIds()
        XCTAssertEqual(v11, [mine])
        XCTAssertEqual(ChatE2EClient.passkeyLabel("AbCdEfGhIj"), "Passkey AbCdEf")
    }

    // MARK: - ConversationSync seals what it pushes

    final class FakeSync: ConversationSyncAPI {
        var pushes: [(id: String, body: SyncPushBody)] = []
        var pages: [String: SyncPullResponse] = [:]
        var e2eOn: () -> Bool = { false }
        func index() async throws -> SyncIndexResponse { SyncIndexResponse(conversations: [], complete: false) }
        func pull(id: String, after: SyncCursor?) async throws -> SyncPullResponse {
            guard let p = pages[id] else { throw SyncHTTPError(status: 404) }
            return p
        }
        func push(id: String, body: SyncPushBody) async throws -> SyncPushResponse {
            // As the portal: plaintext is refused while E2E is on; an envelope never beside plaintext.
            if e2eOn() && (body.title != nil || body.messages.contains { $0.e2e == nil }) { throw SyncHTTPError(status: 409) }
            for m in body.messages where m.e2e != nil { XCTAssertEqual(m.content, ""); XCTAssertNil(m.extra) }
            pushes.append((id, body))
            return SyncPushResponse(applied: body.messages.map(\.messageId), skipped: [], updatedAtMs: Int64(Date().timeIntervalSince1970 * 1000))
        }
        func remove(id: String) async throws {}
    }

    private var dir: URL!

    override func setUp() async throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("e2e-upload-\(UUID().uuidString)")
        UserDefaults.standard.removeObject(forKey: "edgecoder.chatSync.queue")
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: dir)
        UserDefaults.standard.removeObject(forKey: "edgecoder.chatSync.queue")
    }

    private func chat(_ id: String = "c0ffee00-0000-4000-8000-000000000001", title: String = "Plan the trip") -> Conversation {
        var u = ChatMessage(id: "m-user-000001", role: .user, content: "Where should we go? / ünï", timestamp: Date(timeIntervalSince1970: 1_700_000_000))
        u.updatedAtMs = 1_700_000_000_000
        var a = ChatMessage(id: "m-asst-000001", role: .assistant, content: "Lisbon.", timestamp: Date(timeIntervalSince1970: 1_700_000_001))
        a.updatedAtMs = 1_700_000_001_000
        a.webNote = "Web search was off for this reply."
        return Conversation(id: id, title: title, source: .chat, createdAt: Date(timeIntervalSince1970: 1_700_000_000), updatedAt: Date(timeIntervalSince1970: 1_700_000_001), messages: [u, a])
    }

    private func setUpSync(_ portal: FakePortal, _ api: FakeSync, client: ChatE2EClient) async -> (ConversationSync, ConversationStore) {
        let store = ConversationStore(directory: dir)
        let sync = ConversationSync(store: store, api: api)
        sync.e2eSealer = client
        await sync.start(userId: user)
        return (sync, store)
    }

    private func key(_ portal: FakePortal, code: String) throws -> ChatE2EKey {
        try ChatE2ECrypto.unwrapWithRecovery(XCTUnwrap(portal.recoveryWraps.first { $0.keyId == portal.currentKeyId }).wrapped, code: code, userId: user)
    }

    func testWhileOnOnlySealedMessagesAndTitlesGoUpAndTheDesktopsKeyOpensThem() async throws {
        let portal = FakePortal()
        portal.chatE2E = false
        let p = try phone(portal)
        let v12 = try await p.enable()
        let code = try XCTUnwrap(v12)
        let api = FakeSync()
        api.e2eOn = { portal.chatE2E }
        let (sync, store) = await setUpSync(portal, api, client: p)
        let c = chat()
        store.save(c)
        await sync.push(c.id)
        sync.stop()

        XCTAssertEqual(api.pushes.count, 1)
        let body = api.pushes[0].body
        XCTAssertNil(body.title)
        let json = String(data: try JSONEncoder().encode(body), encoding: .utf8)!
        XCTAssertFalse(json.contains("Lisbon"))
        XCTAssertFalse(json.contains("Plan the trip"))
        XCTAssertFalse(json.contains("\"title\""))
        // What a desktop (any holder of the key) reads back.
        let k = try key(portal, code: code)
        let ring: (String) -> ChatE2EKey? = { $0 == k.kid ? k : nil }
        let title = try JSONDecoder().decode(String.self, from: ChatE2ECrypto.decryptField(keys: ring, conversationId: c.id, field: "title", envelope: XCTUnwrap(body.e2eTitle)))
        XCTAssertEqual(title, "Plan the trip")
        let opened = try body.messages.map { try ChatE2ECrypto.decryptMessage(keys: ring, conversationId: c.id, messageId: $0.messageId, role: $0.role, envelope: XCTUnwrap($0.e2e)) }
        XCTAssertEqual(opened.map(\.body.content), ["Where should we go? / ünï", "Lisbon."])
        XCTAssertEqual(opened[1].body.extra?.notice, "Web search was off for this reply.")
        XCTAssertEqual(opened.map(\.updatedAtMs), body.messages.map(\.updatedAtMs))
        XCTAssertFalse(sync.e2eLocked)
        // Pushed once: nothing left to send.
        await sync.push(c.id)
        XCTAssertEqual(api.pushes.count, 1)
    }

    func testAnIPhoneWithoutTheCurrentKeySendsNothingAndSaysWhy() async throws {
        let portal = FakePortal()
        portal.chatE2E = false
        let desktop = try phone(portal, label: "EdgeCoder desktop (Mac)")
        let v13 = try await desktop.enable()
        let code = try XCTUnwrap(v13)
        let p = try phone(portal)
        let api = FakeSync()
        api.e2eOn = { portal.chatE2E }
        let (sync, store) = await setUpSync(portal, api, client: p)
        let c = chat()
        store.save(c)
        await sync.push(c.id)
        XCTAssertTrue(api.pushes.isEmpty)
        XCTAssertTrue(sync.e2eLocked)
        XCTAssertEqual(ConversationSync.e2eLockedNote, "Not synced: approve this iPhone for end-to-end encryption in Settings.")
        // Approved (here: the recovery code): what waited goes up, sealed.
        try await p.recover(code: code)
        await sync.push(c.id)
        XCTAssertFalse(sync.e2eLocked)
        sync.stop()
        XCTAssertEqual(api.pushes.count, 1)
        XCTAssertTrue(api.pushes[0].body.messages.allSatisfy { $0.e2e != nil })
    }

    func testTurnedOnAfterAPlainSyncEverythingGoesUpAgainSealedAndNewer() async throws {
        let portal = FakePortal()
        portal.chatE2E = false
        let p = try phone(portal)
        try await p.refresh()
        let api = FakeSync()
        api.e2eOn = { portal.chatE2E }
        let (sync, store) = await setUpSync(portal, api, client: p)
        let c = chat()
        store.save(c)
        await sync.push(c.id)
        XCTAssertEqual(api.pushes.count, 1)
        XCTAssertEqual(api.pushes[0].body.title, "Plan the trip")
        XCTAssertNil(api.pushes[0].body.messages[0].e2e)
        let firstTimes = api.pushes[0].body.messages.map(\.updatedAtMs)

        _ = try await p.enable()
        await sync.push(c.id)
        sync.stop()
        XCTAssertEqual(api.pushes.count, 2)
        let second = api.pushes[1].body
        XCTAssertNil(second.title)
        XCTAssertNotNil(second.e2eTitle)
        XCTAssertEqual(second.messages.map(\.messageId), ["m-user-000001", "m-asst-000001"])
        XCTAssertTrue(second.messages.allSatisfy { $0.e2e != nil && $0.content.isEmpty })
        // Newer than the plain copies, so the portal's last-writer-wins replaces them.
        for (a, b) in zip(firstTimes, second.messages.map(\.updatedAtMs)) { XCTAssertGreaterThan(b, a) }
        XCTAssertEqual(store.record(c.id)?.e2e, true)
    }

    func testPlainMessagesPulledWhileOnAreSentBackSealedAndPlaceholdersNeverAre() async throws {
        let portal = FakePortal()
        portal.chatE2E = false
        let p = try phone(portal)
        _ = try await p.enable()
        let api = FakeSync()
        api.e2eOn = { portal.chatE2E }
        let (sync, store) = await setUpSync(portal, api, client: p)
        let id = "c0ffee00-0000-4000-8000-000000000002"
        // On the portal: one plain message (written before E2E), one this iPhone can't open.
        var locked = SyncMessage(messageId: "m-locked-0001", role: "assistant", content: ConversationSyncLogic.e2ePlaceholder, createdAtMs: 2, updatedAtMs: 2)
        locked.e2e = ChatE2EEnvelope(kid: "k_unknown00001", t: 2, n: "AAAAAAAAAAAAAAAA", c: "QUFBQUFBQUFBQUFBQUFBQUFBQUE")
        api.pages[id] = SyncPullResponse(
            conversation: SyncPulledHead(conversationId: id, title: "Old plain title", source: "chat", createdAtMs: 1, updatedAtMs: 2, meta: nil),
            messages: [SyncMessage(messageId: "m-plain-00001", role: "user", content: "Written before E2E", createdAtMs: 1, updatedAtMs: 1), locked],
            next: nil
        )
        await sync.pullOne(id)
        // The reseal push runs after the pull.
        for _ in 0..<50 where api.pushes.isEmpty { try await Task.sleep(nanoseconds: 20_000_000) }
        sync.stop()
        XCTAssertEqual(api.pushes.count, 1)
        let body = api.pushes[0].body
        XCTAssertEqual(body.messages.map(\.messageId), ["m-plain-00001"])
        XCTAssertNotNil(body.messages[0].e2e)
        XCTAssertGreaterThan(body.messages[0].updatedAtMs, 1)
        XCTAssertNotNil(body.e2eTitle)
        XCTAssertEqual(store.load(id: id)?.messages.first { $0.id == "m-locked-0001" }?.content, ConversationSyncLogic.e2ePlaceholder)
    }

    func testChatsThePortalRunsAreNotMadeSyncedChatsWhileOn() async throws {
        let portal = FakePortal()
        portal.chatE2E = false
        let p = try phone(portal)
        try await p.refresh()
        let api = FakeSync()
        api.e2eOn = { portal.chatE2E }
        let (sync, _) = await setUpSync(portal, api, client: p)
        let c = chat()
        let v14 = await sync.sealsPushes()
        XCTAssertFalse(v14)
        let v15 = await sync.ensureRemote(c, pendingMessageId: nil)
        XCTAssertEqual(v15, c.id)
        _ = try await p.enable()
        let v16 = await sync.sealsPushes()
        XCTAssertTrue(v16)
        let api2Count = api.pushes.count
        let v17 = await sync.ensureRemote(chat("c0ffee00-0000-4000-8000-000000000003"), pendingMessageId: nil)
        XCTAssertNil(v17)
        XCTAssertEqual(api.pushes.count, api2Count)
        sync.stop()
    }
}
