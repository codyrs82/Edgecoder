import XCTest

/// The "(Files used so far …)" note never shows in a Code session's title or line, and Settings'
/// Sync check compares the account's lists with what this app lists.
@MainActor
final class SyncCheckTests: XCTestCase {
    // MARK: - FilesNote

    func testFilesNoteHelper() {
        XCTAssertEqual(FilesNote.strip("Fix the build (Files used so far: a.ts, b.ts)"), "Fix the build")
        XCTAssertEqual(FilesNote.strip("Fix it\n\n(files used so far: a.ts)"), "Fix it")
        XCTAssertEqual(FilesNote.strip("  Plain  "), "Plain")
        XCTAssertEqual(FilesNote.strip("(Files used so far: a.ts)"), "")
        XCTAssertNil(FilesNote.clean("(Files used so far: a.ts)"))
        XCTAssertNil(FilesNote.clean(nil))
        XCTAssertEqual(FilesNote.clean("Done. Files used so far: x"), "Done.")
        XCTAssertEqual(FilesNote.sessionTitle("(Files used so far: a.ts)"), "Untitled session")
        XCTAssertEqual(FilesNote.sessionTitle(""), "Untitled session")
        XCTAssertEqual(FilesNote.sessionTitle(nil), "Untitled session")
        XCTAssertEqual(FilesNote.sessionTitle("Docs pass"), "Docs pass")
        // BotsFormat keeps its API and gives the same answers.
        XCTAssertEqual(BotsFormat.withoutFilesNote("A (Files used so far: b)"), FilesNote.strip("A (Files used so far: b)"))
        XCTAssertEqual(BotsFormat.cleanLine("(Files used so far: b)"), nil)
    }

