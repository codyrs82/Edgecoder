import Foundation

/// Sharing a file to EdgeCoder from another app (the "EdgeCoder" share extension, EdgeCoderShare/).
///
/// The extension does no network work and holds no sign-in: it lists your recent chats from a
/// snapshot the app keeps in the App Group container (`recent-chats.json`, written whenever the chat
/// list changes), copies the shared files into `ShareInbox/<id>/` with a `manifest.json` (the chosen
/// chat or a new one, and your note), and asks iOS to open the app. The app (also on its next
/// foreground, if it wasn't opened) takes the oldest waiting share, opens that chat and puts the
/// files on its composer ready to send: you review and tap send.
///
/// Compiled into the app, the extension and the unit tests.
enum ShareHandoff {
    static let appGroup = "group.io.edgecoder.ios"
    static let openURL = URL(string: "edgecoder://share")!
    static let manifestVersion = 1
    static let maxFiles = 10
    static let maxRecentChats = 30
    /// A share nobody picked up in this long is dropped.
    static let maxAgeMs: Int64 = 7 * 24 * 60 * 60 * 1000

    // MARK: - Payloads

    /// One chat in the extension's list.
    struct ChatSummary: Codable, Equatable {
        let id: String
        let title: String
        let updatedAtMs: Int64
        /// On your account (synced) rather than only on this iPhone.
        var synced: Bool? = nil
    }

    struct RecentChats: Codable, Equatable {
        var version = 1
        /// The account the list belongs to (nil when signed out).
        var userId: String?
        var chats: [ChatSummary]
    }

    struct File: Codable, Equatable {
        /// The file's name in the share's folder (one path component).
        let path: String
        /// The name shown and sent (the original file name).
        let name: String
        var typeIdentifier: String?
    }

    struct Manifest: Codable, Equatable {
        var version: Int
        let id: String
        let createdAtMs: Int64
        /// The chat to add the files to; nil for a new chat.
        let chatId: String?
        /// The note typed in the share sheet (and shared text or links), put in the message box.
        let note: String
        let files: [File]
    }

    // MARK: - Encoding

    static func encode<T: Encodable>(_ value: T) throws -> Data {
        let e = JSONEncoder()
        e.outputFormatting = [.sortedKeys]
        return try e.encode(value)
    }

    /// A manifest, or nil when it is malformed, from a newer app, or names a path outside its folder.
    static func parseManifest(_ data: Data) -> Manifest? {
        guard var m = try? JSONDecoder().decode(Manifest.self, from: data) else { return nil }
        guard m.version >= 1, m.version <= manifestVersion, validId(m.id) else { return nil }
        if let c = m.chatId, !validId(c) { return nil }
        guard m.files.count <= maxFiles, m.files.allSatisfy({ safeComponent($0.path) }) else { return nil }
        guard !m.files.isEmpty || !m.note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        m.version = manifestVersion
        return m
    }

    static func parseRecentChats(_ data: Data) -> RecentChats? {
        guard let r = try? JSONDecoder().decode(RecentChats.self, from: data), r.version == 1 else { return nil }
        return RecentChats(userId: r.userId, chats: Array(r.chats.filter { validId($0.id) }.prefix(maxRecentChats)))
    }

