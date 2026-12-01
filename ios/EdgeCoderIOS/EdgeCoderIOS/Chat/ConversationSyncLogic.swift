import Foundation

/// Chat sync with your account, the pure part (desktop/src/lib/chat-sync.ts): which chats and
/// messages go up, how the portal's copy merges into the phone's (per message, the newer
/// updatedAtMs wins, as on the portal), and which chats were deleted elsewhere. The engine that
/// runs it is ConversationSync.
enum ConversationSyncLogic {
    /// Per request: messages, and roughly the JSON size (the portal takes 100 and 4 MiB).
    static let batchMaxMessages = 50
    static let batchMaxChars = 1_500_000
    /// A message's text is cut to this many characters (the portal's limit).
    static let messageMaxChars = 200_000
    static let titleMaxChars = 200
    /// Pages of 500 messages; the portal keeps at most 5,000 per chat.
    static let maxPullPages = 20
    static let defaultTitle = "New Chat"
    /// What the portal sends as an end-to-end encrypted message's text (src/portal/chat-e2e.ts CHAT_E2E_PLACEHOLDER).
    static let e2ePlaceholder = "[End-to-end encrypted: open this chat in the EdgeCoder app on one of your devices]"

    static func ms(_ date: Date) -> Int64 { Int64((date.timeIntervalSince1970 * 1000).rounded(.down)) }
    static func date(_ ms: Int64) -> Date { Date(timeIntervalSince1970: Double(ms) / 1000) }

    /// The time a message last changed (its creation, unless a pull or an edit set it).
    static func updatedAt(_ m: ChatMessage) -> Int64 { m.updatedAtMs ?? ms(m.timestamp) }

