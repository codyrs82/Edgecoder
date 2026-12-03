import Combine
import Foundation

/// A bit a Mac's desktop app reported to your account itself (GET /portal/api/bots `desktopBits`,
/// src/portal/desktop-bits.ts): the Mac sidebar's row (name, role, avatar, status, its one line,
/// its time), never instructions or folders. Listed with the account's other bits (never under a
/// machine's name) and opened here read-only: messages reach it when its desktop app is connected.
/// Lenient: a field an older or newer portal leaves out never fails the list.
struct DesktopBit: Decodable, Equatable, Identifiable {
    let id: String
    let name: String
    let role: String
    let color: String?
    let avatarShape: String?
    let status: String
    /// The Mac's own words for the line under its name ("Paused · Stopped after 40 steps").
    let statusLine: String
    let atMs: Double?
    let deviceId: String

    init(id: String, name: String, role: String = "", color: String? = nil, avatarShape: String? = nil, status: String = "idle", statusLine: String = "", atMs: Double? = nil, deviceId: String) {
        self.id = id
        self.name = name
        self.role = role
        self.color = color
        self.avatarShape = avatarShape
        self.status = status
        self.statusLine = statusLine
        self.atMs = atMs
        self.deviceId = deviceId
    }

    enum CodingKeys: String, CodingKey { case id, name, role, color, avatarShape, status, statusLine, atMs, deviceId }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? "Bit"
        role = (try? c.decodeIfPresent(String.self, forKey: .role)) ?? ""
        color = (try? c.decodeIfPresent(String.self, forKey: .color))
        avatarShape = (try? c.decodeIfPresent(String.self, forKey: .avatarShape))
        status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "idle"
        statusLine = (try? c.decodeIfPresent(String.self, forKey: .statusLine)) ?? ""
        atMs = (try? c.decodeIfPresent(Double.self, forKey: .atMs))
        deviceId = (try? c.decodeIfPresent(String.self, forKey: .deviceId)) ?? ""
    }

    /// The line under its name: the Mac's words (never a "(Files used so far …)" note), else its status in words.
    var line: String { BotsFormat.cleanLine(statusLine) ?? AccountBits.statusWord(status) }

    /// Needs you (the web and the Mac colour these lines).
    var needsAttention: Bool { AccountBits.attentionStatuses.contains(status) }
}

/// One bit in the drawer's Bits list, the same row as the web's sidebar and the Mac's
/// (src/portal/pages/sidebar-bits.ts, desktop ConversationSidebar.svelte): avatar, "Name · role",
/// its time, one line. A bit is an account item: no machine name and no Cloud pill (cloud is the
/// default; where it runs is routed behind the scenes).
struct AccountBitRow: Identifiable, Equatable {
    enum Kind: Equatable {
        case cloud
        /// Relayed by a computer's hosting agent: opens here with its controls.
        case machine(agentId: String)
        /// Reported by its desktop app only: opens here read-only.
        case reported(DesktopBit)
    }

    let id: String
    let botId: String
    let kind: Kind
    let name: String
    let role: String
    let color: String?
    /// Its avatar: a Bits character id or a classic shape (BitAvatarKind.of).
    let avatarShape: String?
    /// Its status, for the avatar's face.
    let status: String
    /// The one line under the name ("Paused · Stopped after 40 steps").
    let line: String
    let at: Date?
    let warn: Bool
    let running: Bool

    var isCloud: Bool { kind == .cloud }
    /// Reported by its desktop app only (opens read-only).
    var reported: DesktopBit? {
        if case .reported(let d) = kind { return d }
        return nil
    }
    /// Where its page lives: "cloud" or the relaying agent's id; nil for a reported bit.
    var agentId: String? {
        switch kind {
        case .cloud: return BotTarget.cloudId
        case .machine(let a): return a
        case .reported: return nil
        }
    }
}

/// The account's bits as every app lists them: cloud bits, bits a Mac's hosting agent relays, and
/// bits a Mac's desktop app reports itself. Pure (tested); AccountBitsStore loads them.
enum AccountBits {
    static let attentionStatuses: Set<String> = ["needs_approval", "waiting_approval", "awaiting_approval", "over_budget", "out_of_csats", "needs_folder"]

    /// The desktop's status words (desktop/src/lib/bots.ts) for a status with no line of its own.
    static func statusWord(_ status: String) -> String {
        switch status {
        case "running": return "Working…"
        case "needs_approval", "waiting_approval", "awaiting_approval": return "Needs approval"
        case "paused": return "Paused"
        case "over_budget": return "Budget spent"
        case "out_of_csats": return "Out of cSats"
        case "needs_folder": return "Needs folder"
        case "waiting_network": return "Waiting for the network"
        case "error": return "Last run failed"
        default: return "Idle"
        }
    }

