import XCTest

/// The owner's iPad/iPhone reports (2026-12-02): picking another Code session or chat shows it, the
/// Code session's model can be changed, composers empty on send, chats that fail to load say so.
@MainActor
final class SessionScreensTests: XCTestCase {

    // MARK: - Picking another Code session (the stack's root is replaced in place)

    func testEachSessionIsItsOwnScreen() {
        let a = CodeRoute.session(agentId: "agent-1", sessionId: "s-1")
        let b = CodeRoute.session(agentId: "agent-1", sessionId: "s-2")
        let c = CodeRoute.session(agentId: "agent-2", sessionId: "s-1")
        XCTAssertNotEqual(a.viewIdentity, b.viewIdentity, "another session in the list is a new screen, not the old one's state")
        XCTAssertNotEqual(a.viewIdentity, c.viewIdentity)
        XCTAssertEqual(a.viewIdentity, CodeRoute.session(agentId: "agent-1", sessionId: "s-1").viewIdentity, "the same session keeps its screen")
        XCTAssertNotEqual(CodeRoute.diff(agentId: "agent-1", sessionId: "s-1", turnId: "t").viewIdentity, a.viewIdentity)
    }

    func testSelectingAnotherSessionLoadsThatSession() async throws {
        let backend = SnapshotBackend()
        let api = CodeAPI(backend: backend)
        let first = try await api.snapshot(agentId: "agent-1", sessionId: SnapshotBackend.s1)
        let second = try await api.snapshot(agentId: "agent-1", sessionId: SnapshotBackend.s2)
        XCTAssertEqual(first.session.title, "EdgeCoder Main")
        XCTAssertEqual(second.session.title, "The coding pages keep scrolling")
        XCTAssertEqual(backend.asked, [SnapshotBackend.s1, SnapshotBackend.s2])
    }

    // MARK: - The Code session's model

    func testModelChoiceToSessionModel() {
        XCTAssertEqual(CodeModelChoice.sessionModel(nil), "auto")
        XCTAssertEqual(CodeModelChoice.sessionModel(""), "auto")
        XCTAssertEqual(CodeModelChoice.sessionModel("mine/qwen3.5:9b"), "mine/qwen3.5:9b")
        XCTAssertEqual(CodeModelChoice.sessionModel("glm-5.1"), "network/glm-5.1")
        XCTAssertEqual(CodeModelChoice.sessionModel("network/glm-5.1"), "network/glm-5.1")
    }

    func testSessionModelToChoiceAndLabel() {
        XCTAssertNil(CodeModelChoice.choice("auto"))
        XCTAssertNil(CodeModelChoice.choice(""))
        XCTAssertEqual(CodeModelChoice.choice("network/glm-5.1"), "glm-5.1")
        XCTAssertEqual(CodeModelChoice.choice("network/glm-5.1@gpu"), "glm-5.1", "the class isn't part of the picker's row")
        XCTAssertEqual(CodeModelChoice.choice("mine/qwen3.5:9b"), "mine/qwen3.5:9b")
        XCTAssertEqual(CodeModelChoice.label("auto"), "Auto")
        XCTAssertEqual(CodeModelChoice.label("network/glm-5.1"), "glm-5.1")
        XCTAssertEqual(CodeModelChoice.label("mine/qwen3.5:9b"), "My machines \u{00B7} qwen3.5:9b")
        XCTAssertEqual(CodeModelChoice.label("frontier/anthropic/claude-opus"), "claude-opus")
        XCTAssertFalse(CodeModelChoice.canChange(agentId: CodeCloud.agentId), "cloud sessions run on Auto")
        XCTAssertTrue(CodeModelChoice.canChange(agentId: "agent-1"))
    }

    func testSetModelSendsSettings() async throws {
        let backend = SnapshotBackend()
        let api = CodeAPI(backend: backend)
        try await api.setModel(agentId: "agent-1", sessionId: "s", choice: "glm-5.1")
        try await api.setModel(agentId: "agent-1", sessionId: "s", choice: nil)
        XCTAssertEqual(backend.commands.map(\.action), ["settings", "settings"])
        XCTAssertEqual(backend.commands[0].args, ["sessionId": .string("s"), "model": .string("network/glm-5.1")])
        XCTAssertEqual(backend.commands[1].args, ["sessionId": .string("s"), "model": .string("auto")])
    }

    // MARK: - Bits away from their computer