    /// Ids the portal accepts (UUIDs and its own).
    static func validId(_ id: String) -> Bool {
        guard (8...64).contains(id.count) else { return false }
        return id.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) && $0.isASCII || $0 == "-" || $0 == "_" }
    }

    /// A reply that failed (Buy cSats, Retry) stays on this phone. So does the portal's placeholder
    /// for an end-to-end encrypted message this phone couldn't open (sending it back would replace the real one).
    static func pushable(_ m: ChatMessage) -> Bool { m.failure == nil && m.content != e2ePlaceholder }

    /// Chats this phone pushes: its own Chat conversations with messages, run here or on the portal
    /// under their own id. A chat that runs on a separate web-chat conversation (made before sync,
    /// portalConversationId ≠ id) is already on the portal there, so it isn't copied (the desktop's rule).
    static func syncable(_ c: Conversation) -> Bool {
        c.source == .chat && validId(c.id) && c.messages.contains(where: pushable)
            && (c.portalConversationId == nil || c.portalConversationId == c.id)
    }

    /// Runs on the portal's chat API under its own id: the portal writes each turn's messages itself.
    static func runsOnPortal(_ c: Conversation) -> Bool { c.portalConversationId == c.id }

    // MARK: - Visibility

    /// The drawer's chats for who is signed in: unclaimed ones (made signed out, or before sync) and
    /// this account's; never another account's. Code chats only when they came from the desktop.
    static func visible(_ conversations: [Conversation], owners: [String: String], userId: String?) -> [Conversation] {
        conversations.filter { c in
            if let owner = owners[c.id], owner != userId { return false }
            return c.source == .chat || c.synced == true
        }
    }

    // MARK: - Push

    static func toSync(_ m: ChatMessage) -> SyncMessage {
        let content = m.content.count <= messageMaxChars ? m.content : String(m.content.prefix(messageMaxChars - 24)) + "\n… (truncated for sync)"
        let notice = m.webNote.flatMap { $0.isEmpty ? nil : $0 }
        return SyncMessage(
            messageId: m.id,
            role: m.role.rawValue,
            content: content,
            createdAtMs: max(0, ms(m.timestamp)),
            updatedAtMs: updatedAt(m),
            inProgress: m.inProgress == true ? true : nil,
            extra: notice.map { SyncExtra(notice: $0) }
        )
    }

    /// The messages and title the portal doesn't have yet. `excluding`: a message the portal is
    /// about to write itself (the one being sent through its chat API).
    static func changesToPush(_ c: Conversation, record: ConversationSyncRecord?, excluding: Set<String> = []) -> (messages: [SyncMessage], title: String?) {
        let synced = record?.synced ?? [:]
        let messages = c.messages
            .filter { pushable($0) && !excluding.contains($0.id) }
            .filter { m in synced[m.id].map { $0 < updatedAt(m) } ?? true }
            .map(toSync)
        let title = c.title != defaultTitle && c.title != record?.title ? String(c.title.prefix(titleMaxChars)) : nil
        return (messages, title)
    }

    /// Unsent changes here (a chat with these isn't taken as deleted elsewhere).
    static func hasUnsent(_ c: Conversation, record: ConversationSyncRecord?) -> Bool {
        guard syncable(c) else { return false }
        return !changesToPush(c, record: record).messages.isEmpty
    }

    /// Requests of at most `maxCount` messages and about `maxChars` of JSON each.
    static func batches(_ msgs: [SyncMessage], maxCount: Int = batchMaxMessages, maxChars: Int = batchMaxChars) -> [[SyncMessage]] {
        var out: [[SyncMessage]] = []
        var cur: [SyncMessage] = []
        var size = 0
        for m in msgs {
            let n = m.content.utf8.count + 200
            if !cur.isEmpty && (cur.count >= maxCount || size + n > maxChars) {
                out.append(cur)
                cur = []
                size = 0
            }
            cur.append(m)
            size += n
        }
        if !cur.isEmpty { out.append(cur) }
        return out
    }

    /// A push went through: what the portal now has. Skipped ones already had a newer write there.
    static func recordPush(_ record: inout ConversationSyncRecord, sent: [SyncMessage], response: SyncPushResponse, title: String?) {
        let byId = Dictionary(sent.map { ($0.messageId, $0.updatedAtMs) }, uniquingKeysWith: { a, _ in a })
        for id in response.applied + response.skipped {
            if let t = byId[id] { record.synced[id] = t }
        }
        if let title { record.title = title }
        // Up to date before this push: still up to date (it was this phone's own change).
        let wasCurrent = !record.needsFetch
        record.serverUpdatedAtMs = max(record.serverUpdatedAtMs ?? 0, response.updatedAtMs)
        if wasCurrent { record.fetchedUpdatedAtMs = record.serverUpdatedAtMs }
    }

    // MARK: - Pull

    static func fromSync(_ s: SyncMessage) -> ChatMessage? {
        guard let role = ChatMessage.Role(rawValue: s.role) else { return nil }
        var m = ChatMessage(id: s.messageId, role: role, content: s.content, timestamp: date(s.createdAtMs))
        m.updatedAtMs = s.updatedAtMs
        m.inProgress = s.inProgress == true ? true : nil
        if let x = s.extra {
            m.toolEvents = x.toolEvents
            m.webNote = x.notice
            if let w = x.web {
                let sources = w.sources.filter { $0.link != nil }
                if !sources.isEmpty { m.webSources = sources }
                let line = w.footerLine
                if !line.isEmpty { m.webFooter = line }
            }
            if let u = x.usage {
                m.footer = ChatFailures.replyFooter(cSatsSpent: u.cSats, compute: u.where)
            }
        }
        return m
    }

    /// Conversations on the portal that a chat here already runs through under another id (a web
    /// chat made before sync, or with end-to-end encryption on): never listed a second time.
    static func portalRunIds(_ conversations: [Conversation]) -> Set<String> {
        Set(conversations.compactMap { c in c.portalConversationId.flatMap { $0 == c.id ? nil : $0 } })
    }

    /// A chat in the index, as this phone lists it before its messages are fetched (or the local
    /// one with the index's title, time and archived state). Nil: not one to list (another
    /// account's, or made on the web while `takeWebChats` is off). Chats made on the web (no
    /// source) are listed as Chat chats, as on the Mac (desktop/src/lib/chat-cloud.ts): continuing
    /// one here writes to the same chat on the account. `changed`: the conversation needs writing.
    static func applyIndex(_ head: SyncHead, local: Conversation?, record: ConversationSyncRecord?, userId: String, takeWebChats: Bool = false) -> (conversation: Conversation, record: ConversationSyncRecord, changed: Bool)? {
        guard let source = head.source ?? (takeWebChats ? "chat" : nil), source == "chat" || source == "editor" else { return nil }
        if let record, record.userId != userId { return nil }
        var rec = record ?? ConversationSyncRecord(conversationId: head.conversationId, userId: userId)
        rec.serverUpdatedAtMs = max(rec.serverUpdatedAtMs ?? 0, head.updatedAtMs)
        let archived: Bool? = head.archivedAtMs != nil ? true : nil
        guard var c = local else {
            var stub = Conversation(
                id: head.conversationId,
                title: head.title.isEmpty ? defaultTitle : head.title,
                source: source == "editor" ? .editor : .chat,
                createdAt: date(head.createdAtMs),
                updatedAt: date(head.updatedAtMs),
                messages: []
            )
            stub.synced = true
            stub.archived = archived
            if head.source == nil { stub.fromWeb = true }
            rec.title = head.title
            return (stub, rec, true)
        }
        var changed = false
        // Archived (or restored) in any app: the portal's flag wins (archiving isn't a message change).
        if c.archived != archived { c.archived = archived; changed = true }
        if !head.title.isEmpty, head.title != c.title, rec.title == nil || c.title == rec.title || c.title == defaultTitle {
            c.title = head.title
            changed = true
        }
        rec.title = head.title
        let at = date(head.updatedAtMs)
        if at > c.updatedAt { c.updatedAt = at; changed = true }
        if c.synced != true { c.synced = true; changed = true }
        return (c, rec, changed)
    }

    /// The portal's ids for this phone's own copies of messages the portal wrote itself (a turn sent
    /// through its chat API): your message by its text, the reply by its start (the portal may add
    /// sources after it). Only messages the portal hasn't seen are matched, in order.
    static func adoptServerIds(_ messages: [ChatMessage], record: ConversationSyncRecord, server: [SyncMessage]) -> [String: String] {
        let localIds = Set(messages.map(\.id))
        var mapping: [String: String] = [:]
        var used = Set<Int>()
        var from = 0
        for s in server where !localIds.contains(s.messageId) {
            let match = messages.indices.first { j in
                guard j >= from, !used.contains(j) else { return false }
                let m = messages[j]
                guard record.synced[m.id] == nil, pushable(m), m.role.rawValue == s.role else { return false }
                let mine = m.content.trimmingCharacters(in: .whitespacesAndNewlines)
                let theirs = s.content.trimmingCharacters(in: .whitespacesAndNewlines)
                if m.role == .assistant { return !mine.isEmpty && theirs.hasPrefix(mine) }
                return mine == theirs
            }
            guard let j = match else { continue }
            mapping[messages[j].id] = s.messageId
            used.insert(j)
            from = j + 1
        }
        return mapping
    }

    /// The portal's copy merged into this one: a message only the portal has is added in time order;
    /// one both have takes the newer write (per message, by updatedAtMs); one only here stays (it is
    /// pushed next). The title follows the portal unless it was renamed here since the last sync.
    static func merge(local: Conversation?, head: SyncPulledHead, messages server: [SyncMessage], record: ConversationSyncRecord, adoptIds: Bool) -> (conversation: Conversation, record: ConversationSyncRecord, changed: Bool) {
        var rec = record
        rec.serverUpdatedAtMs = max(rec.serverUpdatedAtMs ?? 0, head.updatedAtMs)
        rec.fetchedUpdatedAtMs = rec.serverUpdatedAtMs
        let source: Conversation.Source = head.source == "editor" ? .editor : .chat

        guard var c = local else {
            var created = Conversation(
                id: head.conversationId,
                title: head.title.isEmpty ? defaultTitle : head.title,
                source: source,
                createdAt: date(head.createdAtMs),
                updatedAt: date(head.updatedAtMs),
                messages: server.compactMap(fromSync)
            )
            created.synced = true
            created.projectRoot = head.meta?.projectRoot
            for s in server { rec.synced[s.messageId] = s.updatedAtMs }
            rec.title = head.title
            return (created, rec, true)
        }

        var changed = false
        var adopted = Set<String>()
        if adoptIds {
            let mapping = adoptServerIds(c.messages, record: rec, server: server)
            for (i, m) in c.messages.enumerated() {
                guard let newId = mapping[m.id] else { continue }
                c.messages[i] = m.withId(newId)
                adopted.insert(newId)
                changed = true
            }
        }
        var index = Dictionary(c.messages.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { a, _ in a })
        for s in server {
            guard let i = index[s.messageId] else {
                guard let m = fromSync(s) else { continue }
                // In time order (after any message at the same time).
                var at = c.messages.count
                while at > 0 && c.messages[at - 1].timestamp > m.timestamp { at -= 1 }
                c.messages.insert(m, at: at)
                index = Dictionary(c.messages.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { a, _ in a })
                rec.synced[s.messageId] = s.updatedAtMs
                changed = true
                continue
            }
            if adopted.contains(s.messageId) {
                // The same turn: this phone's copy (with its footer and sources) is the portal's.
                c.messages[i].updatedAtMs = s.updatedAtMs
                rec.synced[s.messageId] = s.updatedAtMs
                continue
            }
            let mine = updatedAt(c.messages[i])
            // An end-to-end encrypted message kept as the portal's placeholder is replaced once it opens here.
            let opened = c.messages[i].content == e2ePlaceholder && s.e2e == nil && s.content != e2ePlaceholder
            if s.updatedAtMs > mine || opened, let theirs = fromSync(s) {
                c.messages[i] = theirs.keepingLocalNotes(of: c.messages[i])
                changed = true
            }
            // Newer here: the portal's time is recorded, so it stays unsent and goes up next.
            rec.synced[s.messageId] = s.updatedAtMs
        }

        if !head.title.isEmpty, head.title != c.title, rec.title == nil || c.title == rec.title || c.title == defaultTitle {
            c.title = head.title
            changed = true
        }
        rec.title = head.title
        if let root = head.meta?.projectRoot, root != c.projectRoot {
            c.projectRoot = root
            changed = true
        }
        let at = date(head.updatedAtMs)
        if at > c.updatedAt { c.updatedAt = at; changed = true }
        if c.synced != true { c.synced = true; changed = true }
        return (c, rec, changed)
    }

    /// Chats this account had on the portal that are gone from a complete index, with nothing
    /// unsent here: deleted on another device. Chats waiting to be pushed are never taken.
    static func deletedElsewhere(local: [Conversation], records: [String: ConversationSyncRecord], index: SyncIndexResponse, userId: String, pending: Set<String>) -> [String] {
        guard index.complete else { return [] }
        let onPortal = Set(index.conversations.map(\.conversationId))
        return local.compactMap { c in
            guard !onPortal.contains(c.id), !pending.contains(c.id),
                  let rec = records[c.id], rec.userId == userId, rec.isRemote,
                  !hasUnsent(c, record: rec) else { return nil }
            return c.id
        }
    }

    /// Retry after a failed push: 5 s, 15 s, 1 min, then every 5 min.
    static func retryDelay(attempt: Int) -> TimeInterval {
        let steps: [TimeInterval] = [5, 15, 60]
        return attempt < steps.count ? steps[attempt] : 300
    }
}
