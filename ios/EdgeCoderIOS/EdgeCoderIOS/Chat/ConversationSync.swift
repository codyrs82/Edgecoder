import Foundation

extension Notification.Name {
    /// A pull changed a chat on this phone (object: its id); the open chat reloads it.
    static let edgeCoderConversationSynced = Notification.Name("edgeCoderConversationSynced")
}

/// A failed sync call's HTTP status (0: no answer).
struct SyncHTTPError: Error, Equatable {
    let status: Int
}

/// The portal's sync routes (docs/API.md, "Desktop chat sync"), over the session cookie.
protocol ConversationSyncAPI {
    func index() async throws -> SyncIndexResponse
    func pull(id: String, after: SyncCursor?) async throws -> SyncPullResponse
    func push(id: String, body: SyncPushBody) async throws -> SyncPushResponse
    func remove(id: String) async throws
    /// Rename and/or archive (restore) one chat on the account: PATCH /portal/api/conversations/:id,
    /// the same call the web and the Mac make.
    func update(id: String, title: String?, archived: Bool?) async throws
}

extension ConversationSyncAPI {
    func update(id: String, title: String?, archived: Bool?) async throws {}
}

struct PortalConversationSyncAPI: ConversationSyncAPI {
    var baseURL: URL { APIClient.shared.config.portalBaseURL }

    private func call(_ path: String, method: String = "GET", query: [URLQueryItem] = [], body: Data? = nil) async throws -> Data {
        var comps = URLComponents(url: baseURL.appending(path: path), resolvingAgainstBaseURL: false)
        if !query.isEmpty { comps?.queryItems = query }
        guard let url = comps?.url else { throw APIClientError.invalidURL }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = 30
        req.httpShouldHandleCookies = true
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = body
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: req)
        } catch {
            throw SyncHTTPError(status: 0)
        }
        guard let http = response as? HTTPURLResponse else { throw SyncHTTPError(status: 0) }
        guard (200...299).contains(http.statusCode) else { throw SyncHTTPError(status: http.statusCode) }
        return data
    }

    func index() async throws -> SyncIndexResponse {
        try JSONDecoder().decode(SyncIndexResponse.self, from: await call("/portal/api/conversations/index"))
    }

    func pull(id: String, after: SyncCursor?) async throws -> SyncPullResponse {
        let q = after.map { [URLQueryItem(name: "afterMs", value: String($0.createdAtMs)), URLQueryItem(name: "afterId", value: $0.messageId)] } ?? []
        return try JSONDecoder().decode(SyncPullResponse.self, from: await call("/portal/api/conversations/\(id)/sync", query: q))
    }

    func push(id: String, body: SyncPushBody) async throws -> SyncPushResponse {
        let data = try JSONEncoder().encode(body)
        return try JSONDecoder().decode(SyncPushResponse.self, from: await call("/portal/api/conversations/\(id)/sync", method: "PUT", body: data))
    }

    func remove(id: String) async throws {
        _ = try await call("/portal/api/conversations/\(id)", method: "DELETE")
    }

    func update(id: String, title: String?, archived: Bool?) async throws {
        var body: [String: Any] = [:]
        if let title { body["title"] = title }
        if let archived { body["archived"] = archived }
        guard !body.isEmpty else { return }
        _ = try await call("/portal/api/conversations/\(id)", method: "PATCH", body: try JSONSerialization.data(withJSONObject: body))
    }
}

/// Chat sync with your account (desktop/src/lib/chat-cloud.ts): chats saved on this phone go up
/// (debounced, ~2 s, retried while offline); the account's chats come down on launch, when the
/// drawer opens or is pulled, and when one opens. Nothing syncs signed out, and a chat claimed by
/// one account never goes to (or shows for) another. The decisions are in ConversationSyncLogic.
@MainActor
final class ConversationSync: ObservableObject {
    static let pushDebounce: TimeInterval = 2
    /// Above the message box while E2E is on and this iPhone can't encrypt yet (e2eLocked).
    static let e2eLockedNote = "Not synced: approve this iPhone for end-to-end encryption in Settings."
    /// Under the first reply of a chat the portal runs while E2E is on (it goes to a web chat).
    static let e2eWebChatReason = "e2e_web_chat"
    static let e2eWebChatNote = "Runs on EdgeCoder's servers, so this chat isn't end-to-end encrypted or synced."

