import Foundation

// Chat sync with your account (site-docs/guide/ide-integration.md, "Where chats are kept"): the
// payloads of the portal's sync routes (src/portal/conversation-sync.ts, routes/conversations.ts;
// docs/API.md), shaped like the desktop's (desktop/src/lib/chat-sync.ts).

/// A conversation in GET /portal/api/conversations/index (no messages).
struct SyncHead: Codable, Equatable {
    let conversationId: String
    let title: String
    /// "chat" or "editor" (the desktop's Code view); nil for a chat the web app made.
    let source: String?
    let createdAtMs: Int64
    let updatedAtMs: Int64
    /// Archived in any app (the web's, the Mac's or this one's Archive); nil while in the main list.
    var archivedAtMs: Int64? = nil
}

/// GET /portal/api/conversations/index.
struct SyncIndexResponse: Codable, Equatable {
    let conversations: [SyncHead]
    /// False when the account has more than the index lists (nothing is taken as deleted then).
    let complete: Bool
}

/// The keyset cursor of a pull page: pass it back as `?afterMs=&afterId=`.
struct SyncCursor: Codable, Equatable {
    let createdAtMs: Int64
    let messageId: String
}

/// The conversation's head on a pull page, with its project and mode.
struct SyncPulledHead: Decodable, Equatable {
    let conversationId: String
    var title: String
    let source: String?
    let createdAtMs: Int64
    let updatedAtMs: Int64
    var meta: SyncMeta?
    /// End-to-end encrypted title and meta (docs/chat-e2e.md); `title` is then "Encrypted chat".
    var e2eTitle: ChatE2EEnvelope? = nil
    var e2eMeta: ChatE2EEnvelope? = nil

    enum CodingKeys: String, CodingKey { case conversationId, title, source, createdAtMs, updatedAtMs, meta, e2eTitle, e2eMeta }

    init(conversationId: String, title: String, source: String?, createdAtMs: Int64, updatedAtMs: Int64, meta: SyncMeta?, e2eTitle: ChatE2EEnvelope? = nil, e2eMeta: ChatE2EEnvelope? = nil) {
        self.conversationId = conversationId
        self.title = title
        self.source = source
        self.createdAtMs = createdAtMs
        self.updatedAtMs = updatedAtMs
        self.meta = meta
        self.e2eTitle = e2eTitle
        self.e2eMeta = e2eMeta
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        conversationId = try c.decode(String.self, forKey: .conversationId)
        title = try c.decode(String.self, forKey: .title)
        source = try c.decodeIfPresent(String.self, forKey: .source)
        createdAtMs = try c.decode(Int64.self, forKey: .createdAtMs)
        updatedAtMs = try c.decode(Int64.self, forKey: .updatedAtMs)
        meta = try c.decodeIfPresent(SyncMeta.self, forKey: .meta)
        // A shape this app doesn't know never fails the page.
        e2eTitle = (try? c.decodeIfPresent(ChatE2EEnvelope.self, forKey: .e2eTitle)) ?? nil
        e2eMeta = (try? c.decodeIfPresent(ChatE2EEnvelope.self, forKey: .e2eMeta)) ?? nil
    }
}

/// The chat's project folder and permission mode (desktop chatMeta); anything else is ignored.
struct SyncMeta: Codable, Equatable {
    var projectRoot: String?
    var permissionMode: String?

    init(projectRoot: String? = nil, permissionMode: String? = nil) {
        self.projectRoot = projectRoot
        self.permissionMode = permissionMode
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        projectRoot = try? c.decodeIfPresent(String.self, forKey: .projectRoot)
        permissionMode = try? c.decodeIfPresent(String.self, forKey: .permissionMode)
    }
}

/// GET /portal/api/conversations/:id/sync (one page, oldest first).
struct SyncPullResponse: Decodable, Equatable {
    let conversation: SyncPulledHead
    let messages: [SyncMessage]
    let next: SyncCursor?
}

/// PUT /portal/api/conversations/:id/sync's answer.
struct SyncPushResponse: Decodable, Equatable {
    let applied: [String]
    let skipped: [String]
    let updatedAtMs: Int64
}

/// The PUT body: create the conversation if needed and upsert these messages by id.
struct SyncPushBody: Encodable, Equatable {
    let source: String
    var title: String?
    var createdAtMs: Int64?
    let messages: [SyncMessage]
    /// The title, end-to-end encrypted (docs/chat-e2e.md): sent instead of `title`, never with it.
    var e2eTitle: ChatE2EEnvelope? = nil
}

/// A message as the portal stores it.
struct SyncMessage: Codable, Equatable {
    let messageId: String
    let role: String
    let content: String
    let createdAtMs: Int64
    let updatedAtMs: Int64
    var inProgress: Bool?
    var extra: SyncExtra?
    /// End-to-end encrypted content and extra (docs/chat-e2e.md). Pushed with content "" and no
    /// extra (ChatE2EClient.sealMessage); the portal refuses an envelope beside plaintext.
    var e2e: ChatE2EEnvelope?

