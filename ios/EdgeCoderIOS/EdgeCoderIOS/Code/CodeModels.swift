import Foundation

// Code mode: coding sessions on the user's own computers, driven through the portal.
//
//   GET  /portal/api/code/machines                  -> CodeMachinesResponse
//   POST /portal/api/code/{agentId}/commands        { action, ...args } -> 202 { commandId }
//   GET  /portal/api/code/commands/{commandId}      -> CodeCommandState
//
// A command's result is what the Mac's src/apps/ide/code-remote.ts answers. Every type here decodes
// leniently: unknown fields are ignored and anything the Mac or portal may leave out is optional or
// has a default, so an older or newer desktop app doesn't break the screen.

// MARK: - Lenient decoding

extension KeyedDecodingContainer {
    /// The value, or `fallback` when the key is missing, null, or of another type.
    func lenient<T: Decodable>(_ key: Key, _ fallback: T) -> T {
        ((try? decodeIfPresent(T.self, forKey: key)) ?? nil) ?? fallback
    }

    /// The value, or nil when the key is missing, null, or of another type.
    func lenient<T: Decodable>(_ key: Key) -> T? {
        (try? decodeIfPresent(T.self, forKey: key)) ?? nil
    }

    /// A list; elements that don't decode are skipped instead of failing the whole list.
    func lenientList<T: Decodable>(_ key: Key) -> [T] {
        guard let items = (try? decodeIfPresent([LenientItem<T>].self, forKey: key)) ?? nil else { return [] }
        return items.compactMap(\.value)
    }
}

/// Decodes one list element without throwing.
struct LenientItem<T: Decodable>: Decodable {
    let value: T?
    init(from decoder: Decoder) throws {
        value = try? T(from: decoder)
    }
}

/// Any JSON value (a command's result is unwrapped and re-decoded into the action's type).
enum CodeJSON: Codable, Equatable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([CodeJSON])
    case object([String: CodeJSON])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([CodeJSON].self) { self = .array(a) }
        else if let o = try? c.decode([String: CodeJSON].self) { self = .object(o) }
        else { self = .null }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let b): try c.encode(b)
        case .number(let n): try c.encode(n)
        case .string(let s): try c.encode(s)
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        }
    }

    subscript(key: String) -> CodeJSON? {
        if case .object(let o) = self { return o[key] }
        return nil
    }

    var string: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    /// Re-decodes this value as `T`.
    func decode<T: Decodable>(_ type: T.Type) throws -> T {
        let data = try JSONEncoder().encode(self)
        return try JSONDecoder().decode(T.self, from: data)
    }
}

// MARK: - Machines (portal)

enum CodeControls: String, Decodable {
    /// "Code from your phone" is off on that computer.
    case off
    /// The phone may look but not drive.
    case view
    case on

    init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = CodeControls(rawValue: raw) ?? .off
    }
}

struct CodeMachinesResponse: Decodable {
    let machines: [CodeMachine]

    enum CodingKeys: String, CodingKey { case machines }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        machines = c.lenientList(.machines)
    }
}

struct CodeMachine: Decodable, Identifiable, Equatable {
    let agentId: String
    let name: String
    let online: Bool
    let controls: CodeControls
    let projects: [CodeProject]
    let sessions: [CodeSessionSummary]
    let updatedAtMs: Double?
    /// The hosted cloud machine (portal `hosting: "cloud"`) rather than one of your computers.
    let isCloud: Bool
    /// The portal's status line for its sessions (`runner.text`, docs/cloud-workspaces.md): never "offline".
    let runnerText: String?

    var id: String { agentId }

    /// What a session row says while this computer is away (never the machine's name).
    var awayText: String { runnerText ?? "Waiting for its desktop app" }

    /// What the machine list says under its name.
    enum Availability: Equatable {
        case ready, viewOnly, off, offline
    }

    var availability: Availability {
        if !online { return .offline }
        switch controls {
        case .on: return .ready
        case .view: return .viewOnly
        case .off: return .off
        }
    }

    var canDrive: Bool { availability == .ready }
    /// Messages to this session are taken now: its computer is here, or the portal takes them while
    /// it's away (the cloud runs them, or keeps them for when it's back).
    func canMessage(_ sessionId: String) -> Bool {
        canDrive || (!online && controls == .on && sessions.first { $0.sessionId == sessionId }?.canMessage == true)
    }
    /// Sessions can be read (snapshot, changes) from a machine that is online and not off.
    var canRead: Bool { availability == .ready || availability == .viewOnly }

    func project(_ id: String) -> CodeProject? { projects.first { $0.projectId == id } }

    enum CodingKeys: String, CodingKey { case agentId, name, online, controls, projects, sessions, updatedAtMs, hosting, runner }
    private struct Runner: Decodable { let text: String? }

    init(agentId: String, name: String, online: Bool, controls: CodeControls, projects: [CodeProject] = [], sessions: [CodeSessionSummary] = [], updatedAtMs: Double? = nil, isCloud: Bool = false, runnerText: String? = nil) {
        self.isCloud = isCloud
        self.runnerText = runnerText
        self.agentId = agentId
        self.name = name
        self.online = online
        self.controls = controls
        self.projects = projects
        self.sessions = sessions
        self.updatedAtMs = updatedAtMs
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        agentId = try c.decode(String.self, forKey: .agentId)
        let n: String = c.lenient(.name, "")
        name = n.isEmpty ? "Computer" : n
        online = c.lenient(.online, false)
        controls = c.lenient(.controls, .off)
        projects = c.lenientList(.projects)
        sessions = c.lenientList(.sessions)
        updatedAtMs = c.lenient(.updatedAtMs)
        isCloud = (c.lenient(.hosting, "") as String) == "cloud"
        runnerText = (try? c.decodeIfPresent(Runner.self, forKey: .runner))?.text.flatMap { $0.isEmpty ? nil : $0 }
    }
}

/// A folder trusted on that computer (workspace-trust.ts TrustedProject). No paths: only names.
struct CodeProject: Decodable, Identifiable, Equatable {
    let projectId: String
    let name: String
    let parent: String
    let branch: String?
    /// The folder's GitHub repository (owner/repo). A cloud session's project without one has no repo yet.
    let remote: String?