    /// Who it syncs for; nil while signed out.
    @Published private(set) var userId: String?
    /// Chats whose messages are being fetched (the chat screen says so while it has none).
    @Published private(set) var fetching: Set<String> = []
    /// Chats whose last fetch from your account failed (the chat screen offers Retry).
    @Published private(set) var pullFailed: Set<String> = []

    private let store: ConversationStore
    private let api: ConversationSyncAPI
    private let enabled: Bool
    private var timers: [String: Task<Void, Never>] = [:]
    private var busy: [String: Task<Void, Never>] = [:]
    private var retryTask: Task<Void, Never>?
    private var attempt = 0
    private var lastStamp: Int64 = 0
    private var pullTask: Task<Void, Never>?
    /// Pushed since the last index was read (not taken for deleted elsewhere).
    private var pushedSince = Set<String>()
    private var queue: SyncQueue
    /// Opens end-to-end encrypted chats on a pull (ChatE2EClient; docs/chat-e2e.md). Nil, or what it
    /// can't open: the portal's placeholders are kept, as before.
    var e2eOpener: (@MainActor (_ userId: String, _ conversationId: String, SyncPulledHead, [SyncMessage]) async -> (SyncPulledHead, [SyncMessage]))?
    /// Seals pushes while end-to-end encryption is on (ChatE2EClient; docs/chat-e2e.md). Nil: plain,
    /// as before (the switch is off).
    weak var e2eSealer: ChatSyncSealer?
    /// E2E is on for the account but this iPhone can't encrypt yet: its chats wait here, unsent.
    @Published private(set) var e2eLocked = false

    /// Chats waiting to be pushed, and deletes waiting to reach the portal (kept across launches).
    struct SyncQueue: Codable, Equatable {
        var push: Set<String> = []
        /// Conversation id → the account it was deleted from.
        var remove: [String: String] = [:]
    }

    private static let queueKey = "edgecoder.chatSync.queue"

    init(store: ConversationStore, api: ConversationSyncAPI = PortalConversationSyncAPI(), enabled: Bool = true) {
        self.store = store
        self.api = api
        self.enabled = enabled
        if let data = UserDefaults.standard.data(forKey: Self.queueKey), let q = try? JSONDecoder().decode(SyncQueue.self, from: data) {
            queue = q
        } else {
            queue = SyncQueue()
        }
        store.onSaved = { [weak self] c in self?.noteSaved(c) }
        store.onDeleted = { [weak self] id in self?.noteDeleted(id) }
        store.onDeletedPortalChat = { [weak self] id in self?.noteDeletedPortalChat(id) }
    }

    private func saveQueue() {
        if let data = try? JSONEncoder().encode(queue) { UserDefaults.standard.set(data, forKey: Self.queueKey) }
    }

    // MARK: - Session

    /// Signed in (or the account changed): push what waits, then pull what changed elsewhere.
    func start(userId: String) async {
        guard enabled else { return }
        if self.userId != userId { stop() }
        self.userId = userId
        attempt = 0
        await flush()
        await pullAll()
    }

    /// Signed out: nothing syncs (the queue is kept; each chat stays with its own account).
    func stop() {
        userId = nil
        e2eLocked = false
        for t in timers.values { t.cancel() }
        timers.removeAll()
        retryTask?.cancel()
        retryTask = nil
    }

    // MARK: - Push