    enum CodingKeys: String, CodingKey { case messageId, role, content, createdAtMs, updatedAtMs, inProgress, extra, e2e }

    init(messageId: String, role: String, content: String, createdAtMs: Int64, updatedAtMs: Int64, inProgress: Bool? = nil, extra: SyncExtra? = nil) {
        self.messageId = messageId
        self.role = role
        self.content = content
        self.createdAtMs = createdAtMs
        self.updatedAtMs = updatedAtMs
        self.inProgress = inProgress
        self.extra = extra
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        messageId = try c.decode(String.self, forKey: .messageId)
        role = try c.decode(String.self, forKey: .role)
        content = try c.decode(String.self, forKey: .content)
        createdAtMs = try c.decode(Int64.self, forKey: .createdAtMs)
        updatedAtMs = try c.decodeIfPresent(Int64.self, forKey: .updatedAtMs) ?? createdAtMs
        inProgress = try c.decodeIfPresent(Bool.self, forKey: .inProgress)
        // A shape this app doesn't know never fails the page.
        extra = (try? c.decodeIfPresent(SyncExtra.self, forKey: .extra)) ?? nil
        e2e = (try? c.decodeIfPresent(ChatE2EEnvelope.self, forKey: .e2e)) ?? nil
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(messageId, forKey: .messageId)
        try c.encode(role, forKey: .role)
        try c.encode(content, forKey: .content)
        try c.encode(createdAtMs, forKey: .createdAtMs)
        try c.encode(updatedAtMs, forKey: .updatedAtMs)
        if inProgress == true { try c.encode(true, forKey: .inProgress) }
        if let e2e {
            try c.encode(e2e, forKey: .e2e)
        } else if let extra, !extra.isEmptyForPush {
            try c.encode(extra, forKey: .extra)
        }
    }
}

/// What the desktop keeps beside a message's text (desktop toSyncMessage): tool events, cost and
/// where it ran, web sources, a note. Read leniently; this app sends only `notice` (each other key
/// would have to round-trip through the desktop unchanged, or it pushes the message back).
struct SyncExtra: Codable, Equatable {
    var toolEvents: [SyncToolEvent]?
    var usage: SyncUsage?
    var web: PortalWebUsage?
    var notice: String?
    var plan: Bool?

    enum CodingKeys: String, CodingKey { case toolEvents, usage, web, notice, plan }

    init(toolEvents: [SyncToolEvent]? = nil, usage: SyncUsage? = nil, web: PortalWebUsage? = nil, notice: String? = nil, plan: Bool? = nil) {
        self.toolEvents = toolEvents
        self.usage = usage
        self.web = web
        self.notice = notice
        self.plan = plan
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        if let events = try? c.decodeIfPresent([LenientEvent].self, forKey: .toolEvents) {
            let kept = events.compactMap(\.event)
            toolEvents = kept.isEmpty ? nil : kept
        }
        usage = try? c.decodeIfPresent(SyncUsage.self, forKey: .usage)
        web = try? c.decodeIfPresent(PortalWebUsage.self, forKey: .web)
        notice = try? c.decodeIfPresent(String.self, forKey: .notice)
        plan = try? c.decodeIfPresent(Bool.self, forKey: .plan)
    }

    /// Only `notice` is pushed (see the type's note).
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if let notice, !notice.isEmpty { try c.encode(notice, forKey: .notice) }
    }

    var isEmptyForPush: Bool { (notice ?? "").isEmpty }

    /// One event that didn't decode is dropped, not the whole list.
    private struct LenientEvent: Decodable {
        let event: SyncToolEvent?
        init(from decoder: Decoder) throws { event = try? SyncToolEvent(from: decoder) }
    }
}

/// What a reply cost and where it ran (desktop ReplyUsage).
struct SyncUsage: Codable, Equatable {
    var cSats: Double?
    var `where`: String?
}

/// One of the desktop's tool events (desktop/src/lib/types.ts ToolEvent), the parts shown here.
struct SyncToolEvent: Codable, Equatable {
    let type: String
    var id: String?
    var tool: String?
    var command: String?
    var file: String?
    var error: String?
    var message: String?
    var exitCode: Int?
    var approvalStatus: String?
    /// The call's main argument (a path, a command, a query), from `args`.
    var detail: String?

    enum CodingKeys: String, CodingKey {
        case type, id, tool, command, file, error, message, args
        case exitCode = "exit_code"
        case approvalStatus = "approval_status"
    }