    var id: String { projectId }

    enum CodingKeys: String, CodingKey { case projectId, name, parent, branch, remote }

    init(projectId: String, name: String, parent: String = "", branch: String? = nil, remote: String? = nil) {
        self.projectId = projectId
        self.name = name
        self.parent = parent
        self.branch = branch
        self.remote = remote
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        projectId = try c.decode(String.self, forKey: .projectId)
        name = c.lenient(.name, "")
        parent = c.lenient(.parent, "")
        branch = c.lenient(.branch)
        remote = c.lenient(.remote)
    }
}

enum CodeSessionStatus: String, Decodable {
    /// queued: a message waits to run (its Mac away: the cloud takes it after a short wait, or it's
    /// kept for when its Mac is back). Never "Idle" while something is on its way.
    case idle, running, waiting, queued

    init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = CodeSessionStatus(rawValue: raw) ?? .idle
    }

    var label: String {
        switch self {
        case .idle: return "Idle"
        case .running: return "Running"
        case .waiting: return "Waiting for you"
        case .queued: return "Queued"
        }
    }

    /// Running or waiting: the session view keeps refreshing (a queued message is watched by CodeTurnWatch).
    var isActive: Bool { self == .running || self == .waiting }
}

/// One session in the portal's machine list.
struct CodeSessionSummary: Decodable, Identifiable, Equatable {
    let sessionId: String
    let projectId: String
    let title: String
    let status: CodeSessionStatus
    let updatedAtMs: Double
    let pendingApprovals: Int
    /// "phone" or "mac".
    let startedFrom: String
    /// ask | auto-edits | plan | auto | full (newer portals; nil otherwise).
    let mode: String?
    /// While its computer is away, the portal's `runner` for this session: "cloud" when it runs in
    /// the cloud, and whether messages are taken (the cloud runs them, or keeps them for the Mac).
    let runnerState: String?
    let runnerText: String?
    let canMessage: Bool

    var id: String { sessionId }

    /// The row's line while its computer is away: the session's own status, or the cloud running it;
    /// never a waiting line (owner, 2026-12-02: nothing waits on the desktop).
    var awayLine: String {
        if runnerState == "cloud", let t = runnerText, !t.isEmpty { return t }
        return statusLine
    }
    var updatedAt: Date { Date(timeIntervalSince1970: updatedAtMs / 1000) }

    enum CodingKeys: String, CodingKey { case sessionId, projectId, title, status, updatedAtMs, pendingApprovals, startedFrom, mode, runner }
    private struct Runner: Decodable { let state: String?; let text: String?; let canMessage: Bool? }

    init(sessionId: String, projectId: String, title: String, status: CodeSessionStatus = .idle, updatedAtMs: Double = 0, pendingApprovals: Int = 0, startedFrom: String = "phone", mode: String? = nil, runnerState: String? = nil, runnerText: String? = nil, canMessage: Bool = false) {
        self.runnerState = runnerState
        self.runnerText = runnerText
        self.canMessage = canMessage
        self.sessionId = sessionId
        self.projectId = projectId
        self.title = FilesNote.sessionTitle(title)
        self.status = status
        self.updatedAtMs = updatedAtMs
        self.pendingApprovals = pendingApprovals
        self.startedFrom = startedFrom
        self.mode = mode
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = try c.decode(String.self, forKey: .sessionId)
        projectId = c.lenient(.projectId, "")
        // Never the run's "(Files used so far …)" note (FilesNote).
        title = FilesNote.sessionTitle(c.lenient(.title, ""))
        status = c.lenient(.status, .idle)
        updatedAtMs = c.lenient(.updatedAtMs, 0)
        pendingApprovals = c.lenient(.pendingApprovals, 0)
        startedFrom = c.lenient(.startedFrom, "mac")
        let m: String? = c.lenient(.mode)
        mode = (m?.isEmpty ?? true) ? nil : m
        let r = try? c.decodeIfPresent(Runner.self, forKey: .runner)
        runnerState = r?.state
        runnerText = r?.text.flatMap { $0.isEmpty ? nil : $0 }
        canMessage = r?.canMessage ?? false
    }

    /// The mode's short label for the session row ("Accept edits"), when the portal sent one.
    var modeLabel: String? { mode.map { CodeMode(rawValue: $0)?.label ?? $0.capitalized } }

    /// "Running · 1 approval waiting".
    var statusLine: String {
        var parts = [status.label]
        if pendingApprovals > 0 { parts.append(pendingApprovals == 1 ? "1 approval waiting" : "\(pendingApprovals) approvals waiting") }
        return parts.joined(separator: " · ")
    }
}

// MARK: - Session modes

/// A session's permission modes. The phone may pick Manual, Accept edits and Plan on any Mac; Auto
/// and Full access only where the session says `remoteModes` (Full access after a confirm). A new
/// session starts in one of `basic` (the Mac refuses "create" in Full access).
enum CodeMode: String, CaseIterable, Identifiable {
    case ask
    case autoEdits = "auto-edits"
    case plan
    case auto
    case full

    var id: String { rawValue }

    /// The modes every Mac takes from the phone (and the new-session picker).
    static let basic: [CodeMode] = [.ask, .autoEdits, .plan]

    /// The modes the session's mode picker offers.
    static func choices(remoteModes: Bool) -> [CodeMode] {
        remoteModes ? allCases : basic
    }

    /// Auto or Full access: only a Mac that says `remoteModes` takes these from the phone.
    var needsRemoteModes: Bool { self == .auto || self == .full }

    var label: String {
        switch self {
        case .ask: return "Manual"
        case .autoEdits: return "Accept edits"
        case .plan: return "Plan"
        case .auto: return "Auto"
        case .full: return "Full access"
        }
    }

