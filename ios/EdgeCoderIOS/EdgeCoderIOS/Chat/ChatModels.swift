import Foundation

// MARK: - Chat Message

struct ChatMessage: Codable, Identifiable, Equatable {
    let id: String
    let role: Role
    let content: String
    let timestamp: Date
    /// The line under a finished reply: cSats spent and where it ran ("3.4 cSats · Network · best fit").
    var footer: String?
    /// A reply that could not run: the shared failure line and what to do (Buy cSats, Retry).
    var failure: ChatFailureInfo?
    /// The reply has text but stopped mid-sentence ("Reply may be cut short").
    var cutShort: Bool?
    /// Web answers: the numbered sources it cites (links under the reply).
    var webSources: [PortalWebSource]?
    /// Web answers: "2 searches · 1 page · 1.2 cSats".
    var webFooter: String?
    /// "Web search needs cSats" (once per chat) when the reply answered without the web.
    var webNote: String?
    /// Chat sync: when it last changed (ms), when a pull or an edit set it; else its timestamp.
    var updatedAtMs: Int64?
    /// Synced from the desktop while its turn was still running there.
    var inProgress: Bool?
    /// Synced from the desktop: the reply's tool calls (shown collapsed).
    var toolEvents: [SyncToolEvent]?

    enum Role: String, Codable {
        case user
        case assistant
        case system
    }

    init(role: Role, content: String, footer: String? = nil, failure: ChatFailureInfo? = nil, cutShort: Bool? = nil) {
        self.id = UUID().uuidString
        self.role = role
        self.content = content
        self.timestamp = Date()
        self.footer = footer
        self.failure = failure
        self.cutShort = cutShort
    }

    /// A message with a given id and time (one pulled from your account).
    init(id: String, role: Role, content: String, timestamp: Date) {
        self.id = id
        self.role = role
        self.content = content
        self.timestamp = timestamp
    }

    /// The same message under another id (the portal's, for a turn it wrote itself).
    func withId(_ newId: String) -> ChatMessage {
        var m = ChatMessage(id: newId, role: role, content: content, timestamp: timestamp)
        m.footer = footer
        m.failure = failure
        m.cutShort = cutShort
        m.webSources = webSources
        m.webFooter = webFooter
        m.webNote = webNote
        m.updatedAtMs = updatedAtMs
        m.inProgress = inProgress
        m.toolEvents = toolEvents
        return m
    }

    /// A newer copy from the portal, keeping what only this phone shows (its footer and sources).
    func keepingLocalNotes(of local: ChatMessage) -> ChatMessage {
        var m = self
        if m.footer == nil { m.footer = local.footer }
        if m.webSources == nil { m.webSources = local.webSources }
        if m.webFooter == nil { m.webFooter = local.webFooter }
        if m.webNote == nil { m.webNote = local.webNote }
        return m
    }
}

/// A failed reply as the web chat shows it (src/portal/pages/chat.ts showChatFailure).
struct ChatFailureInfo: Codable, Equatable {
    let kind: ChatFailureKind
    let headline: String
    let detail: String
    /// The message to send again from Retry.
    let retryText: String?

    init(message: String?, code: String? = nil, httpStatus: Int? = nil, retryText: String?) {
        let kind = ChatFailures.kind(message: message, code: code, httpStatus: httpStatus)
        self.kind = kind
        self.headline = ChatFailures.headline(kind: kind, message: message)
        let detail = ChatFailures.detail(kind: kind, message: message)
        self.detail = kind == .other ? "" : detail
        self.retryText = retryText
    }

    var offersBuy: Bool { ChatFailures.offersBuy(kind) }
}

// MARK: - Conversation

struct Conversation: Codable, Identifiable, Equatable {
    let id: String
    var title: String
    var messages: [ChatMessage]
    let source: Source
    let createdAt: Date
    var updatedAt: Date
    var selectedModel: String?
    /// The portal conversation this chat continues (web chat API), created on the first network message.
    var portalConversationId: String?
    /// The Web menu's choice for this chat: "auto", "off", or nil for the Settings default.
    var webMode: String?
    /// The `webOff` reasons already noted under a reply in this chat (each is noted once).
    var webNotedReasons: [String]?
    /// Listed from your account (chat sync): a chat from the desktop or one this phone pushed.
    var synced: Bool?
    /// A desktop chat's project folder (its Code view works there).
    var projectRoot: String?
    /// Archived here or in another app (the web's and the Mac's Archive): listed under "Archived chats".
    var archived: Bool?
    /// Made on the web (or on a Mac through the web chat) and pulled from your account.
    var fromWeb: Bool?

    enum Source: String, Codable {
        case chat
        case editor
    }

    init(source: Source) {
        self.id = UUID().uuidString
        self.title = "New Chat"
        self.messages = []
        self.source = source
        self.createdAt = Date()
        self.updatedAt = Date()
    }

