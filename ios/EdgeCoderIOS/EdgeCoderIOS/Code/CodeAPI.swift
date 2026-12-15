import Combine
import Foundation

/// Where Code mode's data comes from: the portal, or (Debug, `-codeFixture`) canned answers.
protocol CodeBackend {
    func machines() async throws -> [CodeMachine]
    /// Sends one command to a computer and waits for its result (the Mac's `data`).
    func run(agentId: String, action: String, args: [String: CodeJSON]) async throws -> CodeJSON
    /// The session from the account's copy, at once (GET /portal/api/code/sessions/:id/account): with
    /// `beforeId`, the page before that message. nil: this backend has no account copy (the fixture).
    func account(agentId: String, sessionId: String, beforeId: String?) async throws -> Data?
}

extension CodeBackend {
    func account(agentId: String, sessionId: String, beforeId: String?) async throws -> Data? { nil }
}

/// Code mode's calls: the machine list, and each code-remote.ts action as a typed call.
struct CodeAPI {
    let backend: CodeBackend

    static var shared: CodeAPI {
        if CodeFixture.isEnabled { return CodeAPI(backend: CodeFixtureBackend.shared) }
        return CodeAPI(backend: PortalCodeBackend())
    }

    func machines() async throws -> [CodeMachine] {
        try await backend.machines()
    }

    func snapshot(agentId: String, sessionId: String) async throws -> CodeSessionSnapshot {
        let s = try await run(agentId, "snapshot", ["sessionId": .string(sessionId)], as: CodeSessionSnapshot.self)
        // The account's copy answering for an away Mac may be end-to-end encrypted.
        guard s.session.e2eTitle != nil || s.tail.contains(where: { $0.e2e != nil }) else { return s }
        return CodeSessionE2E.open(s, keys: await ChatE2EClient.shared.codeKeyRing(kids: Self.kids(s.tail, title: s.session.e2eTitle)), device: await ChatE2EClient.shared.codeThisDevice())
    }

    /// The session as the account keeps it (owner, 2026-12-02: sessions are account items): at once,
    /// whether its computer is online or not. nil: no account copy here (the fixture).
    func accountSnapshot(agentId: String, sessionId: String) async throws -> CodeAccountRead? {
        guard let data = try await backend.account(agentId: agentId, sessionId: sessionId, beforeId: nil) else { return nil }
        guard var read = try? JSONDecoder().decode(CodeAccountRead.self, from: data) else { throw CodeError.unreadable }
        // End-to-end encrypted: opened here with the account's chat keys (placeholders where it can't).
        if read.snapshot.session.e2eTitle != nil || read.snapshot.tail.contains(where: { $0.e2e != nil }) {
            let keys = await ChatE2EClient.shared.codeKeyRing(kids: Self.kids(read.snapshot.tail, title: read.snapshot.session.e2eTitle))
            read.snapshot = CodeSessionE2E.open(read.snapshot, keys: keys, device: await ChatE2EClient.shared.codeThisDevice())
        }
        return read
    }

    /// The chat keys these envelopes need (a cloud reply's: the one its turn key is wrapped under).
    private static func kids(_ items: [CodeMessage], title: ChatE2EEnvelope? = nil) -> Set<String> {
        Set(items.compactMap { $0.e2e?.chatKid } + [title?.kid].compactMap { $0 })
    }

    /// The computer's live snapshot (running turn, approvals), given up after `seconds`: the account's
    /// copy stays on screen meanwhile, so nothing waits on the computer. nil: it didn't answer in time.
    func liveSnapshot(agentId: String, sessionId: String, within seconds: Double) async throws -> CodeSessionSnapshot? {
        try await withThrowingTaskGroup(of: CodeSessionSnapshot?.self) { group in
            group.addTask { try await snapshot(agentId: agentId, sessionId: sessionId) }
            group.addTask {
                try await Task.sleep(nanoseconds: UInt64(max(0.1, seconds) * 1_000_000_000))
                return nil
            }
            defer { group.cancelAll() }
            return try await group.next() ?? nil
        }
    }