    var explanation: String {
        switch self {
        case .ask: return "Asks before every edit and command."
        case .autoEdits: return "Edits files without asking; still asks before commands."
        case .plan: return "Writes a plan first; nothing changes until you approve it."
        case .auto: return "Runs safe commands and edits on its own; risky ones still ask."
        case .full: return "Never asks, except hard refusals: runs commands, edits, installs and pushes on its own."
        }
    }

    static let fullAccessConfirmTitle = "Turn on Full access?"
    static let fullAccessConfirmMessage = "Full access runs every command without asking, except hard refusals (sudo, wiping a disk or the project, piping a download into a shell, writing secrets). It applies to this session only and is noted in the session with who turned it on."

    /// The label for any mode a session reports: the session's own setting, wherever it is kept (on
    /// a Mac without `remoteModes`, Auto and Full access are shown but can't be picked here).
    static func label(for raw: String, remoteModes: Bool = false) -> String {
        guard let m = CodeMode(rawValue: raw) else { return raw.capitalized }
        return m.label
    }
}

// MARK: - Snapshot (code-remote.ts RemoteSessionSnapshot)

struct CodeToolStep: Decodable, Equatable {
    let tool: String
    let detail: String
    /// ok | error | pending | denied | running
    let status: String
    /// Ran in the Mac's OS sandbox (Auto mode): project-only writes, no network.
    let sandboxed: Bool

    enum CodingKeys: String, CodingKey { case tool, detail, status, sandboxed }
    init(tool: String, detail: String, status: String, sandboxed: Bool = false) {
        self.tool = tool
        self.detail = detail
        self.status = status
        self.sandboxed = sandboxed
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tool = c.lenient(.tool, "tool")
        detail = c.lenient(.detail, "")
        status = c.lenient(.status, "ok")
        sandboxed = (try? c.decodeIfPresent(Bool.self, forKey: .sandboxed)) == true
    }
}

struct CodeMessage: Decodable, Identifiable, Equatable {
    let id: String
    /// user | assistant | note
    let role: String
    let content: String
    let at: Double
    let by: String?
    let turnId: String?
    let changedFiles: [String]
    let undone: Bool
    let plan: Bool
    let steps: [CodeToolStep]
    /// Where the final answer starts in `content` (UTF-16 offset, newer Macs); the text before it is
    /// the model's notes between tool calls.
    let answerAt: Int?
    /// "cloud": the cloud ran this turn (the portal's cloud-served messages); nil: the desktop.
    let ranIn: String?
    /// End-to-end encrypted in the account's copy (docs/chat-e2e.md): `content` is the portal's
    /// placeholder until CodeSessionE2E opens it; `e2eRole` is the stored role the envelope is bound to.
    let e2e: ChatE2EEnvelope?
    let e2eRole: String?

    enum CodingKeys: String, CodingKey { case id, role, content, at, by, turnId, changedFiles, undone, plan, steps, answerAt, ranIn, e2e, e2eRole }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.lenient(.id, UUID().uuidString)
        role = c.lenient(.role, "note")
        content = c.lenient(.content, "")
        at = c.lenient(.at, 0)
        by = c.lenient(.by)
        turnId = c.lenient(.turnId)
        changedFiles = c.lenient(.changedFiles, [])
        undone = c.lenient(.undone, false)
        plan = c.lenient(.plan, false)
        steps = c.lenientList(.steps)
        answerAt = c.lenient(.answerAt)
        ranIn = c.lenient(.ranIn)
        e2e = c.lenient(.e2e)
        e2eRole = c.lenient(.e2eRole)
    }

    /// The notes folded with the steps, and the final answer.
    var parts: CodeReplyParts { CodeReplyParts.split(content, answerAt: answerAt, hasSteps: !steps.isEmpty, running: false) }
}

struct CodeApproval: Decodable, Identifiable, Equatable {
    let callId: String
    let tool: String
    /// One line: the file, the commit message.
    let detail: String
    /// run_shell: the whole command.
    let command: String?
    /// False: shown, but it must be approved on the Mac.
    let approvable: Bool
    let message: String?
    /// "Allow for this session" may answer it: what later calls it lets run without asking.
    let allowSession: String?

    var id: String { callId }

    enum CodingKeys: String, CodingKey { case callId, tool, detail, command, approvable, message, allowSession }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        callId = try c.decode(String.self, forKey: .callId)
        tool = c.lenient(.tool, "tool")
        detail = c.lenient(.detail, "")
        command = c.lenient(.command)
        approvable = c.lenient(.approvable, false)
        message = c.lenient(.message)
        let a: String? = c.lenient(.allowSession)
        allowSession = (a?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) ? nil : a
    }

    /// The caption under "Allow for this session".
    var allowSessionCaption: String? {
        allowSession.map { "Also runs \($0) without asking until this session ends." }
    }

    /// The text the card shows in full: the command for run_shell, the detail otherwise.
    var fullText: String {
        if let command, !command.isEmpty { return command }
        return detail
    }
}

struct CodeQueuedMessage: Decodable, Identifiable, Equatable {
    let id: String
    let text: String
    let by: String?
    let label: String?

    enum CodingKeys: String, CodingKey { case id, text, by, label }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        text = c.lenient(.text, "")
        by = c.lenient(.by)
        label = c.lenient(.label)
    }
}

/// How far the Mac's checkout is behind its remote branch (code-remote.ts RemoteSessionSummary.checkout).
struct CodeCheckoutInfo: Decodable, Equatable {
    let behind: Int
    let base: String
    /// Why Update can't fast-forward now (uncommitted changes, diverged, detached); nil when it can.
    let blocker: String?

    enum CodingKeys: String, CodingKey { case behind, base, blocker }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        behind = c.lenient(.behind, 0)
        base = c.lenient(.base, "")
        blocker = c.lenient(.blocker)
    }
}