    /// A chat pulled from your account.
    init(id: String, title: String, source: Source, createdAt: Date, updatedAt: Date, messages: [ChatMessage]) {
        self.id = id
        self.title = title
        self.messages = messages
        self.source = source
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    mutating func addMessage(role: ChatMessage.Role, content: String, footer: String? = nil, failure: ChatFailureInfo? = nil, cutShort: Bool? = nil) {
        let msg = ChatMessage(role: role, content: content, footer: footer, failure: failure, cutShort: cutShort)
        messages.append(msg)
        updatedAt = Date()
        // Auto-title from first user message
        if title == "New Chat", role == .user {
            // What you typed (else the first attached file's name), not the files' text.
            let shown = ChatAttachmentFormat.split(content)
            let text = shown.text.isEmpty ? (shown.files.first ?? content) : shown.text
            let trimmed = text.prefix(60)
            title = trimmed.count < text.count ? "\(trimmed)..." : String(trimmed)
        }
    }
}

// MARK: - Route Decision

enum RouteDecision: String, Codable {
    case local = "local"
    case blePeer = "ble-peer"
    case swarm = "swarm"
    case offlineStub = "offline-stub"
}

struct ChatRouteResult {
    let route: RouteDecision
    let text: String
    let model: String
    let latencyMs: Int
    let creditsSpent: Int?
    let swarmTaskId: String?
    /// Where it ran, when the route's own label isn't enough ("Over Bluetooth: Cody's Mac").
    var routeLabel: String? = nil
}

// MARK: - Stream Progress

struct StreamProgress {
    var tokenCount: Int = 0
    var elapsedMs: Int = 0
    var route: RouteDecision?
    var routeLabel: String = ""
    var model: String = ""
    var creditsSpent: Double?
    /// The web tool's running total while the reply works ("1 search · 0.5 cSats").
    var webLine: String?

    var routeIcon: String {
        switch route {
        case .local: return "bolt.fill"
        case .blePeer: return "antenna.radiowaves.left.and.right"
        case .swarm: return "globe"
        case .offlineStub: return "moon.zzz"
        case .none: return "bolt.fill"
        }
    }

    static let verbs = [
        "Thinking", "Pondering", "Crafting", "Computing",
        "Reasoning", "Weaving", "Assembling", "Conjuring",
        "Brewing", "Forging",
    ]

    static func randomVerb() -> String {
        verbs.randomElement() ?? "Thinking"
    }
}

/// A reply split into text and fenced code blocks. Parsed once per text: every redraw of a
/// conversation (a poll, a streamed token) asks again for every message on screen, so the regex
/// is compiled once and results are kept by content.
enum MessageSegments {
    enum Segment: Equatable {
        case text(String)
        case code(String, String) // code, language
    }

    private static let regex = try? NSRegularExpression(pattern: "```(\\w*)\\n([\\s\\S]*?)```")
    private final class Box { let segments: [Segment]; init(_ s: [Segment]) { segments = s } }
    nonisolated(unsafe) private static let cache: NSCache<NSString, Box> = {
        let c = NSCache<NSString, Box>()
        c.countLimit = 400
        return c
    }()

    static func parse(_ content: String) -> [Segment] {
        // Short text (and a reply still streaming in small steps) isn't worth keeping.
        guard content.count >= 64 else { return compute(content) }
        let key = content as NSString
        if let hit = cache.object(forKey: key) { return hit.segments }
        let out = compute(content)
        cache.setObject(Box(out), forKey: key)
        return out
    }

    static func compute(_ content: String) -> [Segment] {
        guard content.contains("```"), let regex else { return [.text(content)] }
        var segments: [Segment] = []
        let nsContent = content as NSString
        let matches = regex.matches(in: content, range: NSRange(location: 0, length: nsContent.length))
        if matches.isEmpty { return [.text(content)] }
        var lastEnd = 0
        for match in matches {
            let matchRange = match.range
            if matchRange.location > lastEnd {
                let textBefore = nsContent.substring(with: NSRange(location: lastEnd, length: matchRange.location - lastEnd))
                let trimmed = textBefore.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { segments.append(.text(trimmed)) }
            }
            let lang = match.numberOfRanges > 1 ? nsContent.substring(with: match.range(at: 1)) : ""
            let code = match.numberOfRanges > 2 ? nsContent.substring(with: match.range(at: 2)).trimmingCharacters(in: .newlines) : ""
            segments.append(.code(code, lang))
            lastEnd = matchRange.location + matchRange.length
        }
        if lastEnd < nsContent.length {
            let remaining = nsContent.substring(from: lastEnd).trimmingCharacters(in: .whitespacesAndNewlines)
            if !remaining.isEmpty { segments.append(.text(remaining)) }
        }
        return segments
    }
}
