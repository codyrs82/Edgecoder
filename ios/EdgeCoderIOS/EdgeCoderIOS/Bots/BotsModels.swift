import Foundation

/// Bots in the cloud and on the account's desktop machines, through the portal's bot relay (src/portal/routes/bots.ts,
/// src/common/bot-relay.ts). Optional where a desktop may not send a field, so an older desktop
/// degrades instead of failing to decode.
struct BotMachine: Decodable, Equatable, Identifiable {
    var id: String { agentId }
    let agentId: String
    let machineName: String
    let online: Bool
    /// "on": message, pause and approve from here; "view": read-only (approve on the machine).
    let controls: String
    let reportedAtMs: Double?

    var canControl: Bool { online && controls == "on" }
}

/// Where a desktop bit runs and its status line, from the portal (docs/cloud-workspaces.md):
/// "Desktop connected", "Running in the cloud", or "Waiting for its desktop app: …". Never "offline"
/// and never a machine's name (machine names show only in Settings). Absent on an older portal.
struct BotRunner: Decodable, Equatable {
    /// "machine", "cloud", "grace" or "waiting".
    let state: String
    let text: String
    let lastHeardMs: Double?
    /// Messages go to the cloud while its Mac is away.
    let canMessage: Bool?

    var isAway: Bool { state != "machine" }
}

struct BotRun: Decodable, Equatable {
    let id: String?
    let trigger: String?
    let startedAtMs: Double?
    let endedAtMs: Double?
    let status: String?
    let summary: String?
    let cSats: Double?
    let `where`: String?
    let error: String?
}

struct BotPendingCall: Decodable, Equatable, Identifiable {
    var id: String { callId }
    let callId: String
    let tool: String
    let detail: String
    /// Newer machines: "Allow for this run" may answer it; what later calls it lets run without asking.
    let allowRun: String?

    init(callId: String, tool: String, detail: String, allowRun: String? = nil) {
        self.callId = callId
        self.tool = tool
        self.detail = detail
        self.allowRun = allowRun
    }

    enum CodingKeys: String, CodingKey { case callId, tool, detail, allowRun }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        callId = try c.decode(String.self, forKey: .callId)
        tool = try c.decode(String.self, forKey: .tool)
        detail = try c.decode(String.self, forKey: .detail)
        let a = (try? c.decodeIfPresent(String.self, forKey: .allowRun)) ?? nil
        allowRun = (a?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) ? nil : a
    }

    /// The caption under "Allow for this run".
    var allowRunCaption: String? {
        allowRun.map { "Also runs \($0) without asking until this run ends." }
    }

    /// The "approve" command's args: `forRun` answers "Allow for this run" (`scope: "run"`).
    func approveArgs(approved: Bool, forRun: Bool = false) -> [String: Any] {
        var args: [String: Any] = ["callId": callId, "approved": approved]
        if approved && forRun { args["scope"] = "run" }
        return args
    }
}

struct BotToolStep: Decodable, Equatable {
    let tool: String
    let detail: String
    let status: String
}

struct BotMessage: Decodable, Equatable, Identifiable {
    let id: String
    let role: String
    let content: String
    let atMs: Double
    let steps: [BotToolStep]?
}

struct BotSummary: Decodable, Equatable, Identifiable {
    var id: String { "\(hostAgentId ?? "")/\(botId)" }
    let botId: String
    let name: String
    let role: String?
    let color: String?
    /// Its avatar: a Bits character ("coin", "bolt", …) or a classic shape; absent on older bits.
    let avatarShape: String?
    let status: String
    let activity: String?
    let enabled: Bool
    let folderName: String?
    let schedule: String?
    let runsToday: Int?
    let maxRunsPerDay: Int?
    let budgetCSatsPerDay: Double?
    let spentTodayCSats: Double?
    let held: String?
    let lastRun: BotRun?
    let pending: [BotPendingCall]?
    let queuedMessages: Int?
    /// The latest messages (only on the one-bot read).
    let tail: [BotMessage]?
    /// The machine it runs on (on the list read).
    let machine: BotMachine?
    /// "cloud" for a bot that runs in the cloud (no machine); absent on a desktop bot.
    let runtime: String?
    /// "cloud" for a cloud bot; absent on an older portal.
    let agentId: String?
    /// A cloud bot's own settings (on its detail read).
    let cloud: CloudBotSettings?
    /// A desktop bit's status line (on the list read).
    let runner: BotRunner?
    /// What it was told to do (Bit settings).
    var instructions: String? = nil
    /// Its GitHub repository (owner/repo), cloud or desktop.
    var repository: String? = nil
    /// Its GitHub triggers as the portal lists them (desktop "pr", cloud "pr_opened", …).
    var triggers: [BotTrigger]? = nil

