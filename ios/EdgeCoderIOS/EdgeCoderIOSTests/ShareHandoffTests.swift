import XCTest

/// The share extension's handoff to the app (ShareHandoff): manifests, the recent-chats list and
/// the inbox folder.
final class ShareHandoffTests: XCTestCase {
    private func manifest(id: String = "share-1", chatId: String? = "chat-123456", note: String = "", files: [ShareHandoff.File] = [.init(path: "a.pdf", name: "a.pdf")], createdAtMs: Int64 = 1_000) -> ShareHandoff.Manifest {
        ShareHandoff.Manifest(version: 1, id: id, createdAtMs: createdAtMs, chatId: chatId, note: note, files: files)
    }

    func testManifestRoundTrips() throws {
        let m = manifest(note: "Look at this")
        XCTAssertEqual(ShareHandoff.parseManifest(try ShareHandoff.encode(m)), m)
        let newChat = manifest(chatId: nil)
        XCTAssertEqual(ShareHandoff.parseManifest(try ShareHandoff.encode(newChat))?.chatId, nil)
    }

    func testManifestRefusesPathsOutsideItsFolder() throws {
        for bad in ["../x", "a/b", "..", "", "."] {
            XCTAssertNil(ShareHandoff.parseManifest(try ShareHandoff.encode(manifest(files: [.init(path: bad, name: "x")]))), bad)
        }
    }

    func testManifestRefusesBadIdsNewerVersionsAndEmptyShares() throws {
        XCTAssertNil(ShareHandoff.parseManifest(try ShareHandoff.encode(manifest(id: "a/b"))))
        XCTAssertNil(ShareHandoff.parseManifest(try ShareHandoff.encode(manifest(chatId: "x y"))))
        var future = manifest()
        future.version = 99
        XCTAssertNil(ShareHandoff.parseManifest(try ShareHandoff.encode(future)))
        XCTAssertNil(ShareHandoff.parseManifest(try ShareHandoff.encode(manifest(note: "  ", files: []))))
        XCTAssertNotNil(ShareHandoff.parseManifest(try ShareHandoff.encode(manifest(note: "a link", files: []))))
        XCTAssertNil(ShareHandoff.parseManifest(Data("not json".utf8)))
        let tooMany = (0...ShareHandoff.maxFiles).map { ShareHandoff.File(path: "f\($0)", name: "f\($0)") }
        XCTAssertNil(ShareHandoff.parseManifest(try ShareHandoff.encode(manifest(files: tooMany))))
    }

    func testRecentChatsNewestFirstAndCapped() throws {
        let chats = (0..<40).map { ShareHandoff.ChatSummary(id: "chat-\($0)", title: "Chat \($0)", updatedAtMs: Int64($0)) }
        let r = ShareHandoff.recentChats(chats + [.init(id: "bad id", title: "x", updatedAtMs: 999)], userId: "u1")
        XCTAssertEqual(r.chats.count, ShareHandoff.maxRecentChats)
        XCTAssertEqual(r.chats.first?.id, "chat-39")
        XCTAssertEqual(r.userId, "u1")
        XCTAssertEqual(ShareHandoff.parseRecentChats(try ShareHandoff.encode(r)), r)
    }

    func testStoredNamesAreSafeAndUnique() {
        XCTAssertEqual(ShareHandoff.storedName(for: "a.pdf", taken: []), "a.pdf")
        XCTAssertEqual(ShareHandoff.storedName(for: "a.pdf", taken: ["a.pdf"]), "a 2.pdf")
        XCTAssertEqual(ShareHandoff.storedName(for: "a.pdf", taken: ["a.pdf", "a 2.pdf"]), "a 3.pdf")
        XCTAssertEqual(ShareHandoff.storedName(for: "../../etc/passwd", taken: []), "_.._.._etc_passwd")
        XCTAssertEqual(ShareHandoff.storedName(for: "..", taken: []), "file")
        XCTAssertTrue(ShareHandoff.safeComponent(ShareHandoff.storedName(for: "x/../y", taken: [])))
    }

    func testNoteTextJoinsTheNoteAndSharedText() {
        XCTAssertEqual(ShareHandoff.noteText(note: " What's this? ", sharedText: ["https://example.com", " "]), "What's this?\n\nhttps://example.com")
        XCTAssertEqual(ShareHandoff.noteText(note: "", sharedText: []), "")
    }

    func testPendingSharesOldestFirstAndExpired() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let inbox = ShareHandoff.inboxURL(in: root)
        func put(_ m: ShareHandoff.Manifest) throws {
            let dir = inbox.appendingPathComponent(m.id)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try ShareHandoff.encode(m).write(to: dir.appendingPathComponent("manifest.json"))
        }
        let now: Int64 = 10_000_000_000
        try put(manifest(id: "newer", createdAtMs: now - 1_000))
        try put(manifest(id: "older", createdAtMs: now - 5_000))
        try put(manifest(id: "stale", createdAtMs: now - ShareHandoff.maxAgeMs - 1))
        // A folder whose manifest names another id isn't taken.
        let other = inbox.appendingPathComponent("mismatch")
        try FileManager.default.createDirectory(at: other, withIntermediateDirectories: true)
        try ShareHandoff.encode(manifest(id: "elsewhere", createdAtMs: now)).write(to: other.appendingPathComponent("manifest.json"))

        XCTAssertEqual(ShareHandoff.pending(root: root, nowMs: now).map(\.manifest.id), ["older", "newer"])
    }

    func testRecentChatsFileRoundTrips() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let r = ShareHandoff.recentChats([.init(id: "chat-1", title: "Hello", updatedAtMs: 5, synced: true)], userId: nil)
        ShareHandoff.writeRecentChats(r, root: root)
        XCTAssertEqual(ShareHandoff.readRecentChats(root: root), r)
    }
}