/// The session header in a snapshot (code-remote.ts RemoteSessionSummary).
struct CodeSessionInfo: Decodable, Equatable {
    let id: String
    /// The title the snapshot gives, or (end-to-end encrypted) the one CodeSessionE2E opened from `e2eTitle`.
    var title: String
    let projectId: String
    let projectName: String
    let branch: String?
    let model: String
    /// ask | auto-edits | plan | auto | full
    let mode: String
    let origin: String?
    let running: Bool
    let pending: Int
    let queued: Int
    let cSats: Double
    let updatedAt: Double
    /// This Mac takes Auto / Full access and "Allow for this session" from the phone.
    let remoteModes: Bool
    /// What this session runs without asking ("npm test commands").
    let allowances: [String]
    /// This Mac (or the cloud) lists background tasks and stops one from here ("stop_task").
    let stopsTasks: Bool
    /// This Mac takes "update_checkout" and "restore_changes" from here.
    let checkoutActions: Bool
    /// The Mac's checkout is behind its remote branch (last check), and why Update can't run now.
    let checkout: CodeCheckoutInfo?
    /// Files of the session's saved changes that the Mac's folder lost ("Restore session changes").
    let lostFiles: Int
    /// This Mac takes a per-turn model with a message ("Try with <fallback>", CodeCapacityFallback).
    let turnModel: Bool
    /// The model that offer names: the default cloud model in the Mac's catalog (newer Macs).
    let fallbackModel: String?
    /// The account's copy is end-to-end encrypted (the portal's read); `e2eTitle`: its sealed title.
    let e2e: Bool
    let e2eTitle: ChatE2EEnvelope?
    /// Its Mac away, the cloud runs an encrypted session's messages sent with a turn key from a
    /// device that holds the chat key (docs/chat-e2e.md "Cloud turns").
    let e2eCloud: Bool
    /// Its Mac away and the cloud can't run it: why (cloud-workspaces/logic.ts CodeBlock, e.g. "no_token")
    /// and the one line that says it with its fix (newer portals; nil otherwise).
    let e2eCloudBlock: String?
    let e2eAway: String?

    enum CodingKeys: String, CodingKey { case id, title, projectId, projectName, branch, model, mode, origin, running, pending, queued, cSats, updatedAt, remoteModes, allowances, tasks, checkoutActions, checkout, lostFiles, turnModel, fallbackModel, e2e, e2eTitle, e2eCloud, e2eCloudBlock, e2eAway }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = c.lenient(.id, "")
        title = FilesNote.sessionTitle(c.lenient(.title, ""))
        projectId = c.lenient(.projectId, "")
        projectName = c.lenient(.projectName, "")
        branch = c.lenient(.branch)
        model = c.lenient(.model, "")
        mode = c.lenient(.mode, "ask")
        origin = c.lenient(.origin)
        running = c.lenient(.running, false)
        pending = c.lenient(.pending, 0)
        queued = c.lenient(.queued, 0)
        cSats = c.lenient(.cSats, 0)
        updatedAt = c.lenient(.updatedAt, 0)
        remoteModes = c.lenient(.remoteModes, false)
        let list: [String] = c.lenientList(.allowances)
        allowances = list.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        stopsTasks = c.lenient(.tasks, false)
        checkoutActions = c.lenient(.checkoutActions, false)
        checkout = c.lenient(.checkout)
        lostFiles = max(0, c.lenient(.lostFiles, 0))
        turnModel = c.lenient(.turnModel, false)
        fallbackModel = c.lenient(.fallbackModel)
        e2e = c.lenient(.e2e, false)
        e2eTitle = c.lenient(.e2eTitle)
        e2eCloud = c.lenient(.e2eCloud, false)
        let block: String? = c.lenient(.e2eCloudBlock)
        e2eCloudBlock = (block?.isEmpty ?? true) ? nil : block
        let away: String? = c.lenient(.e2eAway)
        e2eAway = (away?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) ? nil : away
    }

    /// "421 commits behind origin/main", or nil when the checkout is current.
    var checkoutLine: String? {
        guard let co = checkout, co.behind > 0, !co.base.isEmpty else { return nil }
        return "\(co.behind.formatted()) \(co.behind == 1 ? "commit" : "commits") behind \(co.base)"
    }

    var modeLabel: String { CodeMode.label(for: mode, remoteModes: remoteModes) }

    /// "Allowed this session: npm test commands, edits inside the project", or nil when none.
    var allowancesLine: String? {
        allowances.isEmpty ? nil : "Allowed this session: " + allowances.joined(separator: ", ")
    }
}

struct CodeRunningTurn: Decodable, Equatable {
    let turnId: String
    let text: String
    let steps: [CodeToolStep]
    /// As on CodeMessage: where the answer starts in `text`.
    let answerAt: Int?

    enum CodingKeys: String, CodingKey { case turnId, text, steps, answerAt }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        turnId = c.lenient(.turnId, "")
        text = c.lenient(.text, "")
        steps = c.lenientList(.steps)
        answerAt = c.lenient(.answerAt)
    }

    var parts: CodeReplyParts { CodeReplyParts.split(text, answerAt: answerAt, hasSteps: !steps.isEmpty, running: true) }
}

// MARK: - A reply's work (like other coding agents: one line, the answer full size)

/// A reply split into the model's notes before its last tool call (folded with the steps) and the
/// final answer. Without `answerAt` (an older Mac) the whole text is the answer.
struct CodeReplyParts: Equatable {
    let notes: String
    let answer: String
    /// While running: a trailing note before the next step ("Let me read a.ts:"), the live line.
    let live: String

    static func split(_ text: String, answerAt: Int?, hasSteps: Bool, running: Bool) -> CodeReplyParts {
        var notes = ""
        var answer = text
        if let at = answerAt, at >= 0, let idx = text.utf16.index(text.utf16.startIndex, offsetBy: at, limitedBy: text.utf16.endIndex) {
            notes = String(text[..<idx]).trimmingCharacters(in: .whitespacesAndNewlines)
            answer = String(text[idx...])
        }
        let tail = answer.trimmingCharacters(in: .whitespacesAndNewlines)
        if running && hasSteps && !tail.isEmpty && tail.count <= 200 && !tail.contains("\n")
            && (tail.hasSuffix(":") || tail.hasSuffix("\u{2026}") || tail.hasSuffix("...")) {
            return CodeReplyParts(notes: notes.isEmpty ? tail : notes + "\n\n" + tail, answer: "", live: tail)
        }
        return CodeReplyParts(notes: notes, answer: answer, live: "")
    }
}