    enum CodingKeys: String, CodingKey {
        case botId = "id"
        case name, role, color, avatarShape, status, activity, enabled, folderName, schedule, runsToday, maxRunsPerDay
        case budgetCSatsPerDay, spentTodayCSats, held, lastRun, pending, queuedMessages, tail, machine
        case runtime, agentId, cloud, runner, instructions, repository, triggers
    }


    /// Runs in the cloud, not on one of your machines.
    var isCloud: Bool { runtime == "cloud" || agentId == BotTarget.cloudId || machine?.agentId == BotTarget.cloudId }
    /// Where its detail and commands live: "cloud", or the machine's agent id.
    var hostAgentId: String? { isCloud ? BotTarget.cloudId : (machine?.agentId ?? agentId) }

    /// A run is going (Stop can end it).
    var isRunning: Bool { status == "running" }

    /// Paused by its owner, or held by the desktop (a stuck loop, the budget).
    var isPaused: Bool { !enabled || status == "paused" || held != nil }
}

/// One GitHub trigger on a bit: desktop kinds "pr", "ci_failed", "issue_labeled"; cloud "pr_opened", "ci_failed", "issue_labeled".
struct BotTrigger: Decodable, Equatable, Identifiable {
    let id: String
    let kind: String
    let enabled: Bool
    let label: String?

    init(id: String, kind: String, enabled: Bool, label: String? = nil) {
        self.id = id; self.kind = kind; self.enabled = enabled; self.label = label
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? kind
        enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? true
        label = try? c.decodeIfPresent(String.self, forKey: .label)
    }
    enum CodingKeys: String, CodingKey { case id, kind, enabled, label }

    /// The trigger as the New bit and Bit settings switches say it.
    var text: String {
        switch kind {
        case "pr", "pr_opened": return "Pull request opened"
        case "ci_failed": return "CI failed"
        case "issue_labeled": return "Issue labeled \"\(label?.isEmpty == false ? label! : "bot")\""
        default: return kind
        }
    }

    /// The cloud trigger this is, for the settings switches (nil: not one a cloud bit has).
    var cloudTrigger: BotGitHubTrigger? {
        switch kind {
        case "pr", "pr_opened": return .prOpened
        case "ci_failed": return .ciFailed
        case "issue_labeled": return .issueLabeled(label ?? "")
        default: return nil
        }
    }
}

/// `bot.cloud` on a cloud bot's read: what it was set up with. Read loosely.
struct CloudBotSettings: Decodable, Equatable {
    struct GitHub: Decodable, Equatable {
        let repo: String?
        /// A token stored on the bit before bits used the account's connection; it keeps using it.
        let hasToken: Bool?
        let available: Bool?
        /// The account's GitHub connection is there (what a bit without its own token uses).
        var connected: Bool? = nil
        var triggers: [BotTrigger]? = nil
    }
    /// "auto", "mine:<model>" or "network:<model>".
    let compute: String?
    let web: Bool?
    let github: GitHub?

    var modelLabel: String { BotModelChoice(computeString: compute).label }
}

/// A bot made on the web (#414) that has not reached a machine yet.
struct PendingBot: Decodable, Equatable, Identifiable {
    var id: String { requestId }
    let requestId: String
    let botId: String?
    let name: String
    let state: String
    let machineName: String?
    let error: String?
    let message: String?
}

/// A machine a new bot can be sent to.
struct BotTarget: Decodable, Equatable, Identifiable, Hashable {
    var id: String { agentId }
    let agentId: String
    let machineName: String
    let online: Bool
    let canCreate: Bool?

    static let cloudId = "cloud"
    var isCloud: Bool { agentId == Self.cloudId }
}