    /// Earlier messages, from the account's copy (the computer when this backend has none).
    func earlierMessages(agentId: String, sessionId: String, beforeId: String?) async throws -> CodeMessagesPage {
        if let beforeId, let data = try await backend.account(agentId: agentId, sessionId: sessionId, beforeId: beforeId) {
            guard let page = try? JSONDecoder().decode(CodeMessagesPage.self, from: data) else { throw CodeError.unreadable }
            guard page.items.contains(where: { $0.e2e != nil }) else { return page }
            return CodeSessionE2E.open(page, keys: await ChatE2EClient.shared.codeKeyRing(kids: Self.kids(page.items)), device: await ChatE2EClient.shared.codeThisDevice())
        }
        return try await messages(agentId: agentId, sessionId: sessionId, beforeId: beforeId)
    }

    func changes(agentId: String, sessionId: String, turnId: String) async throws -> CodeChanges {
        try await run(agentId, "changes", ["sessionId": .string(sessionId), "turnId": .string(turnId)], as: CodeChanges.self)
    }

    func messages(agentId: String, sessionId: String, beforeId: String?) async throws -> CodeMessagesPage {
        var args: [String: CodeJSON] = ["sessionId": .string(sessionId)]
        if let beforeId { args["beforeId"] = .string(beforeId) }
        let page = try await run(agentId, "messages", args, as: CodeMessagesPage.self)
        guard page.items.contains(where: { $0.e2e != nil }) else { return page }
        return CodeSessionE2E.open(page, keys: await ChatE2EClient.shared.codeKeyRing(kids: Self.kids(page.items)), device: await ChatE2EClient.shared.codeThisDevice())
    }

    /// A new session; an empty `projectId` starts it now in a new scratch folder on the Mac (newer Macs).
    func create(agentId: String, projectId: String, title: String?, mode: CodeMode) async throws -> String {
        try await run(agentId, "create", Self.createArgs(projectId: projectId, title: title, mode: mode), as: CodeCreated.self).sessionId
    }

    /// The "create" command's arguments: no projectId at all for a session with no project.
    static func createArgs(projectId: String, title: String?, mode: CodeMode) -> [String: CodeJSON] {
        var args: [String: CodeJSON] = ["mode": .string(mode.rawValue)]
        if !projectId.isEmpty { args["projectId"] = .string(projectId) }
        if let title, !title.isEmpty { args["title"] = .string(String(title.prefix(120))) }
        return args
    }

    func send(agentId: String, sessionId: String, text: String) async throws {
        _ = try await backend.run(agentId: agentId, action: "message", args: ["sessionId": .string(sessionId), "text": .string(text)])
    }

    /// A message for an end-to-end encrypted session whose Mac is away: sealed, and run by the cloud
    /// with a one-time turn key and `cloudHistory` (the session as opened here) when the portal says it
    /// can (`e2eCloud`; docs/chat-e2e.md "Cloud turns"), else kept on the portal for the Mac (its app
    /// opens it when it's back). With no key here, or once the Mac is back, plainly as before.
    func sendEncryptedWhileAway(agentId: String, sessionId: String, conversationId: String, text: String, cloudHistory: [CodeMessage]? = nil) async throws {
        guard let key = await ChatE2EClient.shared.codeSealingKey() else { return try await send(agentId: agentId, sessionId: sessionId, text: text) }
        let cloud = try cloudHistory.map { try CodeSessionE2E.cloudTurn(key: key, conversationId: conversationId, tail: $0, text: text) }
        let args = try CodeSessionE2E.messageArgs(key: key, sessionId: sessionId, conversationId: conversationId, text: text, nowMs: Int64(Date().timeIntervalSince1970 * 1000), cloud: cloud)
        do {
            _ = try await backend.run(agentId: agentId, action: "message", args: args)
        } catch where CodeSessionE2E.macIsBack(error) {
            try await send(agentId: agentId, sessionId: sessionId, text: text)
        }
    }