enum CodeWork {
    /// Edits, failures and refusals stay in view; the rest folds into the work line.
    static func keptOut(_ s: CodeToolStep) -> Bool {
        s.status == "error" || s.status == "denied" || s.tool == "edit_file" || s.tool == "write_file"
    }

    /// "read 2 files, searched 1 time, ran 1 command".
    static func counts(_ steps: [CodeToolStep]) -> String {
        var read = 0, searched = 0, edited = 0, ran = 0, other = 0, failed = 0
        for s in steps {
            switch s.tool {
            case "read_file", "list_directory": read += 1
            case "search_files", "search_codebase": searched += 1
            case "edit_file", "write_file": edited += 1
            case "run_shell": ran += 1
            default: other += 1
            }
            if s.status == "error" { failed += 1 }
        }
        func n(_ k: Int, _ one: String, _ many: String) -> String { "\(k) \(k == 1 ? one : many)" }
        var parts: [String] = []
        if read > 0 { parts.append("read " + n(read, "file", "files")) }
        if searched > 0 { parts.append("searched " + n(searched, "time", "times")) }
        if edited > 0 { parts.append("edited " + n(edited, "file", "files")) }
        if ran > 0 { parts.append("ran " + n(ran, "command", "commands")) }
        if other > 0 { parts.append(n(other, "other step", "other steps")) }
        if failed > 0 { parts.append("\(failed) failed") }
        return parts.joined(separator: ", ")
    }

    /// "Working… · read 6 files" while running; "Worked for 2m 10s · read 9 files" after.
    static func line(steps: [CodeToolStep], running: Bool, seconds: Double? = nil) -> String {
        let c = counts(steps)
        if running { return c.isEmpty ? "Working\u{2026}" : "Working\u{2026} \u{00B7} " + c }
        if let s = seconds, s >= 1, s < 86_400 {
            let took = "Worked for " + duration(s)
            return c.isEmpty ? took : took + " \u{00B7} " + c
        }
        return c.isEmpty ? "Worked" : c.prefix(1).uppercased() + c.dropFirst()
    }

    /// "45s", "2m 10s", "1h 5m".
    static func duration(_ seconds: Double) -> String {
        let s = max(1, Int(seconds.rounded()))
        if s < 60 { return "\(s)s" }
        let m = s / 60
        if m < 60 { return s % 60 == 0 ? "\(m)m" : "\(m)m \(s % 60)s" }
        return m % 60 == 0 ? "\(m / 60)h" : "\(m / 60)h \(m % 60)m"
    }

    /// Seconds from the user's message (or the reply before it, when it waited in the queue) to this reply.
    static func turnSeconds(_ list: [CodeMessage], _ i: Int) -> Double? {
        guard list.indices.contains(i), list[i].at > 0 else { return nil }
        var start = 0.0
        var j = i - 1
        while j >= 0 {
            start = max(start, list[j].at)
            if list[j].role == "user" {
                if j > 0 { start = max(start, list[j - 1].at) }
                break
            }
            j -= 1
        }
        return start > 0 && list[i].at > start ? (list[i].at - start) / 1000 : nil
    }
}

/// The `snapshot` action's result: the session, its transcript tail, what's running and waiting.
struct CodeSessionSnapshot: Decodable, Equatable {
    var session: CodeSessionInfo
    let seq: Int
    let running: CodeRunningTurn?
    let pending: [CodeApproval]
    let queue: [CodeQueuedMessage]
    var tail: [CodeMessage]
    /// Background tasks (the "N running tasks" link); empty from an older Mac.
    let tasks: BackgroundTasks
    /// The session's account conversation (its chat's id, else its own): what E2E envelopes are bound to.
    let conversationId: String?

    enum CodingKeys: String, CodingKey { case session, seq, running, pending, queue, tail, tasks, now, conversationId }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        session = try c.decode(CodeSessionInfo.self, forKey: .session)
        seq = c.lenient(.seq, 0)
        running = c.lenient(.running)
        pending = c.lenientList(.pending)
        queue = c.lenientList(.queue)
        tail = c.lenientList(.tail)
        tasks = BackgroundTasks(tasks: c.lenientList(.tasks), serverNow: c.lenient(.now))
        conversationId = c.lenient(.conversationId)
    }

    var status: CodeSessionStatus {
        if !pending.isEmpty { return .waiting }
        if running != nil || session.running { return .running }
        if session.queued > 0 { return .queued }
        return .idle
    }

    /// The newest turn that wasn't undone ("Undo last turn").
    var lastTurnId: String? {
        tail.last { $0.turnId != nil && !$0.undone && $0.role == "assistant" }?.turnId
            ?? tail.last { $0.turnId != nil && !$0.undone }?.turnId
    }

    /// Plan mode and the last reply is a plan: the phone can approve it.
    var awaitingPlanApproval: Bool {
        status == .idle && session.mode == "plan" && tail.last(where: { $0.role == "assistant" })?.plan == true
    }
}

// MARK: - Changes (code-remote.ts "changes")

struct CodeFileChange: Decodable, Identifiable, Equatable {
    let path: String
    /// nil: the file was created.
    let before: String?
    /// nil: the file was deleted.
    let after: String?
    /// The file was longer than the Mac sends; the diff covers its start.
    let cut: Bool

    var id: String { path }

    enum CodingKeys: String, CodingKey { case path, before, after, cut }
    init(path: String, before: String?, after: String?, cut: Bool = false) {
        self.path = path
        self.before = before
        self.after = after
        self.cut = cut
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        path = c.lenient(.path, "file")
        before = c.lenient(.before)
        after = c.lenient(.after)
        cut = c.lenient(.cut, false)
    }

    var kind: String {
        if before == nil { return "Added" }
        if after == nil { return "Deleted" }
        return "Modified"
    }
}

struct CodeChanges: Decodable, Equatable {
    let items: [CodeFileChange]
    let total: Int
    let truncated: Bool

