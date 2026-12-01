import Combine
import XCTest

/// The iPhone lists the same chats and bits as the web and the Mac (owner, 2026-12-01): chats made
/// on the web (no source), on a Mac and here, once each; archive, rename and delete reach the one
/// chat on the account; the drawer groups like the web; bits are account items in one list, never
/// labelled with or grouped by the machine that runs them.
@MainActor
final class CrossDeviceSyncTests: XCTestCase {
    private let user = "user-a"
    private var dir: URL!

    /// The portal's sync and chat routes, in memory (src/portal/routes/conversations.ts).
    final class FakePortal: ConversationSyncAPI {
        struct Chat {
            var title: String
            var source: String?
            var updatedAtMs: Int64
            var archivedAtMs: Int64?
            var messages: [SyncMessage]
        }
        var chats: [String: Chat] = [:]
        var pushes: [(id: String, body: SyncPushBody)] = []
        var updates: [(id: String, title: String?, archived: Bool?)] = []
        var removed: [String] = []
        var clock: Int64 = 10_000

        func index() async throws -> SyncIndexResponse {
            SyncIndexResponse(conversations: chats.map { id, c in
                SyncHead(conversationId: id, title: c.title, source: c.source, createdAtMs: 1_000, updatedAtMs: c.updatedAtMs, archivedAtMs: c.archivedAtMs)
            }.sorted { $0.updatedAtMs > $1.updatedAtMs }, complete: true)
        }
        func pull(id: String, after: SyncCursor?) async throws -> SyncPullResponse {
            guard let c = chats[id] else { throw SyncHTTPError(status: 404) }
            return SyncPullResponse(conversation: SyncPulledHead(conversationId: id, title: c.title, source: c.source, createdAtMs: 1_000, updatedAtMs: c.updatedAtMs, meta: nil), messages: c.messages, next: nil)
        }
        func push(id: String, body: SyncPushBody) async throws -> SyncPushResponse {
            pushes.append((id, body))
            clock += 1
            var c = chats[id] ?? Chat(title: body.title ?? "New chat", source: body.source, updatedAtMs: clock, messages: [])
            // source = COALESCE(source, pushed): a web chat continued elsewhere stays one chat.
            if c.source == nil { c.source = body.source }
            if let t = body.title { c.title = t }
            for m in body.messages {
                c.messages.removeAll { $0.messageId == m.messageId }
                c.messages.append(m)
            }
            c.updatedAtMs = clock
            chats[id] = c
            return SyncPushResponse(applied: body.messages.map(\.messageId), skipped: [], updatedAtMs: clock)
        }
        func remove(id: String) async throws {
            removed.append(id)
            guard chats.removeValue(forKey: id) != nil else { throw SyncHTTPError(status: 404) }
        }
        func update(id: String, title: String?, archived: Bool?) async throws {
            updates.append((id, title, archived))
            guard chats[id] != nil else { throw SyncHTTPError(status: 404) }
            if let title { chats[id]?.title = title; clock += 1; chats[id]?.updatedAtMs = clock }
            if let archived { chats[id]?.archivedAtMs = archived ? clock : nil }
        }

        /// A chat made on the web (POST /portal/api/conversations + the chat API's messages).
        func webChat(_ id: String, _ title: String, _ text: String) {
            clock += 1
            chats[id] = Chat(title: title, source: nil, updatedAtMs: clock, messages: [SyncMessage(messageId: "\(id)-m1", role: "user", content: text, createdAtMs: clock, updatedAtMs: clock)])
        }
        /// A chat a Mac pushed (PUT /portal/api/conversations/:id/sync, source "chat").
        func macChat(_ id: String, _ title: String, _ text: String) {
            clock += 1
            chats[id] = Chat(title: title, source: "chat", updatedAtMs: clock, messages: [SyncMessage(messageId: "\(id)-m1", role: "user", content: text, createdAtMs: clock, updatedAtMs: clock)])
        }
    }