    /// A chat was saved here: claim it for this account (first time) and push it within ~2 s.
    func noteSaved(_ c: Conversation) {
        guard let user = userId, ConversationSyncLogic.syncable(c) else { return }
        if let rec = store.record(c.id), rec.userId != user { return }
        if store.record(c.id) == nil { store.putRecord(ConversationSyncRecord(conversationId: c.id, userId: user)) }
        queue.push.insert(c.id)
        saveQueue()
        timers[c.id]?.cancel()
        let id = c.id
        timers[id] = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(Self.pushDebounce * 1_000_000_000))
            guard !Task.isCancelled, let self else { return }
            self.timers[id] = nil
            await self.push(id)
        }
    }

    /// A chat was deleted here: delete it on the portal too (queued while offline).
    func noteDeleted(_ id: String) {
        timers[id]?.cancel()
        timers[id] = nil
        queue.push.remove(id)
        let rec = store.record(id)
        store.removeRecord(id)
        // Only this account's own chats, and only ones the portal has.
        guard let rec, rec.isRemote, userId == nil || rec.userId == userId else { saveQueue(); return }
        queue.remove[id] = rec.userId
        saveQueue()
        if userId != nil { Task { await flush() } }
    }

    /// A chat deleted here ran through a separate web chat on the portal (portalConversationId ≠
    /// its id): that one goes too, so the web and the Mac don't keep it. Signed in only (the portal
    /// answers 404 for another account's chat, which drops it from the queue).
    func noteDeletedPortalChat(_ portalId: String) {
        guard let user = userId, ConversationSyncLogic.validId(portalId) else { return }
        queue.remove[portalId] = user
        saveQueue()
        Task { await flush() }
    }

    /// The chat's id on the account: the separate web chat it runs through, else its own id when
    /// the portal has it under that id (synced, or pulled from the web). Nil: only on this phone.
    func portalId(of c: Conversation) -> String? {
        if let p = c.portalConversationId, p != c.id { return p }
        guard let user = userId, let rec = store.record(c.id), rec.userId == user, rec.isRemote || c.portalConversationId == c.id else { return nil }
        return c.id
    }

    /// Archive (or restore) a chat here and on your account (the web's and the Mac's Archive are the
    /// same flag). A chat only on this phone is archived here only.
    func archive(id: String, archived: Bool) async {
        guard var c = store.load(id: id) else { return }
        c.archived = archived ? true : nil
        // Written without a push: archiving isn't a message change. The open chat takes it too.
        store.write(c)
        NotificationCenter.default.post(name: .edgeCoderConversationSynced, object: id)
        guard let target = portalId(of: c) else { return }
        try? await api.update(id: target, title: nil, archived: archived)
    }

    /// Rename a chat here and on your account. A synced chat also sends the title with its next
    /// push; the PATCH reaches chats the push doesn't (pulled from the web with no messages fetched
    /// yet, or run through a separate web chat).
    func rename(id: String, title: String) async {
        let t = String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(ConversationSyncLogic.titleMaxChars))
        guard !t.isEmpty, var c = store.load(id: id), c.title != t else { return }
        c.title = t
        c.updatedAt = Date()
        store.save(c)
        NotificationCenter.default.post(name: .edgeCoderConversationSynced, object: id)
        guard let target = portalId(of: c) else { return }
        do {
            try await api.update(id: target, title: t, archived: nil)
            // The portal has it: not sent again as a sync title.
            if target == id, var rec = store.record(id), rec.userId == userId { rec.title = t; store.putRecord(rec) }
        } catch {
            // Offline, or an end-to-end encrypted chat (the portal can't rename it): the sealed push carries it.
        }
    }

    /// Push everything queued now (on start, on retry).
    func flush() async {
        guard let user = userId else { return }
        for (id, owner) in queue.remove where owner == user {
            do {
                try await api.remove(id: id)
                queue.remove[id] = nil
            } catch let e as SyncHTTPError where e.status == 404 {
                queue.remove[id] = nil
            } catch {
                saveQueue()
                scheduleRetry()
                return
            }
        }
        saveQueue()
        for id in queue.push { await push(id) }
        // Approved (or E2E turned off) with nothing waiting: the note goes away too.
        if e2eLocked, queue.push.isEmpty, await pushMode(user) != .locked { e2eLocked = false }
    }

    private func scheduleRetry() {
        guard retryTask == nil, userId != nil else { return }
        let delay = ConversationSyncLogic.retryDelay(attempt: attempt)
        attempt += 1
        retryTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled, let self else { return }
            self.retryTask = nil
            await self.flush()
        }
    }

    /// One operation per chat at a time (a push and a pull of one chat never interleave).
    private func serial(_ id: String, _ op: @escaping @MainActor () async -> Void) async {
        let previous = busy[id]
        let t = Task { @MainActor in
            await previous?.value
            await op()
        }
        busy[id] = t
        await t.value
        if busy[id] == t { busy[id] = nil }
    }

    /// Signed in, and pushes are sealed or held back (end-to-end encryption is on for the account).
    func sealsPushes() async -> Bool {
        guard let user = userId else { return false }
        return await pushMode(user) != .plain
    }

    /// How to push now. Without a sealer: plain. A sealer that can't tell says locked (never plain by mistake).
    func pushMode(_ user: String) async -> ChatE2EPushMode {
        guard let e2eSealer else { return .plain }
        return await e2eSealer.pushMode(userId: user)
    }

    func push(_ id: String) async {
        await serial(id) { [weak self] in await self?.pushOnce(id) }
    }

    private func nextStamp() -> Int64 {
        // Each push is newer than the last (two in one millisecond would tie, and a tie doesn't win).
        lastStamp = max(ConversationSyncLogic.ms(Date()), lastStamp + 1)
        return lastStamp
    }

    private func pushOnce(_ id: String) async {
        guard let user = userId else { return }
        let done = { [weak self] in
            self?.queue.push.remove(id)
            self?.saveQueue()
        }
        guard let c = store.load(id: id), ConversationSyncLogic.syncable(c),
              var rec = store.record(id), rec.userId == user, rec.full != true else { return done() }
        // A chat the portal's chat API runs: take the portal's ids for the turns it wrote first, so
        // they aren't sent again under this phone's ids.
        if ConversationSyncLogic.runsOnPortal(c) {
            do {
                try await pullAndMerge(id, user: user)
            } catch {
                return scheduleRetry()
            }
            guard let r = store.record(id) else { return done() }
            rec = r
        }
        let mode = await pushMode(user)
        guard userId == user else { return }
        // E2E on, but this iPhone can't encrypt yet (waiting for approval): kept queued, never sent plain.
        if mode == .locked {
            e2eLocked = true
            return scheduleRetry()
        }
        e2eLocked = false
        let sealed = mode != .plain
        guard var current = store.load(id: id) else { return done() }
        var restamp = rec.reseal ?? []
        if (rec.e2e == true) != sealed {
            // Turned on (or off): everything is sent again in the new form (docs/chat-e2e.md, migration).
            rec.synced = [:]
            rec.title = nil
            rec.e2e = sealed ? true : nil
            restamp.formUnion(current.messages.map(\.id))
        }
        if !restamp.isEmpty {
            // Sent again with a newer time, so the portal's last-writer-wins takes this copy.
            for i in current.messages.indices where restamp.contains(current.messages[i].id) && ConversationSyncLogic.pushable(current.messages[i]) {
                current.messages[i].updatedAtMs = nextStamp()
                rec.synced[current.messages[i].id] = nil
            }
            rec.reseal = nil
            store.write(current)
            store.putRecord(rec)
        }
        let changes = ConversationSyncLogic.changesToPush(current, record: rec)
        if changes.messages.isEmpty && changes.title == nil { return done() }
        var groups = ConversationSyncLogic.batches(changes.messages)
        if groups.isEmpty { groups = [[]] }
        do {
            for (i, group) in groups.enumerated() {
                let first = i == 0
                var body = SyncPushBody(source: "chat", title: first ? changes.title : nil, createdAtMs: first ? ConversationSyncLogic.ms(current.createdAt) : nil, messages: group)
                if sealed, let sealer = e2eSealer {
                    // The plain copy is what's recorded; only the sealed one is sent.
                    body = SyncPushBody(source: "chat", createdAtMs: body.createdAtMs, messages: try group.map { try sealer.sealMessage(conversationId: id, $0) })
                    if let t = first ? changes.title : nil { body.e2eTitle = try sealer.sealTitle(conversationId: id, t) }
                }
                let r = try await api.push(id: id, body: body)
                ConversationSyncLogic.recordPush(&rec, sent: group, response: r, title: first ? changes.title : nil)
                store.putRecord(rec)
            }
            attempt = 0
            pushedSince.insert(id)
            if current.synced != true {
                var marked = current
                marked.synced = true
                store.write(marked)
            }
            done()
        } catch let e as SyncHTTPError {
            switch e.status {
            case 404:
                // Another account's id: never pushed again.
                done()
            case 413:
                rec.full = true
                store.putRecord(rec)
                done()
            case 401:
                break // signed out on the portal: kept for the next sign-in
            case 409:
                // e2e_required: turned on from another device; read the account's state again first.
                await e2eSealer?.refreshAfterRefusal()
                scheduleRetry()
            default:
                scheduleRetry()
            }
        } catch {
            scheduleRetry()
        }
    }

    /// Before the first message goes through the portal's chat API: the chat exists on the portal
    /// under its own id (with what was said here before), so the model sees the whole chat and
    /// every device sees the turn. Nil: signed out, or it couldn't (the caller makes a web chat).
    /// With end-to-end encryption on, never: the portal runs the model and would store the turn as
    /// plain text in a synced chat, which E2E refuses. Such a chat runs as a web chat instead
    /// (docs/chat-e2e.md, "iPhone chats the portal runs").
    func ensureRemote(_ c: Conversation, pendingMessageId: String?) async -> String? {
        guard let user = userId, c.source == .chat, ConversationSyncLogic.validId(c.id), c.portalConversationId == nil else { return nil }
        guard await pushMode(user) == .plain, userId == user else { return nil }
        var rec = store.record(c.id) ?? ConversationSyncRecord(conversationId: c.id, userId: user)
        guard rec.userId == user, rec.full != true else { return nil }
        let changes = ConversationSyncLogic.changesToPush(c, record: rec, excluding: pendingMessageId.map { [$0] } ?? [])
        var groups = ConversationSyncLogic.batches(changes.messages)
        if groups.isEmpty { groups = [[]] }
        do {
            for (i, group) in groups.enumerated() {
                let first = i == 0
                let body = SyncPushBody(source: "chat", title: first ? changes.title : nil, createdAtMs: first ? ConversationSyncLogic.ms(c.createdAt) : nil, messages: group)
                let r = try await api.push(id: c.id, body: body)
                ConversationSyncLogic.recordPush(&rec, sent: group, response: r, title: first ? changes.title : nil)
                store.putRecord(rec)
            }
            pushedSince.insert(c.id)
            return c.id
        } catch {
            return nil
        }
    }

    // MARK: - Pull

    /// The account's chats into the list (titles and times; messages when one opens), and chats
    /// deleted elsewhere gone. Calls while one runs wait for it.
    func pullAll() async {
        if let running = pullTask { return await running.value }
        let t = Task { [weak self] () -> Void in await self?.pullAllOnce() }
        pullTask = t
        await t.value
        pullTask = nil
    }

    private func pullAllOnce() async {
        guard let user = userId else { return }
        pushedSince.removeAll()
        let idx: SyncIndexResponse
        do {
            idx = try await api.index()
        } catch {
            return
        }
        // Chats made on the web come too (the web's and the Mac's list), unless end-to-end encryption
        // is on: the web runs those in plain text, so they stay on the web and are never sealed here
        // (desktop/src/lib/chat-cloud.ts does the same).
        let takeWebChats = await pushMode(user) == .plain
        guard userId == user else { return }
        store.loadAll()
        let byId = Dictionary(store.conversations.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        // A chat here that runs through a separate web chat already shows that chat: not listed twice.
        let portalRun = ConversationSyncLogic.portalRunIds(store.conversations)
        for head in idx.conversations where !portalRun.contains(head.conversationId) {
            guard let applied = ConversationSyncLogic.applyIndex(head, local: byId[head.conversationId], record: store.record(head.conversationId), userId: user, takeWebChats: takeWebChats) else { continue }
            store.putRecord(applied.record)
            if applied.changed {
                store.write(applied.conversation)
                // Renamed or archived elsewhere: the open chat shows it (and its next save keeps it).
                if byId[head.conversationId] != nil { NotificationCenter.default.post(name: .edgeCoderConversationSynced, object: head.conversationId) }
            }
        }
        let pending = queue.push.union(busy.keys).union(pushedSince).union(timers.keys)
        let gone = ConversationSyncLogic.deletedElsewhere(local: store.conversations, records: store.allRecords, index: idx, userId: user, pending: pending)
        for id in gone {
            store.remove(id: id)
            store.removeRecord(id)
            NotificationCenter.default.post(name: .edgeCoderConversationSynced, object: id)
        }
        store.conversations.sort { $0.updatedAt > $1.updatedAt }
    }

    /// Bring one chat up to date from the portal (when it opens). True when it changed here.
    @discardableResult
    func pullOne(_ id: String) async -> Bool {
        guard let user = userId else { return false }
        if let rec = store.record(id), rec.userId != user { return false }
        var changed = false
        var failed = false
        fetching.insert(id)
        pullFailed.remove(id)
        await serial(id) { [weak self] in
            do {
                changed = try await self?.pullAndMerge(id, user: user) ?? false
            } catch {
                failed = !(error is CancellationError)
            }
        }
        fetching.remove(id)
        // The chat screen shows "Couldn't load" with Retry instead of an empty chat.
        if failed { pullFailed.insert(id) }
        return changed
    }

    /// Every page of the chat, merged into the phone's copy (call inside `serial`).
    @discardableResult
    private func pullAndMerge(_ id: String, user: String) async throws -> Bool {
        var messages: [SyncMessage] = []
        var after: SyncCursor?
        var head: SyncPulledHead?
        for _ in 0..<ConversationSyncLogic.maxPullPages {
            let page: SyncPullResponse
            do {
                page = try await api.pull(id: id, after: after)
            } catch let e as SyncHTTPError where e.status == 404 {
                // Gone (deleted elsewhere): dropped here too unless something waits to be sent.
                if let rec = store.record(id), rec.isRemote, let c = store.load(id: id), !ConversationSyncLogic.hasUnsent(c, record: rec) {
                    store.remove(id: id)
                    store.removeRecord(id)
                    NotificationCenter.default.post(name: .edgeCoderConversationSynced, object: id)
                    return true
                }
                return false
            }
            head = page.conversation
            messages += page.messages
            guard let next = page.next else { break }
            after = next
        }
        guard var head, userId == user else { return false }
        // Still plain on the portal while this iPhone seals (written before E2E, or by a device
        // that hadn't switched): sent again, sealed (the desktop does the same).
        let sealing = e2eSealer != nil && head.source == "chat" ? await pushMode(user) : .plain
        guard userId == user else { return false }
        let plainIds: Set<String> = { guard case .sealed = sealing else { return [] }; return Set(messages.filter { $0.e2e == nil }.map(\.messageId)) }()
        let plainTitle: Bool = { guard case .sealed = sealing else { return false }; return head.e2eTitle == nil && !head.title.isEmpty }()
        if let opener = e2eOpener, head.e2eTitle != nil || head.e2eMeta != nil || messages.contains(where: { $0.e2e != nil }) {
            (head, messages) = await opener(user, id, head, messages)
            guard userId == user else { return false }
        }
        let local = store.load(id: id)
        if local == nil && head.source == nil { return false }
        let rec = store.record(id) ?? ConversationSyncRecord(conversationId: id, userId: user)
        guard rec.userId == user else { return false }
        var merged = ConversationSyncLogic.merge(local: local, head: head, messages: messages, record: rec, adoptIds: local.map(ConversationSyncLogic.runsOnPortal) ?? false)
        let reseal = plainIds.intersection(merged.conversation.messages.filter(ConversationSyncLogic.pushable).map(\.id))
        if !reseal.isEmpty || plainTitle {
            merged.record.reseal = (merged.record.reseal ?? []).union(reseal)
            if plainTitle { merged.record.title = nil }
        }
        store.putRecord(merged.record)
        if merged.changed {
            store.write(merged.conversation)
            NotificationCenter.default.post(name: .edgeCoderConversationSynced, object: id)
        }
        if (!reseal.isEmpty || plainTitle), ConversationSyncLogic.syncable(merged.conversation) {
            queue.push.insert(id)
            saveQueue()
            // After this pull (pushes of one chat wait for it).
            Task { [weak self] in await self?.push(id) }
        }
        return merged.changed
    }

    /// Messages wait on the portal for this chat (open it to fetch them).
    func needsFetch(_ id: String) -> Bool {
        guard let user = userId, let rec = store.record(id), rec.userId == user else { return false }
        return rec.needsFetch
    }
}