struct BotsListResponse: Decodable {
    let machines: [BotMachine]
    let bots: [BotSummary]
    let pending: [PendingBot]?
    let targets: [BotTarget]?
    /// The portal can hold new bots for a machine (#414).
    let canCreate: Bool?
    /// Cloud bot features on this portal (absent: no cloud bots, or an older portal).
    let cloud: CloudFeatures?
    /// Bits a Mac's desktop app reports itself (src/portal/desktop-bits.ts) that no relay lists:
    /// listed with the account's other bits (no machine name). Absent on an older portal.
    var desktopBits: [DesktopBit]? = nil

    struct CloudFeatures: Decodable, Equatable {
        /// GitHub repositories and triggers can be used by cloud bots (the token store is set up).
        let github: Bool?
    }
    /// GitHub works for cloud bots here (unknown: assumed yes).
    var cloudGitHub: Bool { cloud?.github ?? true }

    /// The cloud target, when the portal runs cloud bots (nil: no cloud yet, an older portal).
    var cloudTarget: BotTarget? { (targets ?? []).first { $0.isCloud && $0.canCreate != false } }
    /// Your machines a new bot can be sent to (only when the portal can hold new bots for them).
    var machineTargets: [BotTarget] {
        guard canCreate == true else { return [] }
        return (targets ?? []).filter { !$0.isCloud && $0.canCreate != false }
    }
    /// Every place a new bot can run: the cloud first, then your machines.
    var createTargets: [BotTarget] { (cloudTarget.map { [$0] } ?? []) + machineTargets }
    /// Bots that run in the cloud.
    var cloudBots: [BotSummary] { bots.filter(\.isCloud) }
}

/// Which model a new bot uses.
enum BotModelChoice: Hashable {
    case auto
    case mine(String)
    case network(String)

    /// The portal's compute string for a bot: "auto", "mine:<model>", "network:<model>".
    var computeString: String {
        switch self {
        case .auto: return "auto"
        case .mine(let m): return "mine:\(m)"
        case .network(let m): return "network:\(m)"
        }
    }

    /// From the portal's compute string; a bare model name is a network model.
    init(computeString: String?) {
        let s = (computeString ?? "").trimmingCharacters(in: .whitespaces)
        if s.isEmpty || s == "auto" { self = .auto }
        else if s.hasPrefix("mine:") { self = .mine(String(s.dropFirst(5))) }
        else if s.hasPrefix("network:") { self = .network(String(s.dropFirst(8))) }
        else { self = .network(s) }
    }

    var label: String {
        switch self {
        case .auto: return "Auto"
        case .network("auto"): return "Network · best fit"
        case .mine(let m): return "My machines · \(m)"
        case .network(let m): return "Network · \(m)"
        }
    }
}

/// When a new bot runs on its own (besides messages and triggers).
enum BotScheduleChoice: Equatable {
    case none
    case everyHours(Int)
    /// Hour and minute in the phone's time zone; sent as UTC.
    case daily(hour: Int, minute: Int)
}

/// One GitHub event that starts a run.
enum BotGitHubTrigger: Equatable {
    case prOpened
    case ciFailed
    case issueLabeled(String)
}

/// POST /portal/api/bots/new. Fields left at their default (Auto model, web on, no schedule, no
/// GitHub) are left out, so a portal from before cloud bots still takes a plain machine bot.
struct NewBotRequest: Encodable {
    /// A bit's repository and triggers. No token: bits use the account's GitHub connection (a cloud
    /// bit) or the machine's own GitHub sign-in (a bit on a machine).
    struct GitHub: Equatable {
        /// "owner/name".
        let repo: String
        let triggers: [BotGitHubTrigger]
    }
    struct Spec: Encodable {
        let name: String
        let role: String
        let instructions: String
        var model: BotModelChoice = .auto
        var web: Bool = true
        var schedule: BotScheduleChoice = .none
        var github: GitHub?
        /// The time zone a daily time is read in (the phone's).
        var timeZone: TimeZone = .current
        /// The day the daily time is converted on (daylight saving).
        var now: Date = Date()

        init(name: String, role: String, instructions: String, model: BotModelChoice = .auto, web: Bool = true,
             schedule: BotScheduleChoice = .none, github: GitHub? = nil, timeZone: TimeZone = .current, now: Date = Date()) {
            self.name = name; self.role = role; self.instructions = instructions
            self.model = model; self.web = web; self.schedule = schedule; self.github = github
            self.timeZone = timeZone; self.now = now
        }