    /// The web sidebar's line for a cloud or relayed bit (sidebar-bits.ts botSidebarLine).
    static func line(_ b: BotSummary) -> String {
        let activity = BotsFormat.cleanLine(b.activity)
        let summary = BotsFormat.cleanLine(b.lastRun?.summary)
        if b.isCloud {
            if b.status == "running" { return activity ?? "Working…" }
            return b.enabled ? "Idle" : "Paused"
        }
        // Its computer away: the cloud running it (or about to) shows; otherwise the bit's own status,
        // never a waiting line (owner, 2026-12-02: nothing waits on the desktop).
        if let r = b.runner, r.state == "cloud" || r.state == "grace" { return r.text }
        if b.status == "running" {
            if let a = activity, !a.hasPrefix("Auto: "), !a.hasPrefix("Compute: ") { return "Working: \(a)" }
            return "Working…"
        }
        if ["needs_approval", "waiting_approval", "awaiting_approval"].contains(b.status) { return "Needs approval" }
        if b.status == "paused" || !b.enabled {
            if let s = summary, b.lastRun?.status != "failed" { return "Paused · \(s)" }
            return "Paused"
        }
        if b.status == "error" { return "Last run failed" }
        return summary ?? statusWord(b.status)
    }

    private static func date(_ ms: Double?) -> Date? {
        guard let ms, ms > 0 else { return nil }
        return Date(timeIntervalSince1970: ms / 1000)
    }

    /// Every bit, newest first (the web's and the Mac's order): cloud, relayed, then reported ones
    /// no relay already lists (the portal leaves those out too; this also drops a repeat).
    static func rows(_ r: BotsListResponse) -> [AccountBitRow] {
        var seen = Set<String>()
        var out: [AccountBitRow] = []
        for b in r.bots {
            let at = date(b.lastRun?.endedAtMs ?? b.lastRun?.startedAtMs)
            if b.isCloud {
                out.append(AccountBitRow(id: "cloud/\(b.botId)", botId: b.botId, kind: .cloud, name: b.name, role: b.role ?? "", color: b.color, avatarShape: b.avatarShape, status: b.status, line: line(b), at: at, warn: attentionStatuses.contains(b.status), running: b.isRunning))
            } else if let agent = b.machine?.agentId ?? b.agentId {
                out.append(AccountBitRow(id: "\(agent)/\(b.botId)", botId: b.botId, kind: .machine(agentId: agent), name: b.name, role: b.role ?? "", color: b.color, avatarShape: b.avatarShape, status: b.status, line: line(b), at: at, warn: attentionStatuses.contains(b.status), running: b.isRunning))
            } else {
                continue
            }
            seen.insert(b.botId)
        }
        // A bit two desktops reported is one row: the portal sends the newest report first.
        for d in r.desktopBits ?? [] where !seen.contains(d.id) {
            seen.insert(d.id)
            out.append(AccountBitRow(id: "desktop/\(d.id)", botId: d.id, kind: .reported(d), name: d.name, role: d.role, color: d.color, avatarShape: d.avatarShape, status: d.status, line: d.line, at: date(d.atMs), warn: d.needsAttention, running: d.status == "running"))
        }
        // Stable: equal times keep the order above.
        return out.enumerated().sorted { a, b in
            let ta = a.element.at?.timeIntervalSince1970 ?? 0, tb = b.element.at?.timeIntervalSince1970 ?? 0
            return ta != tb ? ta > tb : a.offset < b.offset
        }.map(\.element)
    }
}

/// The account's bits for the drawer's Bits list (AccountBits.rows): loaded from GET
/// /portal/api/bots when the drawer shows, on pull to refresh, when the app comes to the
/// foreground, and every 30 s while the drawer shows (the web's sidebar polls the same way).
@MainActor
final class AccountBitsStore: ObservableObject {
    @Published private(set) var rows: [AccountBitRow] = []
    /// The portal takes new bits (the + shows).
    @Published private(set) var canCreate = true

    private let fetch: () async throws -> BotsListResponse
    private var inFlight: Task<Void, Never>?

    init(fetch: @escaping () async throws -> BotsListResponse = {
        try await APIClient.shared.request(baseURL: APIClient.shared.config.portalBaseURL, path: "/portal/api/bots")
    }) {
        self.fetch = fetch
    }

    func refresh() async {
        if let inFlight { return await inFlight.value }
        let t = Task { [weak self] in
            guard let self else { return }
            do {
                let r = try await self.fetch()
                self.rows = AccountBits.rows(r)
                self.canCreate = r.cloudTarget != nil || !r.machineTargets.isEmpty || r.canCreate == true
            } catch {
                // Signed out or offline: the last list stays until the next try.
            }
        }
        inFlight = t
        await t.value
        inFlight = nil
    }

    /// Signed out: nothing of the last account stays.
    func clear() {
        rows = []
    }
}

/// Opens a bit (or the New bit form) on the Bits tab from elsewhere (the drawer's Bits list).
@MainActor
final class BitsRouter: ObservableObject {
    struct Route: Hashable, Identifiable {
        let agentId: String
        let botId: String
        let title: String
        var id: String { "\(agentId)/\(botId)" }
    }

    @Published var openNew = false
    @Published var open: Route?
    /// A bit only its desktop app reports (read-only).
    @Published var openReported: DesktopBit?
}