    enum CodingKeys: String, CodingKey { case items, total, truncated }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        items = c.lenientList(.items)
        total = c.lenient(.total, items.count)
        truncated = c.lenient(.truncated, false)
    }
}

/// A session read from the account's copy (GET /portal/api/code/sessions/:id/account): the snapshot
/// shape, with whether earlier messages exist and whether its computer has sent its copy yet.
struct CodeAccountRead: Decodable {
    var snapshot: CodeSessionSnapshot
    let more: Bool
    let synced: Bool

    enum CodingKeys: String, CodingKey { case more, synced }
    init(from decoder: Decoder) throws {
        snapshot = try CodeSessionSnapshot(from: decoder)
        let c = try decoder.container(keyedBy: CodingKeys.self)
        more = c.lenient(.more, false)
        synced = c.lenient(.synced, false)
    }
}

/// A session's thread: pages loaded back, the account's copy and the computer's newest, one of each
/// message by id (the newest copy of it), oldest first.
enum CodeTranscript {
    static func merged(older: [CodeMessage], account: [CodeMessage], live: [CodeMessage]) -> [CodeMessage] {
        var byId: [String: CodeMessage] = [:]
        var order: [String] = []
        for m in older + account + live {
            if byId[m.id] == nil { order.append(m.id) }
            byId[m.id] = m
        }
        let list = order.compactMap { byId[$0] }
        // Stable by time: messages with the same time keep their order.
        return list.enumerated().sorted { a, b in a.element.at == b.element.at ? a.offset < b.offset : a.element.at < b.element.at }.map(\.element)
    }
}

/// `messages`: an older page of the transcript.
struct CodeMessagesPage: Decodable {
    var items: [CodeMessage]
    let more: Bool
    let conversationId: String?

    enum CodingKeys: String, CodingKey { case items, more, conversationId }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        items = c.lenientList(.items)
        more = c.lenient(.more, false)
        conversationId = c.lenient(.conversationId)
    }
}

/// `create`: the new session.
struct CodeCreated: Decodable {
    let sessionId: String
}

// MARK: - Commands (portal)

struct CodeCommandAccepted: Decodable {
    let commandId: String?
    let error: String?
    let message: String?
}

/// GET /portal/api/code/commands/{id}.
struct CodeCommandState: Decodable {
    /// pending | done | failed | expired
    let status: String
    let result: CodeJSON?
    let error: String?
    let message: String?

    enum CodingKeys: String, CodingKey { case status, result, error, message }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        status = c.lenient(.status, "pending")
        result = c.lenient(.result)
        error = c.lenient(.error)
        message = c.lenient(.message)
    }

    init(status: String, result: CodeJSON? = nil, error: String? = nil, message: String? = nil) {
        self.status = status
        self.result = result
        self.error = error
        self.message = message
    }

    var isFinished: Bool { status != "pending" }

    /// The command's data, or the error it ended with. The Mac answers { status, error?, message?,
    /// data? } (CodeRemoteOutcome); a portal that passes only `data` through is read the same way.
    func outcome() -> Result<CodeJSON, CodeError> {
        switch status {
        case "pending":
            return .failure(.timedOut)
        case "expired":
            return .failure(.expired)
        case "failed":
            return .failure(CodeError.from(code: error ?? result?["error"]?.string, message: message ?? result?["message"]?.string))
        default:
            break
        }
        guard let result else { return .success(.object([:])) }
        if case .object(let o) = result, let s = o["status"]?.string, ["done", "refused", "failed"].contains(s) {
            if s != "done" { return .failure(CodeError.from(code: o["error"]?.string, message: o["message"]?.string)) }
            return .success(o["data"] ?? .object([:]))
        }
        return .success(result)
    }
}

// MARK: - Errors in plain sentences

enum CodeError: Error, Equatable, LocalizedError {
    case signedOut
    case notYourMachine
    case offline
    case relayOff
    case viewOnly
    case rateLimited
    case badRequest(String?)
    case timedOut
    case expired
    /// The Mac refused (no such session, auto mode is set on the Mac, ...): its own sentence.
    case refused(code: String?, message: String?)
    case network(String)
    case unreadable
    /// One of the above with the portal's or Mac's own `message`, which is shown instead.
    indirect case described(CodeError, String)