        private struct Key: CodingKey {
            var stringValue: String
            var intValue: Int? { nil }
            init(_ s: String) { stringValue = s }
            init?(stringValue: String) { self.stringValue = stringValue }
            init?(intValue: Int) { nil }
        }

        func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: Key.self)
            try c.encode(name, forKey: Key("name"))
            try c.encode(role, forKey: Key("role"))
            try c.encode(instructions, forKey: Key("instructions"))
            switch model {
            case .auto: break
            case .mine, .network:
                try c.encode(model.computeString, forKey: Key("compute"))
            }
            if !web { try c.encode(false, forKey: Key("web")) }
            switch schedule {
            case .none: break
            case .everyHours(let h):
                var sc = c.nestedContainer(keyedBy: Key.self, forKey: Key("schedule"))
                try sc.encode(max(BotSchedule.minEveryMinutes, h * 60), forKey: Key("everyMinutes"))
            case .daily(let hour, let minute):
                var sc = c.nestedContainer(keyedBy: Key.self, forKey: Key("schedule"))
                try sc.encode(BotSchedule.utcTime(hour: hour, minute: minute, in: timeZone, on: now), forKey: Key("dailyAtUtc"))
            }
            if let github {
                try c.encode(github, forKey: Key("github"))
            }
        }
    }
    /// One per "Create bot"; a retry sends the same one.
    let requestId: String
    /// "cloud", a machine's agent id, or nil: the first of your machines that can take it.
    let agentId: String?
    let bot: Spec

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(requestId, forKey: .requestId)
        if let agentId { try c.encode(agentId, forKey: .agentId) } else { try c.encodeNil(forKey: .agentId) }
        try c.encode(bot, forKey: .bot)
    }
    enum CodingKeys: String, CodingKey { case requestId, agentId, bot }
}

extension NewBotRequest.GitHub: Encodable {
    private struct Key: CodingKey {
        var stringValue: String
        var intValue: Int? { nil }
        init(_ s: String) { stringValue = s }
        init?(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }

    /// `{repo, triggers}`; never a token.
    func encode(to encoder: Encoder) throws {
        var gc = encoder.container(keyedBy: Key.self)
        try gc.encode(repo, forKey: Key("repo"))
        var tc = gc.nestedUnkeyedContainer(forKey: Key("triggers"))
        for t in triggers {
            var one = tc.nestedContainer(keyedBy: Key.self)
            switch t {
            case .prOpened: try one.encode("pr_opened", forKey: Key("kind"))
            case .ciFailed: try one.encode("ci_failed", forKey: Key("kind"))
            case .issueLabeled(let label):
                try one.encode("issue_labeled", forKey: Key("kind"))
                // Empty: the portal's default label, "bot".
                if !label.isEmpty { try one.encode(label, forKey: Key("label")) }
            }
        }
    }
}

/// A cloud bit's GitHub change from Bit settings: POST …/bots/cloud/:id/commands
/// `{action: "update_settings", args: {github: {repo, triggers} | null}}`. `github.token` is never
/// sent, so a token an older bit already has is kept.
struct BitGitHubUpdate: Encodable, Equatable {
    let github: NewBotRequest.GitHub?

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode("update_settings", forKey: .action)
        var args = c.nestedContainer(keyedBy: ArgKeys.self, forKey: .args)
        if let github { try args.encode(github, forKey: .github) } else { try args.encodeNil(forKey: .github) }
    }
    enum CodingKeys: String, CodingKey { case action, args }
    enum ArgKeys: String, CodingKey { case github }
}

