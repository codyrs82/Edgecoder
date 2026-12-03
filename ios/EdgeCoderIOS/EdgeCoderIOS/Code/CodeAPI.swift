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
        try await run(agentId, "snapshot", ["sessionId": .string(sessionId)], as: CodeSessionSnapshot.self)
    }

    /// The session as the account keeps it (owner, 2026-12-02: sessions are account items): at once,
    /// whether its computer is online or not. nil: no account copy here (the fixture).
    func accountSnapshot(agentId: String, sessionId: String) async throws -> CodeAccountRead? {
        guard let data = try await backend.account(agentId: agentId, sessionId: sessionId, beforeId: nil) else { return nil }
        guard let read = try? JSONDecoder().decode(CodeAccountRead.self, from: data) else { throw CodeError.unreadable }
        return read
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
            return page
        }
        return try await messages(agentId: agentId, sessionId: sessionId, beforeId: beforeId)
    }

    func changes(agentId: String, sessionId: String, turnId: String) async throws -> CodeChanges {
        try await run(agentId, "changes", ["sessionId": .string(sessionId), "turnId": .string(turnId)], as: CodeChanges.self)
    }

    func messages(agentId: String, sessionId: String, beforeId: String?) async throws -> CodeMessagesPage {
        var args: [String: CodeJSON] = ["sessionId": .string(sessionId)]
        if let beforeId { args["beforeId"] = .string(beforeId) }
        return try await run(agentId, "messages", args, as: CodeMessagesPage.self)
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