    /// Rename a session: sealed (`e2eTitle`) when its copy is end-to-end encrypted and its Mac is away.
    func rename(agentId: String, sessionId: String, title: String, sealFor conversationId: String? = nil) async throws {
        let plain: [String: CodeJSON] = ["sessionId": .string(sessionId), "title": .string(String(title.prefix(120)))]
        guard let conversationId, let key = await ChatE2EClient.shared.codeSealingKey() else {
            _ = try await backend.run(agentId: agentId, action: "settings", args: plain)
            return
        }
        do {
            _ = try await backend.run(agentId: agentId, action: "settings", args: try CodeSessionE2E.titleArgs(key: key, sessionId: sessionId, conversationId: conversationId, title: title))
        } catch where CodeSessionE2E.macIsBack(error) {
            _ = try await backend.run(agentId: agentId, action: "settings", args: plain)
        }
    }

    /// "Try with <fallback>": the session's last message again (the Mac sends its own full copy),
    /// this turn only on `model` (a network model); the session keeps its own. Newer Macs only.
    func sendAgain(agentId: String, sessionId: String, text: String, model: String) async throws {
        _ = try await backend.run(agentId: agentId, action: "message", args: Self.againArgs(sessionId: sessionId, text: text, model: model))
    }

    static func againArgs(sessionId: String, text: String, model: String) -> [String: CodeJSON] {
        let shown = String(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(32_000))
        return ["sessionId": .string(sessionId), "text": .string(shown.isEmpty ? "Try again" : shown), "model": .string("network/\(model)"), "again": .bool(true)]
    }

    /// `forSession`: "Allow for this session" (newer Macs): later calls of the same kind run without
    /// asking until the session ends. A plain answer sends no scope.
    func approve(agentId: String, sessionId: String, callId: String, approved: Bool, forSession: Bool = false) async throws {
        var args: [String: CodeJSON] = ["sessionId": .string(sessionId), "callId": .string(callId), "approved": .bool(approved)]
        if approved && forSession { args["scope"] = .string("session") }
        _ = try await backend.run(agentId: agentId, action: "approve", args: args)
    }

    func cancel(agentId: String, sessionId: String) async throws {
        _ = try await backend.run(agentId: agentId, action: "cancel", args: ["sessionId": .string(sessionId)])
    }

    func undo(agentId: String, sessionId: String, turnId: String?) async throws {
        var args: [String: CodeJSON] = ["sessionId": .string(sessionId)]
        if let turnId { args["turnId"] = .string(turnId) }
        _ = try await backend.run(agentId: agentId, action: "undo", args: args)
    }

    /// Approves a plan and carries on in `mode` (Ask or Accept edits).
    func approvePlan(agentId: String, sessionId: String, mode: CodeMode) async throws {
        _ = try await backend.run(agentId: agentId, action: "plan", args: ["sessionId": .string(sessionId), "mode": .string(mode == .autoEdits ? "auto-edits" : "ask")])
    }

    /// Full access goes through only with `confirmFull` (after the confirm alert); the Mac refuses
    /// it otherwise ("confirm_full").
    func setMode(agentId: String, sessionId: String, mode: CodeMode, confirmFull: Bool = false) async throws {
        var args: [String: CodeJSON] = ["sessionId": .string(sessionId), "mode": .string(mode.rawValue)]
        if mode == .full && confirmFull { args["confirmFull"] = .bool(true) }
        _ = try await backend.run(agentId: agentId, action: "settings", args: args)
    }

    /// The session's model (later turns), as the web and the desktop set it: `choice` is the Chat
    /// model picker's (nil: Auto).
    func setModel(agentId: String, sessionId: String, choice: String?) async throws {
        _ = try await backend.run(agentId: agentId, action: "settings", args: ["sessionId": .string(sessionId), "model": .string(CodeModelChoice.sessionModel(choice))])
    }

    func unqueue(agentId: String, sessionId: String, queuedId: String) async throws {
        _ = try await backend.run(agentId: agentId, action: "unqueue", args: ["sessionId": .string(sessionId), "queuedId": .string(queuedId)])
    }

    /// Stop one background task: a command, a helper, a queued message, or the turn (the same right as Stop).
    func stopTask(agentId: String, sessionId: String, taskId: String) async throws {
        _ = try await backend.run(agentId: agentId, action: "stop_task", args: ["sessionId": .string(sessionId), "taskId": .string(taskId)])
    }

