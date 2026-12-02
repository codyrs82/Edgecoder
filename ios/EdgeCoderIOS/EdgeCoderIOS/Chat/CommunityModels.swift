import Foundation

/// "Allow community models" (site-docs/guide/community-models.md): one setting on the account
/// (portal GET/PUT /me/community-models), the same on the web, every Mac and this iPhone. The
/// picker tags community models and asks before one is used while it is off; the coordinator
/// refuses one for an account that has it off, whatever the app does.
struct CommunityModelsSetting: Codable, Equatable {
    let allowCommunityModels: Bool
}

enum CommunityModels {
    /// The one line the picker shows before a community model is used with the setting off.
    static let prompt = "This model was added by a host and isn't reviewed by EdgeCoder."
    static let allowButton = "Allow community models"

    /// Picking `model` asks first: a community model while the setting is off (or not yet read).
    static func needsAsk(_ model: PortalSwarmModel, allowed: Bool?) -> Bool {
        model.isCommunity && allowed != true
    }

    /// The account's setting, or nil when it couldn't be read.
    static func load() async -> Bool? {
        let api = APIClient.shared
        let r: CommunityModelsSetting? = try? await api.request(baseURL: api.config.portalBaseURL, path: "/me/community-models")
        return r?.allowCommunityModels
    }

    /// Turn the setting on or off on the account; returns what was saved.
    static func set(_ on: Bool) async throws -> Bool {
        let api = APIClient.shared
        let r: CommunityModelsSetting = try await api.request(baseURL: api.config.portalBaseURL, path: "/me/community-models", method: "PUT", body: CommunityModelsSetting(allowCommunityModels: on))
        return r.allowCommunityModels
    }
}
