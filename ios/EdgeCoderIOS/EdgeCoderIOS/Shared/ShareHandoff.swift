import Foundation
import Security

/// Sharing a file to EdgeCoder from another app (the "EdgeCoder" share extension, EdgeCoderShare/).
///
/// No App Group: the extension and the app share only a keychain group
/// (`<team>.io.edgecoder.shared`, both targets' entitlements). The app keeps the signed-in account's
/// portal session there (`ShareSession`, written on sign-in and launch, removed on sign-out). With
/// it the extension lists your recent chats from the portal (the same conversations index the
/// drawer uses), reads the shared files on the phone with the composer's own code
/// (ChatAttachmentReader: text, a PDF's text, the text in an image) and posts the result to the
/// portal's share inbox (`POST /portal/api/share-inbox`, src/portal/share-inbox.ts). The app, on
/// launch and foreground, takes the oldest item, opens that chat (or a new one) with the files as
/// composer chips and the note in the message box, and deletes the item: you review and tap send.
///
/// Compiled into the app, the extension and the unit tests.
enum ShareHandoff {
    /// Opening this URL makes the app look for waiting shares at once.
    static let openURL = URL(string: "edgecoder://share")!
    /// Items read from the share sheet (the extension's activation rule allows 10).
    static let maxSharedItems = 10
    static let maxRecentChats = 30
    /// The portal's caps (src/portal/share-inbox.ts): items waiting per account and their lifetime.
    static let maxInboxItems = 20
    static let maxAgeMs: Int64 = 7 * 24 * 60 * 60 * 1000

    // MARK: - Payloads

    /// One chat in the extension's list.
    struct ChatSummary: Codable, Equatable, Identifiable {
        let id: String
        let title: String
        let updatedAtMs: Int64
    }

    /// One file of a share: what the composer's chip holds (ChatAttachment) on the wire.
    struct Attachment: Codable, Equatable {
        let name: String
        let size: Int
        let kind: String
        var text: String?
        /// The chip's short line ("Text from the PDF").
        var note: String?
    }

    /// POST /portal/api/share-inbox.
    struct NewItem: Codable, Equatable {
        /// The chat to add the files to; nil for a new chat.
        let chatId: String?
        /// The note typed in the share sheet, and shared text or links.
        let note: String
        let attachments: [Attachment]
    }

    /// An item of GET /portal/api/share-inbox.
    struct Item: Codable, Equatable {
        let id: String
        let createdAtMs: Int64
        let chatId: String?
        let note: String
        let attachments: [Attachment]
    }

    struct ItemList: Codable, Equatable {
        let items: [Item]
    }

    static func attachment(_ a: ChatAttachment) -> Attachment {
        Attachment(name: a.name, size: a.size, kind: a.kind.rawValue, text: a.text, note: a.detail)
    }

    /// The composer chip for a shared file (nil for a kind this app doesn't know).
    static func chatAttachment(_ a: Attachment) -> ChatAttachment? {
        guard let kind = ChatAttachmentKind(rawValue: a.kind) else { return nil }
        return ChatAttachment(name: a.name, kind: kind, size: a.size, text: a.text, detail: a.note)
    }

    /// The chats the extension lists, from GET /portal/api/conversations/index: the account's chats
    /// (not the desktop's Code chats, nor web chats the app doesn't sync), newest first.
    static func recentChats(indexJSON data: Data) -> [ChatSummary]? {
        struct Head: Decodable { let conversationId: String; let title: String; let source: String?; let updatedAtMs: Int64 }
        struct Index: Decodable { let conversations: [Head] }
        guard let index = try? JSONDecoder().decode(Index.self, from: data) else { return nil }
        return Array(index.conversations
            .filter { $0.source == "chat" && validId($0.conversationId) }
            .sorted { $0.updatedAtMs > $1.updatedAtMs }
            .prefix(maxRecentChats)
            .map { ChatSummary(id: $0.conversationId, title: $0.title, updatedAtMs: $0.updatedAtMs) })
    }