    /// Fast-forward the Mac's checkout to its remote branch (refused with the reason when it isn't safe).
    func updateCheckout(agentId: String, sessionId: String) async throws {
        _ = try await backend.run(agentId: agentId, action: "update_checkout", args: ["sessionId": .string(sessionId)])
    }

    /// Put the session's saved changes back into the Mac's folder (all or nothing).
    func restoreChanges(agentId: String, sessionId: String) async throws {
        _ = try await backend.run(agentId: agentId, action: "restore_changes", args: ["sessionId": .string(sessionId)])
    }

    private func run<T: Decodable>(_ agentId: String, _ action: String, _ args: [String: CodeJSON], as: T.Type) async throws -> T {
        let data = try await backend.run(agentId: agentId, action: action, args: args)
        do {
            return try data.decode(T.self)
        } catch {
            throw CodeError.unreadable
        }
    }
}

/// The portal: POST a command, then poll its result every ~0.7 s for up to ~30 s.
struct PortalCodeBackend: CodeBackend {
    var portal: URL = APIClient.shared.config.portalBaseURL
    var pollInterval: UInt64 = 700_000_000
    var maxWait: TimeInterval = 30

    func machines() async throws -> [CodeMachine] {
        let r = try await raw("/portal/api/code/machines")
        guard (200...299).contains(r.status) else { throw Self.error(status: r.status, data: r.data) }
        guard let decoded = try? JSONDecoder().decode(CodeMachinesResponse.self, from: r.data) else { throw CodeError.unreadable }
        return decoded.machines
    }

    func run(agentId: String, action: String, args: [String: CodeJSON]) async throws -> CodeJSON {
        var body = args
        body["action"] = .string(action)
        let agent = agentId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? agentId
        let r = try await raw("/portal/api/code/\(agent)/commands", method: "POST", body: CodeJSON.object(body))
        guard (200...299).contains(r.status) else { throw Self.error(status: r.status, data: r.data) }
        // A portal may answer at once with the finished state; otherwise it hands back a command id.
        if let inline = try? JSONDecoder().decode(CodeCommandState.self, from: r.data), inline.isFinished, inline.result != nil || inline.status != "done" {
            return try inline.outcome().get()
        }
        guard let accepted = try? JSONDecoder().decode(CodeCommandAccepted.self, from: r.data), let commandId = accepted.commandId else {
            throw CodeError.unreadable
        }
        let deadline = Date().addingTimeInterval(maxWait)
        while Date() < deadline {
            try await Task.sleep(nanoseconds: pollInterval)
            let s = try await raw("/portal/api/code/commands/\(commandId)")
            if s.status == 404 { throw CodeError.expired }
            guard (200...299).contains(s.status) else { throw Self.error(status: s.status, data: s.data) }
            guard let state = try? JSONDecoder().decode(CodeCommandState.self, from: s.data) else { throw CodeError.unreadable }
            if state.isFinished { return try state.outcome().get() }
        }
        throw CodeError.timedOut
    }

    func account(agentId: String, sessionId: String, beforeId: String?) async throws -> Data? {
        let session = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
        var query = [URLQueryItem(name: "agentId", value: agentId)]
        if let beforeId { query.append(URLQueryItem(name: "beforeId", value: beforeId)) }
        let r = try await raw("/portal/api/code/sessions/\(session)/account", query: query)
        guard (200...299).contains(r.status) else { throw Self.error(status: r.status, data: r.data) }
        return r.data
    }

    private func raw(_ path: String, method: String = "GET", body: Encodable? = nil, query: [URLQueryItem] = []) async throws -> (status: Int, data: Data) {
        do {
            return try await APIClient.shared.requestRaw(baseURL: portal, path: path, method: method, body: body, query: query)
        } catch is CancellationError {
            throw CancellationError()
        } catch let e as URLError where e.code == .cancelled {
            throw CancellationError()
        } catch {
            throw CodeError.network(error.localizedDescription)
        }
    }