    func testBitRowNeverShowsAWaitingLine() throws {
        func bit(_ runner: String) throws -> BotSummary {
            let json = #"{"id":"b1","name":"Harry","status":"idle","enabled":true,"runner":\#(runner)}"#
            return try JSONDecoder().decode(BotSummary.self, from: Data(json.utf8))
        }
        let waiting = try bit(#"{"state":"waiting","text":"Runs when its computer is back: this folder isn't on GitHub","canMessage":false}"#)
        XCTAssertEqual(AccountBits.line(waiting), "Idle", "its own status, not a waiting line")
        let cloud = try bit(#"{"state":"cloud","text":"Running in the cloud","canMessage":true}"#)
        XCTAssertEqual(AccountBits.line(cloud), "Running in the cloud")
    }

    // MARK: - Composers empty on send

    func testComposerEmptiesOnSendAndComesBackOnlyOnFailure() {
        var draft = "  He is a real person \n"
        let sent = ComposerSend.take(&draft)
        XCTAssertEqual(sent, "He is a real person")
        XCTAssertEqual(draft, "", "the box is empty the moment you send")

        // Failed: the text comes back.
        ComposerSend.restore(&draft, sent: sent!)
        XCTAssertEqual(draft, "He is a real person")

        // Failed after you typed something new: what you typed stays.
        var typing = ""
        let again = ComposerSend.take(&draft)!
        typing = "next message"
        ComposerSend.restore(&typing, sent: again)
        XCTAssertEqual(typing, "next message")

        var blank = "   "
        XCTAssertNil(ComposerSend.take(&blank), "nothing to send")
        XCTAssertEqual(blank, "   ")
    }

    // MARK: - Message parsing is cached

    func testMessageSegments() {
        let text = "Here is the fix for the scrolling issue in the code pages:\n```swift\nlet a = 1\n```\nDone."
        let segments = MessageSegments.parse(text)
        XCTAssertEqual(segments, [.text("Here is the fix for the scrolling issue in the code pages:"), .code("let a = 1", "swift"), .text("Done.")])
        XCTAssertEqual(MessageSegments.parse(text), segments, "the second ask is the same answer (cached)")
        XCTAssertEqual(MessageSegments.parse("plain"), [.text("plain")])
    }

    // MARK: - A chat that can't be fetched says so

    func testChatFetchFailureIsReportedAndClearedOnRetry() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("session-screens-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        UserDefaults.standard.removeObject(forKey: "edgecoder.chatSync.queue")
        let portal = FlakyPortal()
        let store = ConversationStore(directory: dir)
        let sync = ConversationSync(store: store, api: portal)
        await sync.start(userId: "user-a")
        XCTAssertNotNil(store.load(id: FlakyPortal.chatId), "listed from the index")

        portal.failPulls = true
        await sync.pullOne(FlakyPortal.chatId)
        XCTAssertTrue(sync.pullFailed.contains(FlakyPortal.chatId), "the chat screen shows Couldn't load with Retry")
        XCTAssertFalse(sync.fetching.contains(FlakyPortal.chatId))

        portal.failPulls = false
        await sync.pullOne(FlakyPortal.chatId)
        XCTAssertFalse(sync.pullFailed.contains(FlakyPortal.chatId))
        XCTAssertEqual(store.load(id: FlakyPortal.chatId)?.messages.map(\.content), ["How do I change my models here?"])
        UserDefaults.standard.removeObject(forKey: "edgecoder.chatSync.queue")
    }

    func testLoadAllReusesUnchangedChats() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("store-cache-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = ConversationStore(directory: dir)
        let a = Conversation(id: "chat-a", title: "A", source: .chat, createdAt: Date(), updatedAt: Date(), messages: [ChatMessage(id: "m1", role: .user, content: "hi", timestamp: Date())])
        store.write(a)
        store.loadAll()
        XCTAssertEqual(store.conversations.map(\.title), ["A"])
        var changed = a
        changed.title = "A renamed"
        store.write(changed)
        store.loadAll()
        XCTAssertEqual(store.conversations.map(\.title), ["A renamed"], "a changed file is read again")
        store.remove(id: "chat-a")
        store.loadAll()
        XCTAssertTrue(store.conversations.isEmpty)
    }
}

private final class SnapshotBackend: CodeBackend {
    static let s1 = "11111111-1111-4111-8111-111111111111"
    static let s2 = "22222222-2222-4222-8222-222222222222"
    private(set) var asked: [String] = []
    private(set) var commands: [(action: String, args: [String: CodeJSON])] = []

    func machines() async throws -> [CodeMachine] { [] }

    func run(agentId: String, action: String, args: [String: CodeJSON]) async throws -> CodeJSON {
        guard action == "snapshot", case .string(let id)? = args["sessionId"] else {
            commands.append((action, args))
            return .object([:])
        }
        asked.append(id)
        let title = id == Self.s1 ? "EdgeCoder Main" : "The coding pages keep scrolling"
        let json = #"{"seq":1,"session":{"id":"\#(id)","title":"\#(title)","projectId":"p","projectName":"edgecoder","model":"auto","mode":"ask","running":false,"pending":0,"queued":0,"cSats":0,"updatedAt":1},"tail":[],"pending":[],"queue":[]}"#
        return try JSONDecoder().decode(CodeJSON.self, from: Data(json.utf8))
    }
}

private final class FlakyPortal: ConversationSyncAPI {
    static let chatId = "web-chat-models-0001"
    var failPulls = false

    func index() async throws -> SyncIndexResponse {
        SyncIndexResponse(conversations: [SyncHead(conversationId: Self.chatId, title: "How do I change my models here?", source: nil, createdAtMs: 1_000, updatedAtMs: 2_000, archivedAtMs: nil)], complete: true)
    }
    func pull(id: String, after: SyncCursor?) async throws -> SyncPullResponse {
        if failPulls { throw SyncHTTPError(status: 0) }
        return SyncPullResponse(
            conversation: SyncPulledHead(conversationId: id, title: "How do I change my models here?", source: nil, createdAtMs: 1_000, updatedAtMs: 2_000, meta: nil),
            messages: [SyncMessage(messageId: "\(id)-m1", role: "user", content: "How do I change my models here?", createdAtMs: 1_500, updatedAtMs: 1_500)],
            next: nil
        )
    }
    func push(id: String, body: SyncPushBody) async throws -> SyncPushResponse {
        SyncPushResponse(applied: body.messages.map(\.messageId), skipped: [], updatedAtMs: 3_000)
    }
    func remove(id: String) async throws {}
}