    /// Chat and item ids: letters, digits, "-" and "_" (UUIDs, the portal's ids).
    static func validId(_ s: String) -> Bool {
        !s.isEmpty && s.count <= 128 && s.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) && $0.isASCII || $0 == "-" || $0 == "_" }
    }

    /// The note and the shared text and links, as one message-box text.
    static func noteText(note: String, sharedText: [String]) -> String {
        ([note] + sharedText).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    /// The files that go with `note` in one chat message (ChatAttachmentFormat's 32,000-character
    /// limit and its 5 files), in order; the rest are left out.
    static func fitting(note: String, attachments: [ChatAttachment]) -> (sent: [ChatAttachment], left: [ChatAttachment]) {
        var sent: [ChatAttachment] = []
        var left: [ChatAttachment] = []
        for a in attachments {
            if sent.count < ChatAttachmentFormat.maxAttachments,
               ChatAttachmentFormat.sizeError(ChatAttachmentFormat.compose(typed: note, attachments: sent + [a])) == nil {
                sent.append(a)
            } else {
                left.append(a)
            }
        }
        return (sent, left)
    }

    // MARK: - The portal session

    /// The portal's session cookie (src/portal/portal-utils.ts cookieName: `__Host-` when secure).
    static let sessionCookieNames = ["__Host-edgecoder_portal_session", "edgecoder_portal_session"]

    /// The session token among the portal's cookies (the secure name first; expired ones skipped).
    static func sessionToken(in cookies: [HTTPCookie], now: Date = Date()) -> String? {
        for name in sessionCookieNames {
            if let c = cookies.first(where: { $0.name == name && !$0.value.isEmpty && ($0.expiresDate.map { $0 > now } ?? true) }) {
                return c.value
            }
        }
        return nil
    }

    // MARK: - Waking the app

    /// Posted by the extension once a share is in the inbox, so an app already on screen (iPad split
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
}

/// The signed-in account's portal session, in the keychain group the app and the extension share.
struct ShareSession: Codable, Equatable {
    /// The session token (the portal's session cookie), sent by the extension as a Bearer token.
    let token: String
    let userId: String
    /// The portal it belongs to (AppConfig.portalBaseURL).
    let portal: String

    static let service = "io.edgecoder.share.session"
    static let account = "portal"

    /// `<team>.io.edgecoder.shared` (Info.plist EdgeCoderKeychainGroup, from the entitlements' group).
    static var accessGroup: String {
        let fromPlist = Bundle.main.object(forInfoDictionaryKey: "EdgeCoderKeychainGroup") as? String ?? ""
        return fromPlist.hasSuffix(".io.edgecoder.shared") ? fromPlist : "63CL88WY7G.io.edgecoder.shared"
    }

    private static func query() -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessGroup as String: accessGroup,
        ]
    }

    static func load() -> ShareSession? {
        var q = query()
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return try? JSONDecoder().decode(ShareSession.self, from: data)
    }

    /// Writes (or replaces) the shared session; a no-op when it is already this one.
    @discardableResult
    static func save(_ s: ShareSession) -> Bool {
        if load() == s { return true }
        guard let data = try? JSONEncoder().encode(s) else { return false }
        SecItemDelete(query() as CFDictionary)
        var q = query()
        q[kSecValueData as String] = data
        // Readable while the phone is unlocked after a restart (the share sheet runs then), never
        // restored to another device.
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(q as CFDictionary, nil) == errSecSuccess
    }

    static func clear() {
        SecItemDelete(query() as CFDictionary)
    }
}

/// The share inbox and the chat list on the portal, with the app's cookies or the shared session's
/// Bearer token (the extension).
struct ShareInboxAPI {
    struct HTTPError: Error, Equatable { let status: Int; let code: String? }

    let baseURL: URL
    /// Nil: the app's cookie session (URLSession.shared).
    let bearer: String?
    var session: URLSession = .shared

    init(baseURL: URL, bearer: String? = nil, session: URLSession = .shared) {
        self.baseURL = baseURL
        self.bearer = bearer
        self.session = session
    }

    /// The extension's client: no cookies, the shared session's token.
    init(shared s: ShareSession) {
        let c = URLSessionConfiguration.ephemeral
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        c.timeoutIntervalForRequest = 30
        self.init(baseURL: URL(string: s.portal) ?? URL(string: "https://edgecoder.io")!, bearer: s.token, session: URLSession(configuration: c))
    }

    private func call(_ path: String, method: String = "GET", body: Data? = nil) async throws -> Data {
        var req = URLRequest(url: baseURL.appending(path: path))
        req.httpMethod = method
        req.timeoutInterval = 30
        if let bearer {
            req.httpShouldHandleCookies = false
            req.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        } else {
            req.httpShouldHandleCookies = true
        }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = body
        }
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else { throw HTTPError(status: 0, code: nil) }
        guard (200...299).contains(http.statusCode) else {
            let code = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            throw HTTPError(status: http.statusCode, code: code)
        }
        return data
    }

    func recentChats() async throws -> [ShareHandoff.ChatSummary] {
        let data = try await call("/portal/api/conversations/index")
        guard let chats = ShareHandoff.recentChats(indexJSON: data) else { throw HTTPError(status: 0, code: "bad_answer") }
        return chats
    }

    func post(_ item: ShareHandoff.NewItem) async throws {
        _ = try await call("/portal/api/share-inbox", method: "POST", body: try JSONEncoder().encode(item))
    }

    func list() async throws -> [ShareHandoff.Item] {
        try JSONDecoder().decode(ShareHandoff.ItemList.self, from: await call("/portal/api/share-inbox")).items
    }

    func delete(id: String) async throws {
        _ = try await call("/portal/api/share-inbox/\(id)", method: "DELETE")
    }
}