/// The GitHub pickers' logic (New bit and Bit settings): the account connection's repositories
/// (GET /portal/api/code/cloud/repos, newest push first), searched, and a typed owner/repo for one
/// the connection can't list.
enum BitGitHub {
    /// The list for a search: the portal's order (newest push first), names containing the text.
    static func filter(_ repos: [CodeCloud.Repo], query: String) -> [CodeCloud.Repo] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return repos }
        return repos.filter { $0.fullName.lowercased().contains(q) }
    }

    /// "Use owner/repo": the typed text as a repository when it is one and the list doesn't have it.
    static func typedChoice(_ query: String, in repos: [CodeCloud.Repo]) -> String? {
        guard let r = BotSchedule.normalizeRepo(query) else { return nil }
        return repos.contains { $0.fullName.caseInsensitiveCompare(r) == .orderedSame } ? nil : r
    }

    /// Where GitHub is connected: the web's Settings (Profile > Connect a sign-in > GitHub). The app
    /// has no connect screen of its own; the portal's connect flow needs the web session.
    static func connectURL(portal: URL) -> URL {
        URL(string: "/portal/settings#profile", relativeTo: portal)?.absoluteURL ?? portal
    }

    /// The cloud switches from a bit's triggers (enabled ones only).
    static func switches(_ triggers: [BotTrigger]) -> (pr: Bool, ci: Bool, issue: Bool, label: String) {
        let on = triggers.filter(\.enabled).compactMap(\.cloudTrigger)
        var label = "bot"
        for t in on { if case .issueLabeled(let l) = t, !l.isEmpty { label = l } }
        return (on.contains(.prOpened), on.contains(.ciFailed), on.contains { if case .issueLabeled = $0 { return true } else { return false } }, label)
    }

    /// The triggers for the switches.
    static func triggers(pr: Bool, ci: Bool, issue: Bool, label: String) -> [BotGitHubTrigger] {
        var t: [BotGitHubTrigger] = []
        if pr { t.append(.prOpened) }
        if ci { t.append(.ciFailed) }
        if issue { t.append(.issueLabeled(String(label.trimmingCharacters(in: .whitespacesAndNewlines).prefix(50)))) }
        return t
    }
}

enum BotSchedule {
    /// The portal runs a schedule at most every 15 minutes.
    static let minEveryMinutes = 15

    /// "HH:MM" in UTC for a local time of day, on the given day (so daylight saving is right today).
    static func utcTime(hour: Int, minute: Int, in timeZone: TimeZone, on day: Date) -> String {
        var local = Calendar(identifier: .gregorian)
        local.timeZone = timeZone
        var parts = local.dateComponents([.year, .month, .day], from: day)
        parts.hour = hour
        parts.minute = minute
        let instant = local.date(from: parts) ?? day
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = TimeZone(identifier: "UTC")!
        let u = utc.dateComponents([.hour, .minute], from: instant)
        return String(format: "%02d:%02d", u.hour ?? 0, u.minute ?? 0)
    }

    /// "owner/name" from what was typed: "owner/name", a github.com URL, or with ".git"; nil if not a repo.
    static func normalizeRepo(_ raw: String) -> String? {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        for prefix in ["https://", "http://"] where s.lowercased().hasPrefix(prefix) { s = String(s.dropFirst(prefix.count)) }
        if s.lowercased().hasPrefix("www.") { s = String(s.dropFirst(4)) }
        if s.lowercased().hasPrefix("github.com/") { s = String(s.dropFirst("github.com/".count)) }
        while s.hasSuffix("/") { s.removeLast() }
        if s.hasSuffix(".git") { s = String(s.dropLast(4)) }
        let parts = s.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        // GitHub's rules: owner is letters, digits and dashes (not first, at most 39); repo also . and _.
        let owner = parts[0], name = parts[1]
        let alnum = { (c: Character) in c.isASCII && (c.isLetter || c.isNumber) }
        guard let first = owner.first, alnum(first), owner.count <= 39, owner.allSatisfy({ alnum($0) || $0 == "-" }) else { return nil }
        guard !name.isEmpty, name.count <= 100, name.allSatisfy({ alnum($0) || "-_.".contains($0) }) else { return nil }
        return parts.joined(separator: "/")
    }
}

/// GET /portal/api/compute/options (the web chat's model picker).
struct ComputeOptionsResponse: Decodable {
    struct Option: Decodable {
        struct Compute: Decodable {
            let target: String?
            let model: String?
            let computeClass: String?
        }
        let group: String?
        let label: String?
        let detail: String?
        let compute: Compute?
    }
    let options: [Option]?

    /// Auto, then each model your machines run, then each network model (once each).
    var modelChoices: [BotModelChoice] {
        var mine: [BotModelChoice] = []
        var network: [BotModelChoice] = []
        var seen = Set<BotModelChoice>()
        for o in options ?? [] {
            guard let c = o.compute, let model = c.model, !model.isEmpty else { continue }
            let choice: BotModelChoice
            switch c.target {
            case "mine": choice = .mine(model)
            case "network": choice = .network(model)
            default: continue
            }
            guard seen.insert(choice).inserted else { continue }
            if case .mine = choice { mine.append(choice) } else { network.append(choice) }
        }
        return [.auto] + mine + network
    }
}