    /// A portal or Mac error code (and any message it sent), with the HTTP status as a fallback.
    /// A `message` is preferred over the app's own sentence when present, except for relay_off
    /// (a coordinator that just restarted says relay_off for a Mac that is on; the app's wording
    /// covers both).
    static func from(code: String?, message: String?, status: Int? = nil) -> CodeError {
        let kind = baseKind(code: code, message: message, status: status)
        switch kind {
        case .relayOff, .badRequest, .refused:
            return kind
        default:
            if let message, !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return .described(kind, message) }
            return kind
        }
    }

    private static func baseKind(code: String?, message: String?, status: Int?) -> CodeError {
        switch code {
        case "not_your_machine": return .notYourMachine
        case "agent_not_connected", "agent_offline", "offline": return .offline
        case "relay_off": return .relayOff
        case "view_only": return .viewOnly
        case "rate_limited": return .rateLimited
        case "unauthorized", "not_signed_in": return .signedOut
        case "unknown_command", "expired": return .expired
        // Before the HTTP status: the portal answers update_mac with 409, which isn't "offline".
        // step_up_required (403): Full access and Mac commands need a recent passkey or authenticator step-up.
        // agent_connected: an end-to-end encrypted message or rename for an away Mac, but it's back (sent plainly then).
        // e2e: a plain message for an end-to-end encrypted session (sent sealed then: CodeSessionE2E.needsSealing).
        case "confirm_full", "not_owner", "update_mac", "step_up_required", "agent_connected", "e2e": return .refused(code: code, message: message)
        default: break
        }
        switch status {
        case 401: return .signedOut
        case 403: return .notYourMachine
        case 404: return .expired
        case 409: return .offline
        case 429: return .rateLimited
        case 400: return .badRequest(message)
        default: break
        }
        return .refused(code: code, message: message)
    }

    /// The error without any server message attached.
    var kind: CodeError {
        if case .described(let k, _) = self { return k.kind }
        return self
    }

    var errorDescription: String? { sentence }

    var sentence: String {
        switch self {
        case .signedOut:
            return "You're signed out. Sign in again to reach your computers."
        case .notYourMachine:
            return "That computer belongs to another account."
        case .offline:
            return "That computer is away; this can run once it's back online."
        case .relayOff:
            return "Code from your phone looks off on this computer, or it just reconnected. Try again in a minute, or turn on 'Code from your phone' in the EdgeCoder desktop app."
        case .viewOnly:
            return "That computer is set to View only, so sessions can be read but not driven from here. \(CodeMachineCopy.turnOnHint)"
        case .rateLimited:
            return "Too many requests in a short time. Wait a few seconds and try again."
        case .badRequest(let m):
            return m.map { "The request wasn't accepted: \($0)" } ?? "The request wasn't accepted."
        case .timedOut:
            return "Your computer didn't answer in time. It may be busy or asleep; try again."
        case .expired:
            return "That command expired before your computer answered. Try again."
        case .refused(let code, let message):
            if let message, !message.isEmpty { return message }
            switch code {
            case "no_such_session": return "That session isn't on your computer anymore."
            case "no_such_project": return "That project isn't trusted on your computer anymore."
            case "no_pending_approval": return "That approval was already answered or the turn ended."
            case "approve_on_mac": return "This command is too long to check on the phone. Approve it on the Mac."
            case "auto_on_mac": return "Auto mode is turned on from the Mac."
            case "confirm_full": return "Full access needs a confirmation. Pick it again and confirm."
            case "not_owner": return "Only the session's owner can do that."
            case "update_mac": return "Update the EdgeCoder app on this Mac to change to Auto or Full access, or allow calls for the session, from here."
            case "step_up_required": return "Full access and commands to your Mac need you to confirm it's you first."
            case "checkpoint_gone": return "That turn's changes are gone (the desktop app restarted)."
            case "no_such_turn": return "That turn isn't in this session."
            case "provider_unreachable": return "The EdgeCoder desktop app on that computer isn't answering. Make sure it's open and try again."
            case "result_too_large": return "That answer was too large to send to the phone. Look at it on the computer."
            case "not_this_account": return "The account signed in on that computer isn't this one."
            case "invalid_request", "malformed": return "Your computer didn't accept that request. Update the EdgeCoder app and the desktop app."
            default: return "Your computer couldn't do that."
            }
        case .network(let m):
            return "Couldn't reach EdgeCoder: \(m)"
        case .unreadable:
            return "The answer from your computer couldn't be read. Update the EdgeCoder desktop app."
        case .described(_, let message):
            return message
        }
    }
}

/// What the machine list says about a computer that can't be driven.
enum CodeMachineCopy {
    static let turnOnHint = "Turn on 'Code from your phone' in the desktop app."

    static func status(_ m: CodeMachine) -> String {
        switch m.availability {
        case .ready: return "Online"
        case .viewOnly: return "View only"
        case .off: return "Off"
        case .offline: return "Away"
        }
    }

    static func hint(_ m: CodeMachine) -> String? {
        switch m.availability {
        case .ready: return nil
        case .viewOnly: return "Read only. \(turnOnHint)"
        case .off: return turnOnHint
        case .offline: return "Away: messages run in the cloud or once it's back online."
        }
    }
}

// MARK: - Where a new session runs

/// Where a new Code session runs (owner, 2026-12-01; the portal's src/portal/run-routing.ts): nobody
/// picks a computer. Without a project it runs in the cloud. A project lives on a desktop, so a
/// session in one runs on a connected desktop app that has it (the most recently active one); the
/// phone is never that device. Without the cloud on this portal, a session with no project starts in
/// a new folder on the most recently active connected desktop.
enum CodeRouting {
    /// One project in New session: one row per project name, whichever connected desktops have it.
    struct ProjectChoice: Identifiable, Hashable {
        let key: String
        let name: String
        let parent: String
        var id: String { key }
        var label: String { parent.isEmpty ? name : "\(name) (\(parent))" }
    }

    enum Decision: Equatable {
        case cloud
        /// A connected desktop; `projectId` "" starts in a new folder there.
        case desktop(agentId: String, projectId: String)
        /// Nothing can run it now.
        case none
    }

    static func key(_ p: CodeProject) -> String { "\(p.name)\u{0}\(p.parent)".lowercased() }

    /// The connected desktops a session can start on (never the cloud machine), most recently active first.
    static func desktops(_ machines: [CodeMachine]) -> [CodeMachine] {
        machines.filter { $0.canDrive && !$0.isCloud }.sorted { ($0.updatedAtMs ?? 0) > ($1.updatedAtMs ?? 0) }
    }

    static func projectChoices(_ machines: [CodeMachine]) -> [ProjectChoice] {
        var seen = Set<String>()
        var out: [ProjectChoice] = []
        for m in desktops(machines) {
            for p in m.projects where seen.insert(key(p)).inserted {
                out.append(ProjectChoice(key: key(p), name: p.name, parent: p.parent))
            }
        }
        return out
    }

    /// The key of a machine's project (a project's own New session), if it has it.
    static func choiceKey(machines: [CodeMachine], agentId: String?, projectId: String?) -> String? {
        guard let projectId, !projectId.isEmpty else { return nil }
        let m = machines.first { $0.agentId == agentId } ?? machines.first { $0.project(projectId) != nil }
        return m?.project(projectId).map(key)
    }

    static func pick(machines: [CodeMachine], projectKey: String?, hasCloud: Bool) -> Decision {
        let ds = desktops(machines)
        if let projectKey, !projectKey.isEmpty {
            for m in ds {
                if let p = m.projects.first(where: { key($0) == projectKey }) { return .desktop(agentId: m.agentId, projectId: p.projectId) }
            }
            return .none
        }
        if hasCloud { return .cloud }
        if let m = ds.first { return .desktop(agentId: m.agentId, projectId: "") }
        return .none
    }