    /// A non-2xx answer as a CodeError: its `error` code first, the HTTP status otherwise.
    static func error(status: Int, data: Data) -> CodeError {
        let body = try? JSONDecoder().decode(CodeCommandAccepted.self, from: data)
        return CodeError.from(code: body?.error, message: body?.message, status: status)
    }
}

/// The machine list, shared by the Code screens and the drawer.
@MainActor
final class CodeStore: ObservableObject {
    @Published private(set) var machines: [CodeMachine] = []
    @Published private(set) var loaded = false
    @Published private(set) var loading = false
    @Published private(set) var error: String?

    let api: CodeAPI

    init(api: CodeAPI = .shared) {
        self.api = api
    }

    func machine(_ agentId: String) -> CodeMachine? {
        machines.first { $0.agentId == agentId }
    }

    private var inflight: Task<Void, Never>?

    /// Fetches the list once even when several screens ask at the same time. The fetch is not tied
    /// to the asking view's task, so a screen that goes away doesn't cancel it for the others.
    func refresh() async {
        if let inflight {
            await inflight.value
            return
        }
        let task = Task { await load() }
        inflight = task
        await task.value
        inflight = nil
    }

    private func load() async {
        loading = true
        defer { loading = false }
        do {
            machines = try await api.machines()
            error = nil
        } catch {
            self.error = (error as? CodeError)?.sentence ?? error.localizedDescription
        }
        loaded = true
    }

    func refreshInBackground() {
        Task { await refresh() }
    }
}

/// Wording and checks for New session.
enum CodeHomeCopy {
    static let updateForNoProject = "Update EdgeCoder on this Mac to start without a project, or pick a project."

    /// A Mac from before sessions without a project refuses the command as malformed.
    static func isOldMacRefusal(_ e: CodeError) -> Bool {
        switch e.kind {
        case .badRequest: return true
        case .refused(let code, _): return code == "invalid_request" || code == "malformed"
        default: return false
        }
    }
}

// MARK: - End-to-end encrypted session copies (docs/chat-e2e.md)

/// A Code session's account copy when the account's chats are end-to-end encrypted: its Mac's app
/// seals every message and the title exactly like a synced chat (same envelope, AAD and labels), so
/// the portal stores ciphertext and this iPhone opens it with the chat keys it already holds. What
/// can't be opened (no key, tampered) keeps the portal's placeholder.
enum CodeSessionE2E {
    typealias Keys = (String) -> ChatE2EKey?

    /// The plaintext an envelope holds: the message's text and its transcript fields.
    private struct Body: Decodable {
        let content: String
        let extra: [String: CodeJSON]?
    }

    /// Every encrypted item opened (the portal's items() mapping, code-failover.ts); others unchanged.
    static func open(_ items: [CodeMessage], conversationId: String?, keys: Keys, device: ChatE2EThisDevice? = nil) -> [CodeMessage] {
        guard let conversationId, items.contains(where: { $0.e2e != nil }) else { return items }
        return items.map { openOne($0, conversationId: conversationId, keys: keys, device: device) ?? $0 }
    }

    /// The snapshot with its messages and title opened.
    static func open(_ s: CodeSessionSnapshot, keys: Keys, device: ChatE2EThisDevice? = nil) -> CodeSessionSnapshot {
        guard let cid = s.conversationId else { return s }
        var out = s
        out.tail = open(s.tail, conversationId: cid, keys: keys, device: device)
        if let env = s.session.e2eTitle, let data = try? ChatE2ECrypto.decryptField(keys: keys, conversationId: cid, field: "title", envelope: env),
           let title = try? JSONDecoder().decode(String.self, from: data), !title.isEmpty {
            out.session.title = FilesNote.sessionTitle(String(title.prefix(200)))
        }
        return out
    }

    static func open(_ page: CodeMessagesPage, keys: Keys, device: ChatE2EThisDevice? = nil) -> CodeMessagesPage {
        var out = page
        out.items = open(page.items, conversationId: page.conversationId, keys: keys, device: device)
        return out
    }