    override func setUp() async throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("cross-device-\(UUID().uuidString)")
        UserDefaults.standard.removeObject(forKey: "edgecoder.chatSync.queue")
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: dir)
        UserDefaults.standard.removeObject(forKey: "edgecoder.chatSync.queue")
    }

    private func visibleIds(_ store: ConversationStore, _ sync: ConversationSync) -> [String] {
        ConversationSyncLogic.visible(store.conversations, owners: store.owners, userId: sync.userId).map(\.id).sorted()
    }

    // MARK: - Chats

    func testWebAndMacChatsListOnceAndAPhoneChatGoesUp() async throws {
        let portal = FakePortal()
        portal.webChat("web-chat-0001", "On this BTIG proposal", "Summarize it")
        portal.macChat("mac-chat-0001", "Fix the build", "Why does it fail?")
        // A chat here that ran through a separate web chat (made before sync): that web chat isn't listed twice.
        portal.webChat("web-run-0001", "Old phone chat", "hi")
        let store = ConversationStore(directory: dir)
        var old = Conversation(id: "phone-old-0001", title: "Old phone chat", source: .chat, createdAt: Date(), updatedAt: Date(), messages: [ChatMessage(id: "p-m1", role: .user, content: "hi", timestamp: Date())])
        old.portalConversationId = "web-run-0001"
        store.write(old)
        let sync = ConversationSync(store: store, api: portal)
        await sync.start(userId: user)

        XCTAssertEqual(visibleIds(store, sync), ["mac-chat-0001", "phone-old-0001", "web-chat-0001"])
        let web = try XCTUnwrap(store.load(id: "web-chat-0001"))
        XCTAssertEqual(web.title, "On this BTIG proposal")
        XCTAssertEqual(web.source, .chat)
        XCTAssertEqual(web.fromWeb, true)
        XCTAssertTrue(sync.needsFetch("web-chat-0001"), "messages come when it opens")
        XCTAssertEqual(ChatDrawerSource.row(web).subtitle, "From your account")

        // Opening it fetches its messages.
        await sync.pullOne("web-chat-0001")
        XCTAssertEqual(store.load(id: "web-chat-0001")?.messages.map(\.content), ["Summarize it"])

        // Continued here: the new message goes to the same chat on the account (no copy).
        var cont = try XCTUnwrap(store.load(id: "web-chat-0001"))
        cont.addMessage(role: .assistant, content: "Here is the summary.")
        store.save(cont)
        await sync.push("web-chat-0001")
        XCTAssertEqual(portal.pushes.map(\.id), ["web-chat-0001"])
        XCTAssertEqual(portal.chats["web-chat-0001"]?.messages.map(\.content), ["Summarize it", "Here is the summary."])
        XCTAssertEqual(portal.chats.count, 3)

        // A chat made here goes up under its own id, as a Chat chat the web and the Mac list.
        let mine = Conversation(id: "phone-chat-0001", title: "Plan the week", source: .chat, createdAt: Date(), updatedAt: Date(), messages: [ChatMessage(id: "phone-m1", role: .user, content: "Monday?", timestamp: Date())])
        store.save(mine)
        await sync.push("phone-chat-0001")
        XCTAssertEqual(portal.chats["phone-chat-0001"]?.source, "chat")
        XCTAssertEqual(portal.chats["phone-chat-0001"]?.title, "Plan the week")

        // Pulling again lists nothing twice.
        await sync.pullAll()
        XCTAssertEqual(visibleIds(store, sync), ["mac-chat-0001", "phone-chat-0001", "phone-old-0001", "web-chat-0001"])
        sync.stop()
    }

    func testWebChatsStayOnTheWebWhileEndToEndEncryptionIsOn() async {
        @MainActor final class Sealer: ChatSyncSealer {
            func pushMode(userId: String) async -> ChatE2EPushMode { .locked }
            func sealMessage(conversationId: String, _ m: SyncMessage) throws -> SyncMessage { m }
            func sealTitle(conversationId: String, _ title: String) throws -> ChatE2EEnvelope { throw SyncHTTPError(status: 0) }
            func refreshAfterRefusal() async {}
        }
        let portal = FakePortal()
        portal.webChat("web-chat-0001", "Web", "hi")
        portal.macChat("mac-chat-0001", "Mac", "hi")
        let store = ConversationStore(directory: dir)
        let sync = ConversationSync(store: store, api: portal)
        let sealer = Sealer()
        sync.e2eSealer = sealer
        await sync.start(userId: user)
        XCTAssertEqual(visibleIds(store, sync), ["mac-chat-0001"], "the web runs those chats in plain text: never sealed here")
        sync.stop()
    }

    func testArchiveRenameAndDeleteActOnTheOneChat() async throws {
        let portal = FakePortal()
        portal.webChat("web-chat-0001", "Old plan", "hi")
        portal.macChat("mac-chat-0001", "Fix the build", "hi")
        portal.webChat("web-run-0001", "Phone chat", "hi")
        let store = ConversationStore(directory: dir)
        var viaWeb = Conversation(id: "phone-old-0001", title: "Phone chat", source: .chat, createdAt: Date(), updatedAt: Date(), messages: [ChatMessage(id: "p-m1", role: .user, content: "hi", timestamp: Date())])
        viaWeb.portalConversationId = "web-run-0001"
        store.write(viaWeb)
        let sync = ConversationSync(store: store, api: portal)
        await sync.start(userId: user)

        // Archive here: the account's flag (what the web's and the Mac's "Archived chats" read).
        await sync.archive(id: "web-chat-0001", archived: true)
        XCTAssertEqual(store.load(id: "web-chat-0001")?.archived, true)
        XCTAssertNotNil(portal.chats["web-chat-0001"]?.archivedAtMs)
        // Archived on the web or the Mac: archived here on the next pull; restored there, back here.
        portal.chats["mac-chat-0001"]?.archivedAtMs = 1
        await sync.pullAll()
        XCTAssertEqual(store.load(id: "mac-chat-0001")?.archived, true)
        portal.chats["mac-chat-0001"]?.archivedAtMs = nil
        await sync.pullAll()
        XCTAssertNil(store.load(id: "mac-chat-0001")?.archived)
        XCTAssertTrue(portal.pushes.isEmpty, "archiving isn't a message change: nothing is pushed")

        // Rename here (a chat whose messages weren't fetched yet): the account's title.
        await sync.rename(id: "mac-chat-0001", title: "Fix the CI build")
        XCTAssertEqual(portal.chats["mac-chat-0001"]?.title, "Fix the CI build")
        // Renamed on the web: renamed here.
        try await portal.update(id: "web-chat-0001", title: "Older plan", archived: nil)
        await sync.pullAll()
        XCTAssertEqual(store.load(id: "web-chat-0001")?.title, "Older plan")

        // A chat run through a separate web chat: archive and delete reach that web chat.
        await sync.archive(id: "phone-old-0001", archived: true)
        XCTAssertEqual(portal.updates.last?.id, "web-run-0001")
        store.delete(id: "phone-old-0001")
        await sync.flush()
        XCTAssertTrue(portal.removed.contains("web-run-0001"))
        XCTAssertNil(portal.chats["web-run-0001"])

        // Deleted on the web: gone here on the next pull.
        portal.chats.removeValue(forKey: "web-chat-0001")
        await sync.pullAll()
        XCTAssertNil(store.load(id: "web-chat-0001"))
        // Deleted here: deleted on the account.
        store.delete(id: "mac-chat-0001")
        await sync.flush()
        XCTAssertNil(portal.chats["mac-chat-0001"])
        sync.stop()
    }

    // MARK: - Drawer

    private let now = Date(timeIntervalSince1970: 1_763_400_000)

    func testDrawerGroupsLikeTheWebAndListsArchivedChatsApart() {
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = TimeZone(identifier: "UTC")!
        func convo(_ id: String, daysAgo: Double, archived: Bool = false) -> Conversation {
            var c = Conversation(id: id, title: id, source: .chat, createdAt: now, updatedAt: now.addingTimeInterval(-daysAgo * 86_400), messages: [])
            if archived { c.archived = true }
            return c
        }
        var archivedCalls: [(String, Bool)] = []
        var renamed: [(String, String)] = []
        let src = ChatDrawerSource(
            conversations: Just([convo("today", daysAgo: 0), convo("yesterday", daysAgo: 1), convo("this-week", daysAgo: 5), convo("old", daysAgo: 30), convo("archived", daysAgo: 2, archived: true)]).eraseToAnyPublisher(),
            archive: { archivedCalls.append(($0, $1)) },
            rename: { renamed.append(($0, $1)) },
            now: { [now] in now },
            calendar: utc
        )
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        XCTAssertEqual(src.sections(matching: "").map(\.title), ["Today", "Yesterday", "Previous 7 days", "Older"])
        XCTAssertFalse(src.sections(matching: "").flatMap(\.rows).contains { $0.id == "archived" })
        XCTAssertTrue(src.canArchive)
        src.setShowingArchived(true)
        XCTAssertEqual(src.title, "Archived chats")
        XCTAssertEqual(src.sections(matching: "").flatMap(\.rows).map(\.id), ["archived"])
        XCTAssertTrue(src.isArchived(id: "archived"))
        src.archive(id: "archived", archived: false)
        XCTAssertTrue(src.sections(matching: "").isEmpty)
        src.setShowingArchived(false)
        XCTAssertTrue(src.sections(matching: "").flatMap(\.rows).contains { $0.id == "archived" })
        XCTAssertEqual(archivedCalls.map(\.0), ["archived"])
        src.rename(id: "old", title: "  Older  ")
        XCTAssertEqual(renamed.first?.1, "Older")
    }

    // MARK: - Bits

    func testBitsListsCloudAndMacReportedBitsLikeTheWeb() throws {
        let json = #"""
        {"machines":[{"agentId":"agent-mbp","machineName":"MacBook Pro","online":true,"controls":"on"}],
         "bots":[
           {"id":"c-rick","name":"Rick James","role":"","status":"idle","enabled":true,"runtime":"cloud","agentId":"cloud",
            "lastRun":{"startedAtMs":1000,"endedAtMs":2000,"status":"done","summary":"ok"}},
           {"id":"r-sally","name":"Sally","role":"Docs","status":"paused","enabled":true,"machine":{"agentId":"agent-mbp","machineName":"MacBook Pro","online":true,"controls":"on"},
            "lastRun":{"startedAtMs":3000,"status":"cancelled","summary":"Stopped after 40 steps"}}
         ],
         "desktopBits":[
           {"id":"d-simp","name":"Cyber SIMP","role":"Coder","color":"#0090ff","status":"paused","statusLine":"Paused · Stopped after 40 steps","atMs":9000,"deviceId":"dev-studio","machineName":"Mac Studio","reportedAtMs":9500},
           {"id":"d-harry","name":"Harry","role":"Developer","status":"needs_approval","atMs":5000,"deviceId":"dev-studio","machineName":"Mac Studio"},
           {"id":"r-sally","name":"Sally again","status":"idle","deviceId":"dev-other","machineName":"MacBook"},
           {"id":"d-odd","name":"Odd","deviceId":"dev-x","machineName":"","futureField":{"x":1}},
           {"id":"d-simp","name":"Cyber SIMP (older report)","status":"idle","atMs":100,"deviceId":"dev-old","machineName":"Old Mac"}
         ],
         "canCreate":true}
        """#
        let r = try JSONDecoder().decode(BotsListResponse.self, from: Data(json.utf8))
        XCTAssertEqual(r.desktopBits?.count, 5, "a field the app doesn't know never fails the list")
        let rows = AccountBits.rows(r)
        XCTAssertEqual(rows.map(\.name), ["Cyber SIMP", "Harry", "Sally", "Rick James", "Odd"],
                       "newest first, each bit once (a relayed bit wins; two desktops reporting one bit: the newest report)")
        XCTAssertEqual(rows[0].line, "Paused · Stopped after 40 steps")
        XCTAssertNotNil(rows[0].reported, "reported only: opens in the app read-only")
        XCTAssertNil(rows[0].agentId)
        XCTAssertEqual(rows[1].line, "Needs approval")
        XCTAssertTrue(rows[1].warn)
        XCTAssertEqual(rows[2].line, "Paused · Stopped after 40 steps")
        XCTAssertEqual(rows[2].agentId, "agent-mbp")
        XCTAssertNil(rows[2].reported)
        XCTAssertTrue(rows[3].isCloud)
        XCTAssertEqual(rows[3].line, "Idle")
        XCTAssertEqual(rows[3].agentId, "cloud")
        XCTAssertEqual(rows[4].line, "Idle")
        // No machine name anywhere in a row.
        for row in rows {
            for mac in ["Mac Studio", "MacBook", "Old Mac", "Your Mac", "On "] { XCTAssertFalse(row.line.contains(mac), row.line) }
        }
    }

    // MARK: - Bit lines and avatars

    func testFilesUsedSoFarNoteIsCut() {
        XCTAssertEqual(BotsFormat.withoutFilesNote("Fixed the build (Files used so far: a.ts, b.ts)"), "Fixed the build")
        XCTAssertEqual(BotsFormat.withoutFilesNote("Fixed the build\n\n(Files used so far: a.ts)"), "Fixed the build")
        XCTAssertEqual(BotsFormat.withoutFilesNote("Done. Files used so far: x"), "Done.")
        XCTAssertEqual(BotsFormat.withoutFilesNote("  Plain line  "), "Plain line")
        XCTAssertEqual(BotsFormat.withoutFilesNote("(Files used so far: a.ts)"), "")
        XCTAssertNil(BotsFormat.cleanLine("(Files used so far: a.ts)"))
        XCTAssertNil(BotsFormat.cleanLine(nil))
        XCTAssertEqual(BotsFormat.cleanLine("Paused · Stopped (files used so far: z)"), "Paused · Stopped")

        // In the rows: a reported bit's line, a relayed bit's summary, a cloud bit's activity.
        let json = #"""
        {"machines":[],"bots":[
           {"id":"r1","name":"Sally","status":"idle","enabled":true,"machine":{"agentId":"app-dev-1","machineName":"Mac Studio","online":true,"controls":"on"},
            "lastRun":{"startedAtMs":3000,"status":"done","summary":"Wrote the docs (Files used so far: a.md)"}},
           {"id":"c1","name":"Rick","status":"running","activity":"Reading (Files used so far: x)","enabled":true,"runtime":"cloud","agentId":"cloud",
            "lastRun":{"startedAtMs":2000}}
         ],
         "desktopBits":[
           {"id":"d1","name":"Harry","status":"paused","statusLine":"Paused · Stopped (Files used so far: q.ts)","atMs":9000,"deviceId":"dev-1"},
           {"id":"d2","name":"Odd","status":"idle","statusLine":"(Files used so far: q.ts)","atMs":1000,"deviceId":"dev-1"}
         ]}
        """#
        let rows = AccountBits.rows(try! JSONDecoder().decode(BotsListResponse.self, from: Data(json.utf8)))
        let byName = Dictionary(uniqueKeysWithValues: rows.map { ($0.name, $0) })
        XCTAssertEqual(byName["Harry"]?.line, "Paused · Stopped")
        XCTAssertEqual(byName["Odd"]?.line, "Idle", "nothing left: the status word")
        XCTAssertEqual(byName["Sally"]?.line, "Wrote the docs")
        XCTAssertEqual(byName["Sally"]?.agentId, "app-dev-1", "a desktop app's bit opens through its agent id like any machine's")
        XCTAssertEqual(byName["Rick"]?.line, "Reading")
        for row in rows { XCTAssertFalse(row.line.lowercased().contains("files used so far"), row.line) }
    }

    func testAvatarKindForBitsCharactersAndClassicShapes() {
        XCTAssertEqual(BitAvatarKind.of(shape: "coin"), .character(imageName: "bit-coin"))
        for id in BotsFormat.bitAvatarIds { XCTAssertEqual(BitAvatarKind.of(shape: id), .character(imageName: "bit-\(id)")) }
        XCTAssertEqual(BitAvatarKind.of(shape: "robot"), .classic(.robot))
        XCTAssertEqual(BitAvatarKind.of(shape: "orb"), .classic(.orb))
        XCTAssertEqual(BitAvatarKind.of(shape: "hex"), .classic(.hex))
        XCTAssertEqual(BitAvatarKind.of(shape: "block"), .classic(.block))
        // No known shape: the classic shape picked from the name (bot-avatar.ts shapeFor), never a letter.
        XCTAssertEqual(BitAvatarKind.nameHash(""), 0x811c9dc5)
        XCTAssertEqual(BitAvatarKind.nameHash("a"), 0xe40c292c, "FNV-1a, as the desktop's nameHash")
        XCTAssertEqual(BitAvatarKind.nameHash("  Harry "), BitAvatarKind.nameHash("harry"))
        let byName = BitAvatarKind.of(shape: nil, name: "Harry")
        XCTAssertEqual(byName, .classic(ClassicBitShape.allCases[Int(BitAvatarKind.nameHash("harry") % 4)]))
        XCTAssertEqual(BitAvatarKind.of(shape: "unknown-shape", name: "Harry"), byName)

        XCTAssertEqual(BitAvatarKind.mood(status: "paused"), .asleep)
        XCTAssertEqual(BitAvatarKind.mood(status: "running"), .working)
        XCTAssertEqual(BitAvatarKind.mood(status: nil), .idle)
        XCTAssertTrue(BitAvatarKind.darkInk(on: "#ffc53d"))
        XCTAssertFalse(BitAvatarKind.darkInk(on: "#6e56cf"))
        XCTAssertFalse(BitAvatarKind.darkInk(on: nil))

        // Reported bits carry their shape and status into the same avatar.
        let list = ##"{"machines":[],"bots":[],"desktopBits":[{"id":"d","name":"Harry","color":"#0090ff","avatarShape":"hex","status":"paused","deviceId":"dev"}]}"##
        let row = AccountBits.rows(try! JSONDecoder().decode(BotsListResponse.self, from: Data(list.utf8)))[0]
        XCTAssertNotNil(row.reported)
        XCTAssertEqual(row.avatarShape, "hex")
        XCTAssertEqual(BitAvatarKind.of(shape: row.avatarShape, name: row.name), .classic(.hex))
        XCTAssertEqual(row.status, "paused")
    }

    func testAccountBitsStoreKeepsTheLastListWhenALoadFails() async {
        var fail = false
        let store = AccountBitsStore(fetch: {
            if fail { throw SyncHTTPError(status: 0) }
            return try JSONDecoder().decode(BotsListResponse.self, from: Data(#"{"machines":[],"bots":[],"desktopBits":[{"id":"d1","name":"Harry","status":"idle","deviceId":"dev-1","machineName":"Mac Studio"}]}"#.utf8))
        })
        await store.refresh()
        XCTAssertEqual(store.rows.map(\.name), ["Harry"])
        fail = true
        await store.refresh()
        XCTAssertEqual(store.rows.map(\.name), ["Harry"])
        store.clear()
        XCTAssertTrue(store.rows.isEmpty)
    }
}
