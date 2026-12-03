import Foundation

/// GET /portal/api/models (src/portal/routes/chat.ts): the portal's default-chat models (`local`)
/// and the network's models (`swarm`), signed in. The coordinator's own /models/available answers
/// 401 to the app, so the picker asks the portal.
struct PortalModelsResponse: Decodable, Equatable {
    let local: [PortalLocalModel]?
    let swarm: [PortalSwarmModel]?
}

struct PortalLocalModel: Decodable, Equatable {
    let name: String
    let parameterSize: String?
    let quantization: String?
    let running: Bool?
}

/// One network model: its size (billions of parameters) and how many agents serve it.
/// A network model's price per million tokens (GET /portal/api/models?cloud=1).
struct SwarmTokenPrice: Decodable, Equatable {
    let input: Double
    let output: Double
    var cachedInput: Double? = nil
}

struct PortalSwarmModel: Decodable, Equatable, Identifiable {
    let model: String
    let paramSize: Double
    let agentCount: Int
    /// EdgeCoder's pick (src/common/model-curation.ts); false: a community model a host added, which
    /// the picker tags "Community" and asks about first (CommunityModels). Absent from older portals.
    var curated: Bool? = nil
    var id: String { model }
    /// A model a host added that EdgeCoder hasn't reviewed (the server says so).
    var isCommunity: Bool { curated == false }

    /// Price per million tokens (GET /portal/api/models?cloud=1); absent from older portals.
    var cSatsPerMTokens: SwarmTokenPrice? = nil
    /// An EdgeCoder cloud model (always available while its cloud host is online).
    var cloud: Bool? = nil
    /// "Cloud", "Cloud · recommended", "Cloud · premium" for cloud models.
    var label: String? = nil
    var available: Bool { agentCount > 0 }
    var isCloud: Bool { cloud == true }

    /// The picker's cost line, as the desktop shows it (src/common/reply-cost.ts REFERENCE_REPLY:
    /// 200K input tokens, half cached, and 5K output): "~80 cSats per long reply"; nil without a price.
    var costLine: String? {
        guard let p = cSatsPerMTokens, p.input > 0 else { return nil }
        let cachedRate = (p.cachedInput ?? -1) >= 0 ? p.cachedInput! : p.input
        let amount = (100_000 * p.input + 100_000 * cachedRate + 5_000 * p.output) / 1_000_000
        let v = amount >= 100 ? (amount / 10).rounded() * 10 : max(1, amount.rounded())
        let f = NumberFormatter(); f.numberStyle = .decimal; f.maximumFractionDigits = 0
        return "~\(f.string(from: NSNumber(value: v)) ?? String(Int(v))) cSats per long reply"
    }

    /// What sits under the name: "Cloud · recommended" or "1 machine".
    var whereLine: String {
        if isCloud { return label ?? "Cloud" }
        return "\(agentCount) machine\(agentCount == 1 ? "" : "s")"
    }
}

/// One "My machines" row: a model one of your online machines can run, free.
struct OwnModelRow: Equatable, Identifiable {
    let model: String
    let machineName: String
    let agentId: String
    var id: String { "\(agentId)|\(model)" }
    /// The chat's stored choice for it (ModelChoice).
    var choice: String { ModelChoice.mine(model) }
}

/// What the picker shows beyond this device and nearby devices.
struct ModelPickerRemote: Equatable {
    var own: [OwnModelRow] = []
    var network: [PortalSwarmModel] = []
}

/// The chat's model choice is one string (Conversation.selectedModel), with the same ids the
/// desktop app and external tools use (desktop/src/lib/compute-choice.ts): nil is Auto,
/// "mine/<model>" is your own machines, anything else a model on this device, a nearby device or
/// the network. The portal (chatComputeSchema) runs "mine" on whichever of your online machines
/// has the model; it can't target one machine.
enum ModelChoice {
    static let minePrefix = "mine/"

    static func mine(_ model: String) -> String { minePrefix + model }

    /// The model of a "mine/<model>" choice, else nil.
    static func ownModel(_ choice: String?) -> String? {
        guard let c = choice, c.hasPrefix(minePrefix), c.count > minePrefix.count else { return nil }
        return String(c.dropFirst(minePrefix.count))
    }

    /// The portal chat's `compute` for a choice.
    static func compute(for choice: String?) -> PortalChatCompute {
        guard let choice else { return .auto }
        if let m = ownModel(choice) { return .mine(model: m) }
        return .network(model: choice)
    }

    /// The model chip: "Auto", "My machines · qwen3.5:9b", or the model.
    static func label(_ choice: String?) -> String {
        guard let choice else { return "Auto" }
        if let m = ownModel(choice) { return "My machines \u{00B7} \(m)" }
        return choice
    }
}

enum ModelPickerSections {
    /// "My machines": one row per model per online machine, by model then machine name. A machine's
    /// models are what the coordinator says a "mine" chat can run there (networkModels + ownerModels),
    /// else its installed Ollama models, else its active model. Names come from the bots list when
    /// it has them (MachinesDirectory).
    static func ownModels(machines: MachinesListResponse, bots: BotsListResponse? = nil) -> [OwnModelRow] {
        let rows = Dictionary(MachinesDirectory.rows(machines: machines, bots: bots).map { ($0.agentId, $0) }, uniquingKeysWith: { a, _ in a })
        var out: [OwnModelRow] = []
        for m in machines.machines {
            guard let row = rows[m.agentId], row.online else { continue }
            var models = (m.networkModels ?? []) + (m.ownerModels ?? [])
            if models.isEmpty { models = (m.state?.installed ?? []).map(\.name) }
            if models.isEmpty, let a = m.state?.activeModel { models = [a] }
            var seen = Set<String>()
            for model in models where !model.isEmpty && seen.insert(model).inserted {
                out.append(OwnModelRow(model: model, machineName: row.name, agentId: m.agentId))
            }
        }
        return out.sorted { ($0.model.lowercased(), $0.machineName.lowercased()) < ($1.model.lowercased(), $1.machineName.lowercased()) }
    }

    /// The network section: models with agents first, then by name.
    static func network(_ models: PortalModelsResponse) -> [PortalSwarmModel] {
        // Cloud models first, in the server's order (it ranks them); then the rest, available first, by name.
        let rows = models.swarm ?? []
        let cloud = rows.filter { $0.isCloud }
        let rest = rows.filter { !$0.isCloud }.sorted { ($0.available ? 0 : 1, $0.model.lowercased()) < ($1.available ? 0 : 1, $1.model.lowercased()) }
        return cloud + rest
    }

    static func build(models: PortalModelsResponse?, machines: MachinesListResponse?, bots: BotsListResponse? = nil) -> ModelPickerRemote {
        ModelPickerRemote(own: machines.map { ownModels(machines: $0, bots: bots) } ?? [],
                          network: models.map(network) ?? [])
    }

    /// The footer under the remote sections, or nil when there's nothing to say.
    static func footer(signedIn: Bool, loaded: Bool, machinesFailed: Bool, modelsFailed: Bool, remote: ModelPickerRemote) -> String? {
        if !signedIn { return "Sign in to use your machines and the EdgeCoder network." }
        switch (machinesFailed, modelsFailed) {
        case (true, true): return "Couldn't load your machines and network models \u{2014} pull to retry"
        case (true, false): return "Couldn't load your machines \u{2014} pull to retry"
        case (false, true): return "Couldn't load network models \u{2014} pull to retry"
        case (false, false):
            if loaded && remote.own.isEmpty && remote.network.isEmpty { return "No machines online and no network models right now." }
            return nil
        }
    }
}
