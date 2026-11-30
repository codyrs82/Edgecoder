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
}

/// Chat sync with your account (desktop/src/lib/chat-cloud.ts): chats saved on this phone go up
/// (debounced, ~2 s, retried while offline); the account's chats come down on launch, when the
/// drawer opens or is pulled, and when one opens. Nothing syncs signed out, and a chat claimed by
/// one account never goes to (or shows for) another. The decisions are in ConversationSyncLogic.
@MainActor
final class ConversationSync: ObservableObject {
    static let pushDebounce: TimeInterval = 2

    /// Who it syncs for; nil while signed out.
    @Published private(set) var userId: String?
    /// Chats whose messages are being fetched (the chat screen says so while it has none).
    @Published private(set) var fetching: Set<String> = []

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
        guard let current = store.load(id: id) else { return done() }
        let changes = ConversationSyncLogic.changesToPush(current, record: rec)
        if changes.messages.isEmpty && changes.title == nil { return done() }
        var groups = ConversationSyncLogic.batches(changes.messages)
        if groups.isEmpty { groups = [[]] }
        do {
            for (i, group) in groups.enumerated() {
                let first = i == 0
                let body = SyncPushBody(source: "chat", title: first ? changes.title : nil, createdAtMs: first ? ConversationSyncLogic.ms(current.createdAt) : nil, messages: group)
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
    func ensureRemote(_ c: Conversation, pendingMessageId: String?) async -> String? {
        guard let user = userId, c.source == .chat, ConversationSyncLogic.validId(c.id), c.portalConversationId == nil else { return nil }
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
        guard userId == user else { return }
        store.loadAll()
        let byId = Dictionary(store.conversations.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        for head in idx.conversations {
            guard let applied = ConversationSyncLogic.applyIndex(head, local: byId[head.conversationId], record: store.record(head.conversationId), userId: user) else { continue }
            store.putRecord(applied.record)
            if applied.changed { store.write(applied.conversation) }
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
        fetching.insert(id)
        await serial(id) { [weak self] in
            changed = (try? await self?.pullAndMerge(id, user: user)) ?? false
        }
        fetching.remove(id)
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
        if let opener = e2eOpener, head.e2eTitle != nil || head.e2eMeta != nil || messages.contains(where: { $0.e2e != nil }) {
            (head, messages) = await opener(user, id, head, messages)
            guard userId == user else { return false }
        }
        let local = store.load(id: id)
        if local == nil && head.source == nil { return false }
        let rec = store.record(id) ?? ConversationSyncRecord(conversationId: id, userId: user)
        guard rec.userId == user else { return false }
        let merged = ConversationSyncLogic.merge(local: local, head: head, messages: messages, record: rec, adoptIds: local.map(ConversationSyncLogic.runsOnPortal) ?? false)
        store.putRecord(merged.record)
        if merged.changed {
            store.write(merged.conversation)
            NotificationCenter.default.post(name: .edgeCoderConversationSynced, object: id)
        }
        return merged.changed
    }

    /// Messages wait on the portal for this chat (open it to fetch them).
    func needsFetch(_ id: String) -> Bool {
        guard let user = userId, let rec = store.record(id), rec.userId == user else { return false }
        return rec.needsFetch
    }
}