    func testCodeSessionTitleDropsFilesNote() throws {
        let json = #"""
        {"machines":[{"agentId":"a1","name":"Mac","online":true,"controls":"on","projects":[{"projectId":"p1","name":"Edgecoder"}],
          "sessions":[
            {"sessionId":"s1","projectId":"p1","title":"Fix the login (Files used so far: a.ts, b.ts)","status":"idle","updatedAtMs":2000},
            {"sessionId":"s2","projectId":"p1","title":"(Files used so far: q.ts)","status":"idle","updatedAtMs":1000}
          ]}]}
        """#
        let machines = try JSONDecoder().decode(CodeMachinesResponse.self, from: Data(json.utf8)).machines
        let sessions = machines.flatMap(\.sessions)
        XCTAssertEqual(sessions.map(\.title), ["Fix the login", "Untitled session"])

        let direct = try JSONDecoder().decode(CodeSessionSummary.self, from: Data(#"{"sessionId":"x","title":"Plan (Files used so far: z)"}"#.utf8))
        XCTAssertEqual(direct.title, "Plan")
        XCTAssertEqual(CodeSessionSummary(sessionId: "y", projectId: "p", title: "Hi (Files used so far: z)").title, "Hi")

        let rows = CodeDrawerSource.sections(machines, query: "").flatMap(\.rows)
        XCTAssertEqual(rows.map(\.title), ["Fix the login", "Untitled session"])
        for r in rows {
            XCTAssertFalse(r.title.lowercased().contains("files used so far"))
            XCTAssertFalse((r.subtitle ?? "").lowercased().contains("files used so far"))
        }
    }

    // MARK: - Sync check

    private func item(_ id: String, _ name: String? = nil) -> SyncCheckItem { SyncCheckItem(id: id, name: name ?? id.uppercased()) }

    func testInSync() {
        let lists = SyncCheckLists(bits: [item("b1"), item("b2")], sessions: [item("s1")], chats: [item("c1"), item("c2"), item("c3")])
        let r = SyncCheck.compare(portal: lists, app: SyncCheckLists(bits: lists.bits.reversed(), sessions: lists.sessions, chats: lists.chats.reversed()))
        XCTAssertTrue(r.inSync)
        XCTAssertEqual(r.lines, ["In sync: 2 bits, 3 chats, 1 session"])
    }

    func testMissingEachWay() {
        let portal = SyncCheckLists(bits: [item("b1")], sessions: [item("s1"), item("s2", "Docs pass")], chats: [item("c1", "Foo"), item("c2", "Bar"), item("c3")])
        let app = SyncCheckLists(bits: [item("b1"), item("b9", "Harry")], sessions: [item("s1")], chats: [item("c3")])
        let r = SyncCheck.compare(portal: portal, app: app)
        XCTAssertFalse(r.inSync)
        let bits = r.diffs.first { $0.kind == .bits }!
        XCTAssertEqual(bits.onlyOnPortal, [])
        XCTAssertEqual(bits.onlyHere, [item("b9", "Harry")])
        XCTAssertEqual(r.diffs.first { $0.kind == .chats }!.onlyOnPortal.map(\.id), ["c1", "c2"])
        XCTAssertEqual(r.diffs.first { $0.kind == .sessions }!.onlyOnPortal.map(\.id), ["s2"])
        XCTAssertEqual(r.lines, [
            "1 bit here isn't on your account: Harry",
            "2 chats on your account aren't shown here: Foo, Bar",
            "1 session on your account isn't shown here: Docs pass",
        ])
    }

    func testDuplicatesAndBlankIdsIgnored() {
        let portal = SyncCheckLists(bits: [item("b1"), item("b1"), item(""), item("b2")], sessions: [], chats: [item("c1"), item("c1")])
        let app = SyncCheckLists(bits: [item("b2"), item("b1"), item("b2")], sessions: [], chats: [item("c1")])
        let r = SyncCheck.compare(portal: portal, app: app)
        XCTAssertTrue(r.inSync)
        XCTAssertEqual(r.lines, ["In sync: 2 bits, 1 chat, 0 sessions"])
    }

    func testManyNamesAreShortened() {
        let items = (1...7).map { item("c\($0)", "Chat \($0)") }
        let r = SyncCheck.compare(portal: SyncCheckLists(chats: items), app: SyncCheckLists())
        XCTAssertEqual(r.lines, ["7 chats on your account aren't shown here: Chat 1, Chat 2, Chat 3, Chat 4, Chat 5 and 2 more"])
    }

    func testPortalListsAreTheWebsLists() throws {
        let bots = try JSONDecoder().decode(SyncCheck.PortalBots.self, from: Data(#"{"bots":[{"id":"b1","name":"Rick"},{"id":"b2"}],"desktopBits":[{"id":"b1","name":"Rick"},{"id":"d1","name":"Harry"}]}"#.utf8))
        let code = try JSONDecoder().decode(SyncCheck.PortalCode.self, from: Data(#"{"machines":[{"sessions":[{"sessionId":"s1","title":"A (Files used so far: x)"}]},{"sessions":[{"sessionId":"s2"}]},{}]}"#.utf8))
        let chats = try JSONDecoder().decode(SyncCheck.PortalChats.self, from: Data(#"{"conversations":[{"conversationId":"c1","title":"Foo"},{"conversationId":"c2","title":""}],"complete":true}"#.utf8))
        let lists = SyncCheck.portalLists(bots: bots, code: code, chats: chats)
        XCTAssertEqual(SyncCheck.unique(lists.bits).map(\.id), ["b1", "b2", "d1"])
        XCTAssertEqual(lists.sessions, [item("s1", "A"), item("s2", "Untitled session")])
        XCTAssertEqual(lists.chats, [item("c1", "Foo"), item("c2", "Untitled chat")])
    }

    func testAppChatsSkipEmptyLocalChatsAndUseTheAccountId() {
        let msg = ChatMessage(id: "m1", role: .user, content: "Hi", timestamp: Date(timeIntervalSince1970: 1))
        let t = Date(timeIntervalSince1970: 1)
        let empty = Conversation(id: "local-empty", title: "New Chat", source: .chat, createdAt: t, updatedAt: t, messages: [])
        let local = Conversation(id: "local-1", title: "Question", source: .chat, createdAt: t, updatedAt: t, messages: [msg])
        var web = Conversation(id: "web-1", title: "From web", source: .chat, createdAt: t, updatedAt: t, messages: [])
        web.fromWeb = true
        var legacy = Conversation(id: "old-local", title: "Old", source: .chat, createdAt: t, updatedAt: t, messages: [msg])
        legacy.portalConversationId = "portal-9"
        let items = SyncCheck.appChats([empty, local, web, legacy]) { _ in false }
        XCTAssertEqual(items.map(\.id), ["local-1", "web-1", "portal-9"])
        XCTAssertEqual(SyncCheck.appChats([empty]) { $0 == "local-empty" }.map(\.id), ["local-empty"], "on the account once: listed")
    }
}