    /// The one neutral note about where it runs (never a machine's name).
    static func note(_ d: Decision) -> String {
        switch d {
        case .cloud: return "Runs in the cloud. Uses a connected desktop app when it needs one."
        case .desktop: return "Runs on a connected desktop app."
        case .none: return "Open EdgeCoder on a desktop to start a session here."
        }
    }
}

/// The one neutral note under each reply about where it ran (the portal's run-routing.ts ranNote):
/// "Ran on Desktop" or "Ran in the cloud", never a machine's name.
enum RanNote {
    static let desktop = "Ran on Desktop"
    static let cloud = "Ran in the cloud"

    /// A bit's reply: a cloud bit's, or a desktop bit's reply the cloud wrote while its desktop was away (`cloud-…` ids).
    static func forBitReply(agentId: String, messageId: String) -> String {
        agentId == BotTarget.cloudId || messageId.hasPrefix("cloud-") ? cloud : desktop
    }

    /// A Code session's reply: a session in the cloud, or a turn the cloud ran (`ranIn: "cloud"`, `cloud-…` ids).
    static func forCodeReply(agentId: String, machineIsCloud: Bool, message: CodeMessage) -> String {
        if agentId == CodeCloud.agentId || machineIsCloud { return cloud }
        return message.ranIn == "cloud" || message.id.hasPrefix("cloud-") ? cloud : desktop
    }
}

/// A Code session's model and the Chat model picker's choice (ModelPickerSheet): nil is Auto, "mine/<m>"
/// your own machines, anything else a network model. The Mac keeps ids as sessions.ts modelIdOf writes them.
enum CodeModelChoice {
    /// The id the "settings" command sends for a picker choice.
    static func sessionModel(_ choice: String?) -> String {
        guard let c = choice?.trimmingCharacters(in: .whitespaces), !c.isEmpty else { return "auto" }
        if c.hasPrefix(ModelChoice.minePrefix) || c.hasPrefix("network/") { return c }
        return "network/\(c)"
    }

    /// The picker's choice for the session's model (its checkmark): nil for Auto.
    static func choice(_ sessionModel: String?) -> String? {
        guard let m = sessionModel, !m.isEmpty, m != "auto" else { return nil }
        if m.hasPrefix("network/") {
            let rest = String(m.dropFirst("network/".count))
            // "model@class": the picker lists the model.
            if let at = rest.lastIndex(of: "@"), at > rest.startIndex { return String(rest[..<at]) }
            return rest
        }
        return m
    }

    /// The model chip under the composer.
    static func label(_ sessionModel: String?) -> String {
        guard let m = sessionModel, !m.isEmpty, m != "auto" else { return "Auto" }
        if m.hasPrefix("frontier/") { return m.split(separator: "/").last.map(String.init) ?? m }
        return ModelChoice.label(choice(m))
    }

    /// Cloud sessions run on Auto; their model isn't changed from here.
    static func canChange(agentId: String) -> Bool { agentId != CodeCloud.agentId }
}

/// Where Code mode's navigation stack is.
enum CodeRoute: Hashable {
    case machine(String)
    case session(agentId: String, sessionId: String)
    case diff(agentId: String, sessionId: String, turnId: String)

    /// The screen's identity (`.id`): a different session is a different screen, with its own state.
    var viewIdentity: String {
        switch self {
        case .machine(let a): return "machine|\(a)"
        case .session(let a, let s): return "session|\(a)|\(s)"
        case .diff(let a, let s, let t): return "diff|\(a)|\(s)|\(t)"
        }
    }
}

/// A message just sent from the session view: whether its turn started, is still on its way, or never
/// started (owner, 2026-12-15: a turn sent while its Mac was away sat under "Idle" with no reply and no
/// error). The view keeps refreshing while it waits and says so; past `stallSeconds` it stops and shows
/// why, with Retry.
struct CodeTurnWatch: Equatable {
    enum Phase: Equatable { case waiting, started, stalled }

    /// Longer than the portal's two-minute wait before the cloud takes an away Mac's message
    /// (cloud-failover/logic.ts DEFAULT_MESSAGE_GRACE_MS), so a cloud turn has time to start.
    static let stallSeconds: TimeInterval = 180

    let text: String
    let sentAt: Date
    /// The newest reply when it was sent (nil: none yet).
    let replyBefore: String?

    init(text: String, sentAt: Date, transcript: [CodeMessage]) {
        self.text = text
        self.sentAt = sentAt
        self.replyBefore = Self.lastReply(transcript)
    }

    static func lastReply(_ transcript: [CodeMessage]) -> String? {
        transcript.last { $0.role == "assistant" }?.id
    }

    /// Started: a turn runs or waits for an approval, or a new reply came. Otherwise it waits until
    /// `stallSeconds` have passed, then it's stalled.
    func phase(status: CodeSessionStatus, transcript: [CodeMessage], now: Date) -> Phase {
        if started(status: status, transcript: transcript) { return .started }
        return now.timeIntervalSince(sentAt) >= Self.stallSeconds ? .stalled : .waiting
    }

    /// A turn runs or waits for an approval, or a new reply came (also what clears a stalled banner
    /// once its turn ran after all, e.g. its Mac came back).
    func started(status: CodeSessionStatus, transcript: [CodeMessage]) -> Bool {
        status.isActive || Self.lastReply(transcript) != replyBefore
    }

    /// The quiet line under the transcript while it waits. `forComputer`: kept until its computer is back (the cloud can't run it).
    static func waitingText(queued: Bool, forComputer: Bool = false) -> String {
        if forComputer { return keptText }
        return queued ? "Queued: it starts shortly\u{2026}" : "Sent: waiting for it to start\u{2026}"
    }

    /// A message kept for its computer (an encrypted session the cloud can't run): shown while it waits, never "sent".
    static let keptText = "Waiting for its computer: it runs when it's back."

    /// What the banner says once it's stalled. Queued: the message is kept (Retry checks again, never sends it twice).
    static func stalledText(queued: Bool) -> String {
        queued
            ? "Not started yet: it runs once its computer is back online."
            : "No reply yet: its computer may be asleep or offline. Retry sends it again."
    }
}