    /// One item opened and mapped as the portal maps a plaintext one; nil when it can't be opened.
    static func openOne(_ m: CodeMessage, conversationId: String, keys: Keys, device: ChatE2EThisDevice? = nil) -> CodeMessage? {
        guard let env = m.e2e, let role = m.e2eRole, let t = env.t, env.v == 1,
              let key = try? ChatE2ECrypto.messageKey(keys: keys, conversationId: conversationId, role: role, envelope: env, device: device) else { return nil }
        let aad = ChatE2ECrypto.messageAad(conversationId: conversationId, messageId: m.id, updatedAtMs: t, role: role, kid: env.kid)
        guard let plain = try? ChatE2ECrypto.open(key.enc, n: env.n, c: env.c, aad: aad),
              let body = try? JSONDecoder().decode(Body.self, from: plain) else { return nil }
        let x = body.extra ?? [:]
        let long = body.content.count > 4_000
        var item: [String: CodeJSON] = [
            "id": .string(m.id),
            "role": .string(role == "system" || x["note"] == .bool(true) ? "event" : role),
            "content": .string(long ? String(body.content.prefix(3_999)) + "\u{2026}" : body.content),
            "at": .number(m.at),
        ]
        if x["ranIn"] == .string("cloud") { item["by"] = .string("remote"); item["ranIn"] = .string("cloud") }
        if case .string(let t)? = x["turnId"] { item["turnId"] = .string(t) }
        if case .array(let steps)? = x["steps"] { item["steps"] = .array(Array(steps.prefix(50))) }
        if case .string(let by)? = x["by"], role == "user" { item["by"] = .string(by) }
        // A web turn (docs/chat-e2e.md "Web turns"): shown as sent from the web.
        if env.kid.hasPrefix("w_"), role == "user" { item["by"] = .string("web") }
        if case .array(let files)? = x["changedFiles"] {
            item["changedFiles"] = .array(Array(files.filter { if case .string = $0 { return true } else { return false } }.prefix(50)))
        }
        if x["undone"] == .bool(true) { item["undone"] = .bool(true) }
        if x["plan"] == .bool(true) { item["plan"] = .bool(true) }
        if case .number(let a)? = x["answerAt"], !long { item["answerAt"] = .number(a) }
        guard let data = try? JSONEncoder().encode(CodeJSON.object(item)) else { return nil }
        return try? JSONDecoder().decode(CodeMessage.self, from: data)
    }

    // MARK: writes while the Mac is away

    /// A message sealed for the portal to keep for the Mac (the Mac's app opens it when it's back):
    /// the "message" command's arguments, with no `text`.
    /// `cloud`: the cloud runs it (cloudTurn); the message itself stays sealed under the chat key.
    static func messageArgs(key: ChatE2EKey, sessionId: String, conversationId: String, text: String, nowMs: Int64, messageId: String = "cq-\(UUID().uuidString.lowercased())", cloud: CodeJSON? = nil) throws -> [String: CodeJSON] {
        let env = try ChatE2ECrypto.encryptMessage(key, conversationId: conversationId, messageId: messageId, role: "user", updatedAtMs: nowMs, content: String(text.prefix(32_000)), extra: nil)
        var args: [String: CodeJSON] = ["sessionId": .string(sessionId), "e2e": .object(["messageId": .string(messageId), "createdAtMs": .number(Double(nowMs)), "envelope": try json(env)])]
        if let cloud { args["cloud"] = cloud }
        return args
    }

    // MARK: cloud turns (docs/chat-e2e.md "Cloud turns")

    /// The portal's limits on a cloud turn's history (e2e-turn.ts turnHistory), in UTF-16 units as it counts.
    static let cloudHistoryMessages = 40
    static let cloudMessageChars = 32_000
    static let cloudTotalChars = 400_000
    /// The portal's placeholder for a sealed message's content (never history).
    static let placeholderPrefix = "[End-to-end encrypted"