struct BotDetailResponse: Decodable {
    let bot: BotSummary
    /// Absent for a cloud bot.
    let machine: BotMachine?
    /// A desktop bit's status line; absent for a cloud bot or on an older portal.
    let runner: BotRunner?
}

/// GET …/commands/:commandId: the command's state, read loosely (desktop relay or cloud).
struct BotCommandState: Decodable {
    struct Result: Decodable {
        let status: String?
        let error: String?
        let message: String?
    }
    /// A cloud message's run (GET /portal/api/bots/cloud/commands/:messageId).
    struct Run: Decodable {
        let id: String?
        let status: String?
    }
    let status: String?
    let result: Result?
    let run: Run?

    /// The message's run has ended (or there is no run to wait for).
    var runFinished: Bool {
        guard let s = run?.status else { return false }
        return s != "queued" && s != "running"
    }

    /// Finished one way or another: stop polling.
    var isFinished: Bool {
        let done: Set<String> = ["done", "refused", "failed", "expired", "completed", "error"]
        return done.contains(result?.status ?? "") || done.contains(status ?? "")
    }
    var failed: Bool {
        let bad: Set<String> = ["refused", "failed", "expired", "error"]
        return bad.contains(result?.status ?? "") || bad.contains(status ?? "")
    }
}

struct BotCommandResponse: Decodable {
    let ok: Bool?
    let botId: String?
    let agentId: String?
    let commandId: String?
    let error: String?
    let message: String?
    /// Cloud commands answer inline: { commandId, status: "done", data? }.
    let result: BotCommandState.Result?
    /// Cloud create: true only on the first create (false or absent on a retry).
    let created: Bool?

    /// Accepted: `ok`, or (cloud) an id back without an error.
    var accepted: Bool { error == nil && (ok == true || botId != nil || commandId != nil) }
}

/// The classic avatar shapes from before Bits, drawn in the bit's own colour
/// (desktop/src/lib/bot-avatar.ts CLASSIC_SHAPES, BotAvatar.svelte).
enum ClassicBitShape: String, CaseIterable, Equatable {
    case robot, orb, hex, block
}

/// What a bit's avatar draws, the same choice as the web and the Mac (bot-avatar.ts shapeFor): a Bits
/// character (its asset image), else a classic shape. A bit with no known shape gets the classic
/// shape picked from its name, so an avatar is never a letter.
enum BitAvatarKind: Equatable {
    /// A Bits character: the asset catalog image name ("bit-coin").
    case character(imageName: String)
    case classic(ClassicBitShape)

