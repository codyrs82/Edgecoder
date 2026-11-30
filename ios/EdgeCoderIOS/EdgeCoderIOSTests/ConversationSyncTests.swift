import XCTest

/// Chat sync with your account: decoding the portal's sync payloads (fixtures shaped like
/// src/portal/conversation-sync.ts and the desktop's chat-sync.ts), and the merge and push rules.
final class ConversationSyncTests: XCTestCase {
    private let user = "user-a"

    // MARK: - Decoding

    func testDecodesIndex() throws {
        let json = #"""
        {"complete":true,"conversations":[
          {"conversationId":"3f1c2a9e-1111-4c1e-9d55-aaaaaaaaaaaa","title":"Fix the build","source":"editor","createdAtMs":1764300000000,"updatedAtMs":1764300600000},
          {"conversationId":"web-chat-0001","title":"Asked on the web","source":null,"createdAtMs":1764200000000,"updatedAtMs":1764200000000},
          {"conversationId":"3f1c2a9e-2222-4c1e-9d55-bbbbbbbbbbbb","title":"Plan the week","source":"chat","createdAtMs":1764100000000,"updatedAtMs":1764100500000}
        ]}
        """#
        let idx = try JSONDecoder().decode(SyncIndexResponse.self, from: Data(json.utf8))
        XCTAssertTrue(idx.complete)
        XCTAssertEqual(idx.conversations.map(\.source), ["editor", nil, "chat"])
        XCTAssertEqual(idx.conversations[0].updatedAtMs, 1_764_300_600_000)
    }

    func testDecodesPullPageWithToolEventsAndExtras() throws {
        let json = #"""
        {"conversation":{"conversationId":"c-12345678","title":"Fix the build","source":"editor","meta":{"projectRoot":"/Users/me/app","permissionMode":"auto"},"createdAtMs":1000,"updatedAtMs":5000},
         "messages":[
          {"messageId":"m-user-0001","role":"user","content":"Run the tests","createdAtMs":1000,"updatedAtMs":1000,"inProgress":false,"extra":null},
          {"messageId":"m-asst-0002","role":"assistant","content":"Running them.","createdAtMs":2000,"updatedAtMs":4000,"inProgress":true,
           "extra":{"toolEvents":[
              {"type":"tool_call","id":"a","tool":"read_file","args":{"path":"src/x.ts","limit":40}},
              {"type":"shell_request","id":"b","command":"npm test","requires_approval":true},
              {"type":"shell_output","id":"b","stdout":"1 failed","exit_code":1},
              {"type":"diff","id":"c","file":"src/x.ts","hunks":[{"content":"+a"}]},
              {"type":"status","message":"thinking"},
              {"no_type":true}
            ],
            "turnId":"t-1","changedFiles":["src/x.ts"],"usage":{"cSats":0.42,"where":"Network GPU · qwen3.5:9b"},
            "web":{"searches":1,"pages":0,"cSats":0.1,"sources":[{"n":1,"title":"Docs","url":"https://example.com/a"}]},
            "notice":"Web search needs cSats","plan":true,"unknown":{"x":[1,2]}}}
         ],
         "next":{"createdAtMs":2000,"messageId":"m-asst-0002"}}
        """#
        let page = try JSONDecoder().decode(SyncPullResponse.self, from: Data(json.utf8))
        XCTAssertEqual(page.conversation.meta?.projectRoot, "/Users/me/app")
        XCTAssertEqual(page.next, SyncCursor(createdAtMs: 2000, messageId: "m-asst-0002"))
        let reply = page.messages[1]
        XCTAssertEqual(reply.inProgress, true)
        XCTAssertEqual(reply.extra?.toolEvents?.count, 5, "an event that doesn't decode is dropped, not the page")
        XCTAssertEqual(reply.extra?.usage?.where, "Network GPU · qwen3.5:9b")
        XCTAssertEqual(reply.extra?.web?.sources.first?.url, "https://example.com/a")

        let steps = SyncToolEvent.steps(reply.extra?.toolEvents ?? [])
        XCTAssertEqual(steps, [
            ToolActivityStep(tool: "read_file", detail: "src/x.ts", failed: false),
            ToolActivityStep(tool: "run_shell", detail: "npm test", failed: true),
            ToolActivityStep(tool: "edit", detail: "src/x.ts", failed: false),
        ])

        let m = try XCTUnwrap(ConversationSyncLogic.fromSync(reply))
        XCTAssertEqual(m.id, "m-asst-0002")
        XCTAssertEqual(m.inProgress, true)
        XCTAssertEqual(m.footer, "0.42 cSats · Network GPU · qwen3.5:9b")
        XCTAssertEqual(m.webNote, "Web search needs cSats")
        XCTAssertEqual(m.webSources?.count, 1)
        XCTAssertEqual(m.updatedAtMs, 4000)
    }

    func testOldMessageWithoutUpdatedTimeAndOddExtra() throws {
        let json = #"{"messageId":"m-00000001","role":"assistant","content":"hi","createdAtMs":7,"extra":{"toolEvents":"nope","usage":5}}"#
        let m = try JSONDecoder().decode(SyncMessage.self, from: Data(json.utf8))
        XCTAssertEqual(m.updatedAtMs, 7)
        XCTAssertNil(m.extra?.toolEvents)
        XCTAssertNil(m.extra?.usage)
    }

    func testPushBodyMatchesThePortalSchema() throws {
        var m = ChatMessage(id: "m-00000001", role: .assistant, content: "Answer", timestamp: Date(timeIntervalSince1970: 2))
        m.footer = "2 cSats · network"
        m.webNote = "Web search needs cSats"
        let body = SyncPushBody(source: "chat", title: "Hello", createdAtMs: 1000, messages: [ConversationSyncLogic.toSync(m)])
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: Any])
        XCTAssertEqual(obj["source"] as? String, "chat")
        let msg = try XCTUnwrap((obj["messages"] as? [[String: Any]])?.first)
        XCTAssertEqual(Set(msg.keys), ["messageId", "role", "content", "createdAtMs", "updatedAtMs", "extra"])
        XCTAssertEqual(msg["createdAtMs"] as? Int, 2000)
        // Only keys the desktop sends back unchanged (else it pushes the message back).
        XCTAssertEqual(msg["extra"] as? [String: String], ["notice": "Web search needs cSats"])

        let plain = ConversationSyncLogic.toSync(ChatMessage(id: "m-00000002", role: .user, content: "Q", timestamp: Date(timeIntervalSince1970: 1)))
        let plainObj = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(plain)) as? [String: Any])
        XCTAssertNil(plainObj["extra"])
        XCTAssertNil(plainObj["inProgress"])
    }

    // MARK: - Which chats and messages go up

    private func chat(_ id: String = "c-00000001", messages: [(String, ChatMessage.Role, String, Double)]) -> Conversation {
        Conversation(id: id, title: "T", source: .chat, createdAt: Date(timeIntervalSince1970: 0), updatedAt: Date(timeIntervalSince1970: 0),
                     messages: messages.map { ChatMessage(id: $0.0, role: $0.1, content: $0.2, timestamp: Date(timeIntervalSince1970: $0.3)) })
    }

    func testSyncableChats() {
        var c = chat(messages: [("m-00000001", .user, "hi", 1)])
        XCTAssertTrue(ConversationSyncLogic.syncable(c))
        c.portalConversationId = "other-web-chat"
        XCTAssertFalse(ConversationSyncLogic.syncable(c), "a chat run on a separate web conversation is already on the portal")
        c.portalConversationId = c.id
        XCTAssertTrue(ConversationSyncLogic.syncable(c))
        XCTAssertFalse(ConversationSyncLogic.syncable(chat(messages: [])))
        var code = chat(messages: [("m-00000001", .user, "hi", 1)])
        code = Conversation(id: code.id, title: "T", source: .editor, createdAt: code.createdAt, updatedAt: code.updatedAt, messages: code.messages)
        XCTAssertFalse(ConversationSyncLogic.syncable(code), "Code chats aren't sent from the phone")
        XCTAssertFalse(ConversationSyncLogic.validId("short"))
        XCTAssertFalse(ConversationSyncLogic.validId("has space-123"))
        XCTAssertTrue(ConversationSyncLogic.validId(UUID().uuidString))
    }

    func testChangesToPushSkipsWhatThePortalHasAndFailedReplies() {
        var c = chat(messages: [("m-00000001", .user, "hi", 1), ("m-00000002", .assistant, "yo", 2), ("m-00000003", .user, "again", 3)])
        c.title = "Greetings"
        c.messages.append(ChatMessage(role: .assistant, content: "", failure: ChatFailureInfo(message: "Not enough cSats", retryText: "again")))
        var rec = ConversationSyncRecord(conversationId: c.id, userId: user)
        rec.synced = ["m-00000001": 1000, "m-00000002": 1000]
        let changes = ConversationSyncLogic.changesToPush(c, record: rec)
        XCTAssertEqual(changes.messages.map(\.messageId), ["m-00000002", "m-00000003"], "m2 changed after the portal's copy; the failure stays here")
        XCTAssertEqual(changes.title, "Greetings")

        rec.synced["m-00000002"] = 2000
        rec.title = "Greetings"
        let next = ConversationSyncLogic.changesToPush(c, record: rec, excluding: ["m-00000003"])
        XCTAssertTrue(next.messages.isEmpty)
        XCTAssertNil(next.title)
    }

    func testRecordPushAndBatches() {
        let msgs = (0..<120).map { SyncMessage(messageId: "m-\(1000 + $0)", role: "user", content: "x", createdAtMs: Int64($0), updatedAtMs: Int64($0)) }
        XCTAssertEqual(ConversationSyncLogic.batches(msgs).map(\.count), [50, 50, 20])
        let big = (0..<3).map { SyncMessage(messageId: "m-\(2000 + $0)", role: "user", content: String(repeating: "a", count: 700_000), createdAtMs: 0, updatedAtMs: 0) }
        XCTAssertEqual(ConversationSyncLogic.batches(big).map(\.count), [2, 1])

        var rec = ConversationSyncRecord(conversationId: "c-00000001", userId: user)
        rec.serverUpdatedAtMs = 10
        rec.fetchedUpdatedAtMs = 10
        let sent = Array(msgs.prefix(3))
        ConversationSyncLogic.recordPush(&rec, sent: sent, response: SyncPushResponse(applied: ["m-1000"], skipped: ["m-1001"], updatedAtMs: 99), title: "T")
        XCTAssertEqual(rec.synced, ["m-1000": 0, "m-1001": 1])
        XCTAssertEqual(rec.title, "T")
        XCTAssertEqual(rec.serverUpdatedAtMs, 99)
        XCTAssertFalse(rec.needsFetch, "this phone's own push doesn't call for a fetch")
    }

    // MARK: - Merge

    private func head(_ id: String = "c-00000001", title: String = "From the Mac", source: String? = "chat", updated: Int64 = 9000) -> SyncPulledHead {
        SyncPulledHead(conversationId: id, title: title, source: source, createdAtMs: 0, updatedAtMs: updated, meta: nil)
    }

    private func sm(_ id: String, _ role: String, _ text: String, created: Int64, updated: Int64? = nil) -> SyncMessage {
        SyncMessage(messageId: id, role: role, content: text, createdAtMs: created, updatedAtMs: updated ?? created)
    }

    func testMergeNewChatFromThePortal() {
        let r = ConversationSyncLogic.merge(local: nil, head: SyncPulledHead(conversationId: "c-00000009", title: "Code", source: "editor", createdAtMs: 1, updatedAtMs: 5, meta: SyncMeta(projectRoot: "/p/app")),
                                            messages: [sm("m-00000001", "user", "hi", created: 1), sm("m-00000002", "assistant", "yo", created: 2, updated: 3)],
                                            record: ConversationSyncRecord(conversationId: "c-00000009", userId: user), adoptIds: false)
        XCTAssertEqual(r.conversation.source, .editor)
        XCTAssertEqual(r.conversation.synced, true)
        XCTAssertEqual(r.conversation.projectRoot, "/p/app")
        XCTAssertEqual(r.conversation.messages.map(\.id), ["m-00000001", "m-00000002"])
        XCTAssertEqual(r.record.synced, ["m-00000001": 1, "m-00000002": 3])
        XCTAssertFalse(r.record.needsFetch)
        XCTAssertTrue(ConversationSyncLogic.changesToPush(r.conversation, record: r.record).messages.isEmpty, "a pulled chat isn't pushed back")
    }

    func testMergeLastWriterWinsPerMessage() {
        var local = chat(messages: [("m-00000001", .user, "hi", 1), ("m-00000002", .assistant, "old reply", 2), ("m-00000004", .user, "only here", 5)])
        local.messages[1].footer = "local footer"
        var rec = ConversationSyncRecord(conversationId: local.id, userId: user)
        rec.synced = ["m-00000001": 1000, "m-00000002": 2000]
        rec.title = "T"
        let server = [
            sm("m-00000001", "user", "hi", created: 1000),
            sm("m-00000002", "assistant", "new reply", created: 2000, updated: 3000),   // newer on the portal
            sm("m-00000003", "user", "from the Mac", created: 4000),                  // only on the portal
        ]
        let r = ConversationSyncLogic.merge(local: local, head: head(), messages: server, record: rec, adoptIds: false)
        XCTAssertTrue(r.changed)
        XCTAssertEqual(r.conversation.messages.map(\.id), ["m-00000001", "m-00000002", "m-00000003", "m-00000004"], "in time order")
        XCTAssertEqual(r.conversation.messages[1].content, "new reply")
        XCTAssertEqual(r.conversation.messages[1].footer, "local footer", "what only this phone shows is kept")
        XCTAssertEqual(r.conversation.title, "From the Mac", "not renamed here, so the portal's title")
        XCTAssertEqual(ConversationSyncLogic.changesToPush(r.conversation, record: r.record).messages.map(\.messageId), ["m-00000004"])
    }

    func testMergeKeepsTheNewerLocalWrite() {
        var local = chat(messages: [("m-00000001", .assistant, "edited here", 1)])
        local.messages[0].updatedAtMs = 8000
        local.title = "Renamed here"
        var rec = ConversationSyncRecord(conversationId: local.id, userId: user)
        rec.synced = ["m-00000001": 1000]
        rec.title = "T"
        let r = ConversationSyncLogic.merge(local: local, head: head(), messages: [sm("m-00000001", "assistant", "portal copy", created: 1000, updated: 5000)], record: rec, adoptIds: false)
        XCTAssertEqual(r.conversation.messages[0].content, "edited here")
        XCTAssertEqual(r.conversation.title, "Renamed here")
        XCTAssertEqual(ConversationSyncLogic.changesToPush(r.conversation, record: r.record).messages.map(\.messageId), ["m-00000001"], "the newer write goes up next")
    }

    func testMergeAdoptsThePortalsIdsForATurnItWrote() {
        var local = chat(messages: [("m-00000001", .user, "earlier", 1), ("local-user-1", .user, "What is 2+2?", 10), ("local-asst-1", .assistant, "4", 11)])
        local.portalConversationId = local.id
        local.messages[2].footer = "1 cSat · network"
        var rec = ConversationSyncRecord(conversationId: local.id, userId: user)
        rec.synced = ["m-00000001": 1000]
        let server = [
            sm("m-00000001", "user", "earlier", created: 1000),
            sm("srv-user-0001", "user", "What is 2+2?", created: 10_500),
            sm("srv-asst-0001", "assistant", "4\n\nSources:\n1. example.com", created: 11_500),
        ]
        let r = ConversationSyncLogic.merge(local: local, head: head(), messages: server, record: rec, adoptIds: true)
        XCTAssertEqual(r.conversation.messages.map(\.id), ["m-00000001", "srv-user-0001", "srv-asst-0001"], "no copies of the turn")
        XCTAssertEqual(r.conversation.messages[2].content, "4", "this phone's text, without the portal's sources list")
        XCTAssertEqual(r.conversation.messages[2].footer, "1 cSat · network")
        XCTAssertTrue(ConversationSyncLogic.changesToPush(r.conversation, record: r.record).messages.isEmpty, "the turn isn't sent again")

        let noAdopt = ConversationSyncLogic.merge(local: local, head: head(), messages: server, record: rec, adoptIds: false)
        XCTAssertEqual(noAdopt.conversation.messages.count, 5, "without adopting, the portal's copies are added")
    }

    func testIndexListsDesktopChatsAndSkipsWebChatsAndOtherAccounts() throws {
        let h = SyncHead(conversationId: "c-00000007", title: "Refactor", source: "editor", createdAtMs: 1, updatedAtMs: 7200)
        let stub = try XCTUnwrap(ConversationSyncLogic.applyIndex(h, local: nil, record: nil, userId: user))
        XCTAssertEqual(stub.conversation.source, .editor)
        XCTAssertEqual(stub.conversation.synced, true)
        XCTAssertTrue(stub.conversation.messages.isEmpty)
        XCTAssertTrue(stub.record.needsFetch, "messages come when it opens")
        XCTAssertEqual(stub.conversation.updatedAt, Date(timeIntervalSince1970: 7.2), "listed under the portal's date")

        XCTAssertNil(ConversationSyncLogic.applyIndex(SyncHead(conversationId: "web-0000001", title: "w", source: nil, createdAtMs: 1, updatedAtMs: 1), local: nil, record: nil, userId: user))
        let other = ConversationSyncRecord(conversationId: "c-00000007", userId: "user-b")
        XCTAssertNil(ConversationSyncLogic.applyIndex(h, local: nil, record: other, userId: user))
    }

    func testVisibilityNeverMixesAccounts() {
        let mineChat = chat("c-00000001", messages: [])
        let theirs = chat("c-00000002", messages: [])
        let unclaimed = chat("c-00000003", messages: [])
        var code = Conversation(id: "c-00000004", title: "Code", source: .editor, createdAt: Date(), updatedAt: Date(), messages: [])
        code.synced = true
        let owners = ["c-00000001": "user-a", "c-00000002": "user-b", "c-00000004": "user-a"]
        XCTAssertEqual(ConversationSyncLogic.visible([mineChat, theirs, unclaimed, code], owners: owners, userId: "user-a").map(\.id), ["c-00000001", "c-00000003", "c-00000004"])
        XCTAssertEqual(ConversationSyncLogic.visible([mineChat, theirs, unclaimed, code], owners: owners, userId: "user-b").map(\.id), ["c-00000002", "c-00000003"])
        XCTAssertEqual(ConversationSyncLogic.visible([mineChat, theirs, unclaimed, code], owners: owners, userId: nil).map(\.id), ["c-00000003"], "signed out: only chats no account claimed")
    }

    func testDeletedElsewhere() {
        let gone = chat("c-00000001", messages: [("m-00000001", .user, "hi", 1)])
        let goneButUnsent = chat("c-00000002", messages: [("m-00000001", .user, "hi", 1), ("m-00000002", .user, "new", 2)])
        let stillThere = chat("c-00000003", messages: [])
        let neverPushed = chat("c-00000004", messages: [("m-00000009", .user, "hi", 1)])
        let queued = chat("c-00000005", messages: [])
        var recs: [String: ConversationSyncRecord] = [:]
        for id in ["c-00000001", "c-00000002", "c-00000003", "c-00000005"] {
            var r = ConversationSyncRecord(conversationId: id, userId: user)
            r.synced = ["m-00000001": 1000]
            recs[id] = r
        }
        recs["c-00000004"] = ConversationSyncRecord(conversationId: "c-00000004", userId: user)
        let idx = SyncIndexResponse(conversations: [SyncHead(conversationId: "c-00000003", title: "", source: "chat", createdAtMs: 0, updatedAtMs: 0)], complete: true)
        let all = [gone, goneButUnsent, stillThere, neverPushed, queued]
        XCTAssertEqual(ConversationSyncLogic.deletedElsewhere(local: all, records: recs, index: idx, userId: user, pending: ["c-00000005"]), ["c-00000001"])
        XCTAssertEqual(ConversationSyncLogic.deletedElsewhere(local: all, records: recs, index: SyncIndexResponse(conversations: [], complete: false), userId: user, pending: []), [], "an incomplete index deletes nothing")
        XCTAssertEqual(ConversationSyncLogic.deletedElsewhere(local: all, records: recs, index: idx, userId: "user-b", pending: []), [], "another account's chats are never touched")
    }

    func testRetryDelays() {
        XCTAssertEqual((0..<5).map(ConversationSyncLogic.retryDelay), [5, 15, 60, 300, 300])
    }

    // MARK: - Drawer

    @MainActor
    func testDrawerMarksDesktopCodeChats() {
        var code = Conversation(id: "c-00000004", title: "Refactor auth", source: .editor, createdAt: Date(), updatedAt: Date(), messages: [])
        code.synced = true
        code.projectRoot = "/Users/me/Edgecoder"
        let row = ChatDrawerSource.row(code)
        XCTAssertEqual(row.marker, "laptopcomputer")
        XCTAssertEqual(row.subtitle, "Edgecoder", "the project folder until its messages are fetched")
        XCTAssertNil(ChatDrawerSource.row(chat(messages: [])).marker)
    }
}