    /// What the cloud reads (desktop cloudTurnFor): the session's user and assistant turns as opened
    /// here, newest last, ending with `text`; each cut to 32,000 characters, the last 40, then the
    /// oldest dropped while they hold more than 400,000.
    static func cloudHistory(_ tail: [CodeMessage], text: String) -> [(role: String, content: String)] {
        let earlier = tail
            .filter { ($0.role == "user" || $0.role == "assistant") && $0.e2e == nil && !$0.content.isEmpty && !$0.content.hasPrefix(placeholderPrefix) }
            .map { (role: $0.role, content: utf16Prefix($0.content, cloudMessageChars)) }
        var history = Array((earlier + [(role: "user", content: utf16Prefix(text, cloudMessageChars))]).suffix(cloudHistoryMessages))
        var total = history.reduce(0) { $0 + $1.content.utf16.count }
        while history.count > 1, total > cloudTotalChars { total -= history.removeFirst().content.utf16.count }
        return history
    }

    /// The `cloud` part of a sealed message: a new turn key (raw, for the portal this turn only),
    /// it wrapped under the current chat key, and the history.
    static func cloudTurn(key: ChatE2EKey, conversationId: String, tail: [CodeMessage], text: String) throws -> CodeJSON {
        let (turn, wrap) = try ChatE2ECrypto.newTurnKey(key, conversationId: conversationId)
        return .object([
            "turnKid": .string(turn.kid),
            "turnKey": .string(ChatE2ECrypto.b64u(turn.raw)),
            "wrap": try JSONDecoder().decode(CodeJSON.self, from: JSONEncoder().encode(wrap)),
            "history": .array(cloudHistory(tail, text: text).map { .object(["role": .string($0.role), "content": .string($0.content)]) }),
        ])
    }

    /// At most `max` UTF-16 units, never splitting a character.
    private static func utf16Prefix(_ s: String, _ max: Int) -> String {
        guard s.utf16.count > max else { return s }
        var n = 0
        return String(s.prefix(while: { ch in n += ch.utf16.count; return n <= max }))
    }

    /// A new title sealed like a chat's (`e2eTitle` in "settings" instead of `title`).
    static func titleArgs(key: ChatE2EKey, sessionId: String, conversationId: String, title: String) throws -> [String: CodeJSON] {
        let env = try ChatE2ECrypto.encryptField(key, conversationId: conversationId, field: "title", value: String(title.prefix(120)))
        return ["sessionId": .string(sessionId), "e2eTitle": try json(env)]
    }

    private static func json(_ env: ChatE2EEnvelope) throws -> CodeJSON {
        try JSONDecoder().decode(CodeJSON.self, from: JSONEncoder().encode(env))
    }

    /// The generic line older portals leave to the app (their E2E_AWAY_TEXT; no machine names). Newer
    /// portals say the session's own reason (`e2eAway`), which `awayLine(for:)` shows instead.
    static let awayLine = "End-to-end encrypted: new turns run when its computer is back."

    /// The line while an encrypted session's Mac is away and the cloud can't run it: the portal's
    /// reason and fix ("Runs when its computer is back: connect GitHub to continue in the cloud"),
    /// else the generic line. nil when the cloud runs it (`e2eCloud`).
    static func awayLine(for info: CodeSessionInfo) -> String? {
        if info.e2eCloud { return nil }
        return info.e2eAway ?? awayLine
    }

    /// A fix the app can open for that reason: Connect GitHub (on the web) when the account never connected it.
    static func needsGitHub(_ info: CodeSessionInfo) -> Bool {
        !info.e2eCloud && info.e2eCloudBlock == "no_token"
    }

    /// Said when its computer never sent the account a copy: its earlier messages are on that computer
    /// (not lost, and not waiting here), and show once it's back.
    static let notSyncedLine = "Earlier messages are on its computer and show here when it's back."

    /// The portal refused the sealed write because the Mac is back: send it plainly to the Mac.
    static func macIsBack(_ error: Error) -> Bool {
        if case .refused(let code, _)? = (error as? CodeError)?.kind { return code == "agent_connected" }
        return false
    }

    /// The portal refused a plain message: the session is end-to-end encrypted (its copy read as
    /// plain before, e.g. one its Mac never synced). The app seals it and sends it again.
    static func needsSealing(_ error: Error) -> Bool {
        if case .refused(let code, _)? = (error as? CodeError)?.kind { return code == "e2e" }
        return false
    }
}