    static func of(shape: String?, name: String = "") -> BitAvatarKind {
        let s = (shape ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if BotsFormat.bitAvatarIds.contains(s) { return .character(imageName: "bit-\(s)") }
        if let c = ClassicBitShape(rawValue: s) { return .classic(c) }
        let all = ClassicBitShape.allCases
        return .classic(all[Int(nameHash(name) % UInt32(all.count))])
    }

    /// FNV-1a of the trimmed, lowercased name (bot-avatar.ts nameHash).
    static func nameHash(_ name: String) -> UInt32 {
        var h: UInt32 = 0x811c9dc5
        for u in name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().unicodeScalars {
            h ^= u.value
            h = h &* 0x01000193
        }
        return h
    }

    /// The face's mood from the bit's status (bot-avatar.ts moodFor).
    enum Mood: Equatable { case idle, working, needs, failed, asleep }

    static func mood(status: String?) -> Mood {
        switch status ?? "" {
        case "running": return .working
        case "needs_approval", "waiting_approval", "awaiting_approval": return .needs
        case "error": return .failed
        case "paused", "over_budget", "out_of_csats": return .asleep
        default: return .idle
        }
    }

    /// Dark ink on a light colour, white on a dark one (bot-avatar.ts inkFor): true for dark ink.
    static func darkInk(on hex: String?) -> Bool {
        var s = (hex ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.count == 6, let n = UInt32(s, radix: 16) else { return false }
        let r = Double((n >> 16) & 255), g = Double((n >> 8) & 255), b = Double(n & 255)
        return 0.299 * r + 0.587 * g + 0.114 * b > 170
    }
}

enum BotsFormat {
    /// The Bits avatars (src/common/bit-avatars.ts BIT_AVATAR_IDS), drawn from Assets.xcassets/Bits/bit-<id>.
    static let bitAvatarIds: Set<String> = ["coin", "bolt", "stack", "chain", "miner", "node", "pill", "vault", "moon", "key", "hash", "jar"]

    /// A bit's line without the run's "(Files used so far …)" note: the text before it, trimmed.
    /// The portal strips it too; this keeps an older portal's or a cached line clean.
    static func withoutFilesNote(_ text: String) -> String {
        guard let r = text.range(of: "Files used so far", options: .caseInsensitive) else {
            return text.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        var head = text[..<r.lowerBound]
        while let last = head.last, last.isWhitespace { head = head.dropLast() }
        if head.last == "(" { head = head.dropLast() }
        return head.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// `withoutFilesNote`, nil when nothing is left.
    static func cleanLine(_ text: String?) -> String? {
        guard let text else { return nil }
        let s = withoutFilesNote(text)
        return s.isEmpty ? nil : s
    }

    /// Plain words for a bot command refusal from the portal or coordinator.
    static func commandError(_ code: String?, message: String? = nil) -> String {
        switch code {
        case "agent_not_connected": return "That machine isn't connected right now. Try again when it's online."
        case "not_your_machine": return "That machine isn't on this account."
        case "no_such_bot": return "That bit isn't on this machine anymore."
        case "coordinator_unreachable": return "Couldn't reach the EdgeCoder network. Try again in a moment."
        case "relay_view_only", "view_only": return "This machine is view-only from the web. Change it on the machine itself."
        case "not_authenticated": return "Your session ended. Sign in again."
        case "invalid_command", "invalid_bot": return message ?? "That wasn't accepted."
        case "too_many_pending": return "Too many new bits are waiting for a machine."
        case "github_unavailable": return "GitHub isn't set up for cloud bits yet."
        case "too_many_bots", "rate_limited": return message ?? "Too many right now. Try again later."
        case "not_supported": return "Cloud bits don't do that."
        case "cloud_bots_unavailable", "cloud_unavailable", "cloud_not_enabled": return "Cloud bits aren't available yet. Pick one of your machines."
        case "busy": return "Try again."
        case nil: return message ?? "The command didn't go through."
        default: return message ?? "The command didn't go through (\(code!))."
        }
    }

    /// A pending web-made bot's state in words.
    static func pendingState(_ p: PendingBot) -> String {
        if let e = p.error ?? p.message, !e.isEmpty, p.state == "failed" { return "Couldn't create: \(e)" }
        switch p.state {
        case "waiting": return "Waiting for a computer to come online"
        case "sent", "delivered": return "Sent; pick its folder in the desktop app"
        case "needs_folder": return "Pick its folder in the desktop app"
        case "created": return "Created"
        default: return p.state.replacingOccurrences(of: "_", with: " ")
        }
    }

    /// "Running", "Paused", "Idle" and the like from the desktop's status word.
    static func status(_ bot: BotSummary) -> String {
        if let held = bot.held, !held.isEmpty { return "Held: \(held)" }
        if !bot.enabled { return "Paused" }
        switch bot.status {
        case "running": return bot.activity.map { "Running · \($0)" } ?? "Running"
        case "waiting_approval", "awaiting_approval": return "Waiting for approval"
        case "paused": return "Paused"
        case "error": return "Error"
        case "idle": return "Idle"
        default: return bot.status.prefix(1).uppercased() + bot.status.dropFirst().replacingOccurrences(of: "_", with: " ")
        }
    }
}

/// Where a new bit runs (owner, 2026-12-01; the portal's src/portal/run-routing.ts): nobody picks a
/// computer. It is made in the cloud; where the portal has no cloud bits, the portal hands it to the
/// most recently active connected desktop app.
enum BitRouting {
    /// The `agentId` a new bit is sent with: the cloud, or nil (the portal picks a desktop).
    static func newBitTarget(hasCloud: Bool) -> String? { hasCloud ? BotTarget.cloudId : nil }

    /// The one neutral note under the form (never a machine's name).
    static func newBitNote(hasCloud: Bool) -> String {
        hasCloud ? "Runs in the cloud. Uses a connected desktop app when it needs one." : "Runs on a connected desktop app; pick its folder there."
    }
}
