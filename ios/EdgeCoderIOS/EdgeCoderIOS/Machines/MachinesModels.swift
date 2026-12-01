import Foundation

/// GET /portal/api/machines (src/portal/routes/machines.ts): the signed-in account's enrolled machines,
/// the same list as the web's Settings → Nodes → "Your machines' models". Only the fields the app
/// shows are decoded; everything is optional where an older machine may not report it.
struct MachinesListResponse: Decodable {
    let machines: [PortalMachine]
}

struct PortalMachine: Decodable, Equatable {
    let agentId: String
    let connected: Bool?
    let state: PortalMachineState?
    let stateAtMs: Double?
    let lastSeenMs: Double?
    /// Newer coordinators: the models a `compute: { target: "mine" }` chat can run here, shared on
    /// the network and kept for you only (too big to share).
    var networkModels: [String]? = nil
    var ownerModels: [String]? = nil
    /// Newer coordinators: cpu, apple, gpu, gpu.dc, or cloud (a hosted-API host), and its OS.
    var computeClass: String? = nil
    var os: String? = nil
}

/// The machine's own report (agent-supplied).
struct PortalMachineState: Decodable, Equatable {
    let activeModel: String?
    let reportedAtMs: Double?
    let remoteControl: String?
    /// The Ollama models on the machine (older coordinators send no networkModels / ownerModels).
    var installed: [Installed]? = nil

    struct Installed: Decodable, Equatable {
        let name: String
    }
}

/// One row on the Machines tab.
struct MachineRow: Equatable, Identifiable {
    var id: String { agentId }
    let agentId: String
    let name: String
    let online: Bool
    /// Last time the network heard from it (ms since 1970); nil when never.
    let lastSeenMs: Double?
    let model: String?
    /// nil when the bots list wasn't available.
    let botCount: Int?
    /// What it computes on ("Hosted API" for a cloud host on a provider's API key); nil when no
    /// coordinator has reported it.
    var kind: HardwareKind? = nil
    /// The device running this app.
    var isThisDevice = false
    /// False only for this device when it isn't one of the account's machines (see `thisDeviceNote`).
    var onAccount = true
    /// This device only: it holds a hosting registration, for an account it isn't listed in.
    var enrolledElsewhere = false
}

/// The device running the app, as the Machines tab lists it.
struct ThisDevice: Equatable {
    /// Its hosting agent id (SwarmRuntimeController.agentId).
    let agentId: String
    /// The device's own name ("Cody's iPhone").
    let name: String
    /// It holds a hosting registration (a token from POST /nodes/enroll).
    let enrolled: Bool
}

enum MachinesDirectory {
    /// The machines list, named and counted from the bots list (GET /portal/api/bots) when it has
    /// them: online first, then by name.
    static func rows(machines: MachinesListResponse, bots: BotsListResponse?, thisDevice: ThisDevice? = nil) -> [MachineRow] {
        var names: [String: String] = [:]
        for t in bots?.targets ?? [] { names[t.agentId] = t.machineName }
        for m in bots?.machines ?? [] { names[m.agentId] = m.machineName }
        let botMachines = Dictionary((bots?.machines ?? []).map { ($0.agentId, $0) }, uniquingKeysWith: { a, _ in a })
        var counts: [String: Int] = [:]
        for b in bots?.bots ?? [] { if let a = b.machine?.agentId { counts[a, default: 0] += 1 } }

        var rows = machines.machines.map { m -> MachineRow in
            let isThis = thisDevice.map { $0.agentId == m.agentId } ?? false
            let fallback = isThis ? thisDevice!.name : m.agentId
            let name = names[m.agentId].flatMap { $0.isEmpty ? nil : $0 } ?? fallback
            let online = (m.connected ?? false) || (botMachines[m.agentId]?.online ?? false)
            let seen = [m.lastSeenMs, m.stateAtMs, m.state?.reportedAtMs, botMachines[m.agentId]?.reportedAtMs].compactMap { $0 }.max()
            let model = m.state?.activeModel.flatMap { $0.isEmpty ? nil : $0 }
            var kind: HardwareKind? = m.computeClass.map { HardwareKind.of(computeClass: $0, os: m.os) }
            if kind == nil && (isThis || m.os?.lowercased() == "ios") { kind = .apple }
            return MachineRow(agentId: m.agentId, name: name, online: online, lastSeenMs: seen, model: model,
                              botCount: bots == nil ? nil : counts[m.agentId, default: 0], kind: kind, isThisDevice: isThis)
        }
        // This device even when it isn't one of the account's machines: said plainly, never listed as one.
        if let d = thisDevice, !d.agentId.isEmpty, !rows.contains(where: { $0.isThisDevice }) {
            rows.append(MachineRow(agentId: d.agentId, name: d.name, online: false, lastSeenMs: nil, model: nil, botCount: nil,
                                   kind: .apple, isThisDevice: true, onAccount: false, enrolledElsewhere: d.enrolled))
        }
        // This device first, then online, then by name.
        return rows.sorted {
            ($0.isThisDevice ? 0 : 1, $0.online ? 0 : 1, $0.name.lowercased()) < ($1.isThisDevice ? 0 : 1, $1.online ? 0 : 1, $1.name.lowercased())
        }
    }

    /// Why this device isn't in the account's list, in one line; nil when it is.
    static func thisDeviceNote(_ row: MachineRow) -> String? {
        guard row.isThisDevice, !row.onAccount else { return nil }
        return row.enrolledElsewhere
            ? "Set up for hosting on another account you signed in with."
            : "Not set up for hosting yet."
    }

    static let emptyMessage = "No machines yet. Add one from the EdgeCoder desktop app or a Linux/GPU server — see edgecoder.io/docs"

    /// "Online", or "Last seen 5 min ago" / "Not connected yet" (never "Offline").
    static func status(_ row: MachineRow, now: Date = Date()) -> String {
        if row.isThisDevice && !row.onAccount { return "Not on this account" }
        if row.online { return "Online" }
        guard let ms = row.lastSeenMs, ms > 0 else { return "Not connected yet" }
        return "Last seen \(ago(ms: ms, now: now))"
    }

    /// "just now", "5 min ago", "3 h ago", "2 days ago".
    static func ago(ms: Double, now: Date = Date()) -> String {
        let s = max(0, now.timeIntervalSince1970 - ms / 1000)
        if s < 60 { return "just now" }
        if s < 3600 { return "\(Int(s / 60)) min ago" }
        if s < 86_400 { return "\(Int(s / 3600)) h ago" }
        let d = Int(s / 86_400)
        return d == 1 ? "1 day ago" : "\(d) days ago"
    }

    static func botsLabel(_ n: Int) -> String { n == 1 ? "1 bit" : "\(n) bits" }
}