    /// Chat and share ids: letters, digits, "-" and "_" (UUIDs, the portal's ids).
    static func validId(_ s: String) -> Bool {
        !s.isEmpty && s.count <= 128 && s.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) && $0.isASCII || $0 == "-" || $0 == "_" }
    }

    /// One path component, nothing that climbs out of the share's folder.
    static func safeComponent(_ s: String) -> Bool {
        !s.isEmpty && s != "." && s != ".." && !s.contains("/") && !s.contains("\\") && !s.contains("\0") && s.count <= 255
    }

    /// A file name safe to write (keeps the extension), unique within `taken`.
    static func storedName(for name: String, taken: Set<String>) -> String {
        var base = name.replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "\\", with: "_").replacingOccurrences(of: "\0", with: "")
        base = base.trimmingCharacters(in: .whitespacesAndNewlines)
        if base.isEmpty || base == "." || base == ".." { base = "file" }
        if base.count > 200 { base = String(base.suffix(200)) }
        if base.hasPrefix(".") { base = "_" + base }
        var candidate = base
        var n = 2
        while taken.contains(candidate) {
            let ns = base as NSString
            let ext = ns.pathExtension
            let stem = ns.deletingPathExtension
            candidate = ext.isEmpty ? "\(stem) \(n)" : "\(stem) \(n).\(ext)"
            n += 1
        }
        return candidate
    }

    /// The chats the extension lists: newest first, at most `maxRecentChats`.
    static func recentChats(_ chats: [ChatSummary], userId: String?) -> RecentChats {
        RecentChats(userId: userId, chats: Array(chats.filter { validId($0.id) }.sorted { $0.updatedAtMs > $1.updatedAtMs }.prefix(maxRecentChats)))
    }

    /// The note and the shared text and links, as one message-box text.
    static func noteText(note: String, sharedText: [String]) -> String {
        ([note] + sharedText).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    // MARK: - Waking the app

    /// Posted by the extension once a share is written, so an app already on screen (iPad split
    /// view) takes it at once; otherwise the app takes it on its next foreground.
    static let waitingNotification = "io.edgecoder.ios.share-waiting"

    static func postWaiting() {
        CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(), CFNotificationName(waitingNotification as CFString), nil, nil, true)
    }

    @MainActor private static var onWaiting: (@MainActor () -> Void)?

    /// Calls `handler` on the main actor whenever the extension posts `waitingNotification` (one
    /// handler per process: the app's ShareInbox).
    @MainActor static func observeWaiting(_ handler: @escaping @MainActor () -> Void) {
        let first = onWaiting == nil
        onWaiting = handler
        guard first else { return }
        CFNotificationCenterAddObserver(CFNotificationCenterGetDarwinNotifyCenter(), nil, { _, _, _, _, _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { ShareHandoff.onWaiting?() } }
        }, waitingNotification as CFString, nil, .deliverImmediately)
    }

    // MARK: - Container

    static var containerURL: URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup)
    }

    static func inboxURL(in root: URL) -> URL { root.appendingPathComponent("ShareInbox", isDirectory: true) }
    static func recentChatsURL(in root: URL) -> URL { root.appendingPathComponent("recent-chats.json") }

    static func writeRecentChats(_ r: RecentChats, root: URL) {
        guard let data = try? encode(r) else { return }
        try? data.write(to: recentChatsURL(in: root), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    static func readRecentChats(root: URL) -> RecentChats? {
        (try? Data(contentsOf: recentChatsURL(in: root))).flatMap(parseRecentChats)
    }

    /// The waiting shares, oldest first; malformed or expired ones are removed.
    static func pending(root: URL, nowMs: Int64) -> [(manifest: Manifest, folder: URL)] {
        let fm = FileManager.default
        let inbox = inboxURL(in: root)
        guard let dirs = try? fm.contentsOfDirectory(at: inbox, includingPropertiesForKeys: nil) else { return [] }
        var out: [(Manifest, URL)] = []
        for dir in dirs {
            guard let data = try? Data(contentsOf: dir.appendingPathComponent("manifest.json")),
                  let m = parseManifest(data), m.id == dir.lastPathComponent,
                  nowMs - m.createdAtMs < maxAgeMs else {
                // An unfinished write is left for a minute; anything else unreadable goes.
                let created = (try? dir.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? .distantPast
                if Date().timeIntervalSince(created) > 60 { try? fm.removeItem(at: dir) }
                continue
            }
            out.append((m, dir))
        }
        return out.sorted { $0.0.createdAtMs < $1.0.createdAtMs }
    }
}