    init(type: String, id: String? = nil, tool: String? = nil, command: String? = nil, file: String? = nil, error: String? = nil, exitCode: Int? = nil, detail: String? = nil) {
        self.type = type
        self.id = id
        self.tool = tool
        self.command = command
        self.file = file
        self.error = error
        self.exitCode = exitCode
        self.detail = detail
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        id = try? c.decodeIfPresent(String.self, forKey: .id)
        tool = try? c.decodeIfPresent(String.self, forKey: .tool)
        command = try? c.decodeIfPresent(String.self, forKey: .command)
        file = try? c.decodeIfPresent(String.self, forKey: .file)
        error = try? c.decodeIfPresent(String.self, forKey: .error)
        message = try? c.decodeIfPresent(String.self, forKey: .message)
        exitCode = try? c.decodeIfPresent(Int.self, forKey: .exitCode)
        approvalStatus = try? c.decodeIfPresent(String.self, forKey: .approvalStatus)
        if let args = try? c.decodeIfPresent([String: JSONScalar].self, forKey: .args) {
            for key in ["path", "file_path", "file", "command", "cmd", "query", "url", "pattern"] {
                if let v = args[key]?.text, !v.isEmpty { detail = v; break }
            }
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(type, forKey: .type)
        try c.encodeIfPresent(id, forKey: .id)
        try c.encodeIfPresent(tool, forKey: .tool)
        try c.encodeIfPresent(command, forKey: .command)
        try c.encodeIfPresent(file, forKey: .file)
        try c.encodeIfPresent(error, forKey: .error)
        try c.encodeIfPresent(message, forKey: .message)
        try c.encodeIfPresent(exitCode, forKey: .exitCode)
        try c.encodeIfPresent(approvalStatus, forKey: .approvalStatus)
        if let detail { try c.encode(["path": detail], forKey: .args) }
    }

    /// A JSON value kept only when it is text or a number.
    private struct JSONScalar: Decodable {
        let text: String?
        init(from decoder: Decoder) throws {
            let c = try decoder.singleValueContainer()
            if let s = try? c.decode(String.self) { text = s }
            else if let n = try? c.decode(Double.self) { text = String(n) }
            else { text = nil }
        }
    }
}

/// One line of a reply's collapsed tool activity: "run_shell · npm test", red when it failed.
struct ToolActivityStep: Equatable {
    let tool: String
    let detail: String
    let failed: Bool
}

extension SyncToolEvent {
    /// The calls in a reply's events, one step each (results mark their call failed).
    static func steps(_ events: [SyncToolEvent]) -> [ToolActivityStep] {
        var failedIds = Set<String>()
        for e in events {
            guard let id = e.id else { continue }
            if (e.type == "tool_result" && !(e.error ?? "").isEmpty) || (e.type == "shell_output" && (e.exitCode ?? 0) != 0) || e.approvalStatus == "rejected" {
                failedIds.insert(id)
            }
        }
        var out: [ToolActivityStep] = []
        for e in events {
            let tool: String
            let detail: String
            switch e.type {
            case "tool_call":
                tool = e.tool ?? "tool"
                detail = e.detail ?? e.command ?? e.file ?? ""
            case "shell_request":
                tool = "run_shell"
                detail = e.command ?? ""
            case "diff":
                tool = "edit"
                detail = e.file ?? ""
            default:
                continue
            }
            let line = detail.components(separatedBy: .newlines).first ?? ""
            out.append(ToolActivityStep(tool: tool, detail: String(line.prefix(160)), failed: e.id.map { failedIds.contains($0) } ?? false))
        }
        return out
    }
}

/// What this phone last knew of a chat on the portal, kept beside it (desktop SyncRecord).
struct ConversationSyncRecord: Codable, Equatable {
    let conversationId: String
    /// The account the chat syncs with; a chat claimed by one account never goes to another.
    let userId: String
    /// Message id → the updatedAtMs the portal has for it (pushed or pulled).
    var synced: [String: Int64] = [:]
    /// The title as last pushed or pulled.
    var title: String?
    /// The portal's updatedAtMs in the index as last seen.
    var serverUpdatedAtMs: Int64?
    /// The portal's updatedAtMs when the messages were last fetched (older than serverUpdatedAtMs: fetch on open).
    var fetchedUpdatedAtMs: Int64?
    /// The portal refused more messages (its per-chat limit): no more pushes.
    var full: Bool?
    /// Last pushed end-to-end encrypted (docs/chat-e2e.md). A change of mode sends everything again.
    var e2e: Bool?
    /// Messages still plain on the portal while E2E is on (pulled so): sent again, sealed.
    var reseal: Set<String>?

    init(conversationId: String, userId: String) {
        self.conversationId = conversationId
        self.userId = userId
    }

    /// The portal has (or had) this chat.
    var isRemote: Bool { !synced.isEmpty || serverUpdatedAtMs != nil }

    /// Newer messages wait on the portal.
    var needsFetch: Bool {
        guard let server = serverUpdatedAtMs else { return false }
        return (fetchedUpdatedAtMs ?? -1) < server
    }
}
