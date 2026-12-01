import XCTest

/// The share extension's handoff to the app (ShareHandoff, ShareInbox): the portal share inbox's
/// payloads, the chat list from the conversations index, what fits in one message, the session
/// token the app shares with the extension, and the app's composer draft.
final class ShareHandoffTests: XCTestCase {
    func testAttachmentsRoundTripThroughTheInbox() throws {
        let chip = ChatAttachment(name: "report.pdf", kind: .pdf, size: 11_000, text: "Numbers", detail: "Text from the PDF")
        let wire = ShareHandoff.attachment(chip)
        XCTAssertEqual(wire, .init(name: "report.pdf", size: 11_000, kind: "pdf", text: "Numbers", note: "Text from the PDF"))
        let back = try XCTUnwrap(ShareHandoff.chatAttachment(wire))
        XCTAssertEqual([back.name, back.text, back.detail], [chip.name, chip.text, chip.detail])
        XCTAssertEqual(back.kind, .pdf)
        XCTAssertNil(ShareHandoff.chatAttachment(.init(name: "x", size: 1, kind: "hologram")))
    }

    func testPostBodyIsWhatThePortalTakes() throws {
        let body = ShareHandoff.NewItem(chatId: nil, note: "hi", attachments: [.init(name: "a.txt", size: 2, kind: "text", text: "ab")])
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: Any])
        XCTAssertEqual(json["note"] as? String, "hi")
        XCTAssertEqual((json["attachments"] as? [[String: Any]])?.first?["kind"] as? String, "text")
        // The portal's list answer decodes (chatId null for a new chat).
        let list = Data(#"{"items":[{"id":"6f1c2b4e-1111-4a2b-9c3d-123456789abc","createdAtMs":5,"chatId":null,"note":"n","attachments":[{"name":"a.png","size":3,"kind":"image"}]}]}"#.utf8)
        let items = try JSONDecoder().decode(ShareHandoff.ItemList.self, from: list).items
        XCTAssertEqual(items.first?.chatId, nil)
        XCTAssertEqual(items.first?.attachments.first?.text, nil)
    }

    func testRecentChatsComeFromTheIndex() throws {
        var heads = (0..<40).map { #"{"conversationId":"chat-\#($0)","title":"Chat \#($0)","source":"chat","createdAtMs":1,"updatedAtMs":\#($0)}"# }
        heads.append(#"{"conversationId":"code-1","title":"Code","source":"editor","createdAtMs":1,"updatedAtMs":999}"#)
        heads.append(#"{"conversationId":"web-1","title":"Web","source":null,"createdAtMs":1,"updatedAtMs":998}"#)
        heads.append(#"{"conversationId":"bad id","title":"x","source":"chat","createdAtMs":1,"updatedAtMs":997}"#)
        let data = Data(#"{"conversations":[\#(heads.joined(separator: ","))],"complete":true}"#.utf8)
        let chats = try XCTUnwrap(ShareHandoff.recentChats(indexJSON: data))
        XCTAssertEqual(chats.count, ShareHandoff.maxRecentChats)
        XCTAssertEqual(chats.first, .init(id: "chat-39", title: "Chat 39", updatedAtMs: 39))
        XCTAssertFalse(chats.contains { ["code-1", "web-1", "bad id"].contains($0.id) })
        XCTAssertNil(ShareHandoff.recentChats(indexJSON: Data("nope".utf8)))
    }

    func testOnlyWhatFitsInOneMessageIsSent() {
        let small = (0..<7).map { ChatAttachment(name: "f\($0).txt", kind: .text, size: 1, text: "x") }
        let five = ShareHandoff.fitting(note: "hi", attachments: small)
        XCTAssertEqual(five.sent.count, ChatAttachmentFormat.maxAttachments)
        XCTAssertEqual(five.left.map(\.name), ["f5.txt", "f6.txt"])

        let big = String(repeating: "a", count: 20_000)
        let files = [
            ChatAttachment(name: "a.pdf", kind: .pdf, size: 1, text: big),
            ChatAttachment(name: "b.pdf", kind: .pdf, size: 1, text: big),
            ChatAttachment(name: "c.txt", kind: .text, size: 1, text: "small"),
        ]
        let r = ShareHandoff.fitting(note: "", attachments: files)
        XCTAssertEqual(r.sent.map(\.name), ["a.pdf", "c.txt"])
        XCTAssertEqual(r.left.map(\.name), ["b.pdf"])
        XCTAssertNil(ChatAttachmentFormat.sizeError(ChatAttachmentFormat.compose(typed: "", attachments: r.sent)))
    }

    func testNoteJoinsTypedAndSharedText() {
        XCTAssertEqual(ShareHandoff.noteText(note: " What's this? ", sharedText: ["https://example.com", " "]), "What's this?\n\nhttps://example.com")
        XCTAssertEqual(ShareHandoff.noteText(note: "", sharedText: []), "")
    }

    func testSessionTokenIsThePortalsSessionCookie() throws {
        func cookie(_ name: String, _ value: String, expires: Date? = nil) -> HTTPCookie {
            var p: [HTTPCookiePropertyKey: Any] = [.name: name, .value: value, .domain: "edgecoder.io", .path: "/", .secure: "TRUE"]
            if let expires { p[.expires] = expires }
            return HTTPCookie(properties: p)!
        }
        let now = Date()
        XCTAssertEqual(ShareHandoff.sessionToken(in: [cookie("other", "x"), cookie("__Host-edgecoder_portal_session", "tok")], now: now), "tok")
        XCTAssertEqual(ShareHandoff.sessionToken(in: [cookie("edgecoder_portal_session", "dev")], now: now), "dev")
        XCTAssertEqual(ShareHandoff.sessionToken(in: [cookie("edgecoder_portal_session", "dev"), cookie("__Host-edgecoder_portal_session", "prod")], now: now), "prod")
        XCTAssertNil(ShareHandoff.sessionToken(in: [cookie("__Host-edgecoder_portal_session", "old", expires: now.addingTimeInterval(-60))], now: now))
        XCTAssertNil(ShareHandoff.sessionToken(in: [], now: now))
        // What the keychain keeps round-trips.
        let s = ShareSession(token: "tok", userId: "u1", portal: "https://edgecoder.io")
        XCTAssertEqual(try JSONDecoder().decode(ShareSession.self, from: JSONEncoder().encode(s)), s)
    }

    @MainActor
    func testTheAppPutsAnItemOnTheComposer() {
        let six = (0..<6).map { ShareHandoff.Attachment(name: "f\($0).txt", size: 1, kind: "text", text: "x") }
        let item = ShareHandoff.Item(id: "item-12345678", createdAtMs: 1, chatId: "chat-12345678", note: "Look", attachments: six + [.init(name: "odd", size: 1, kind: "hologram")])
        let d = ShareInbox.draft(item)
        XCTAssertEqual(d.chatId, "chat-12345678")
        XCTAssertEqual(d.note, "Look")
        XCTAssertEqual(d.attachments.count, ChatAttachmentFormat.maxAttachments)
        XCTAssertEqual(d.errors.count, 2)
        XCTAssertNil(ShareInbox.draft(.init(id: "item-2", createdAtMs: 1, chatId: "../x", note: "n", attachments: [])).chatId)
    }
}
