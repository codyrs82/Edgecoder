import Foundation

enum AppEnvironment: String, CaseIterable {
    case production
    case staging
    case local
}

struct AppConfig {
    let environment: AppEnvironment
    let portalBaseURL: URL
    let controlPlaneBaseURL: URL
    let coordinatorBootstrapURL: URL
    let relyingPartyId: String
    let passkeyOrigin: String

    static let production = AppConfig(
        environment: .production,
        portalBaseURL: URL(string: "https://edgecoder.io")!,
        controlPlaneBaseURL: URL(string: "https://coordinator.edgecoder.io")!,
        coordinatorBootstrapURL: URL(string: "https://coordinator.edgecoder.io")!,
        relyingPartyId: "edgecoder.io",
        passkeyOrigin: "https://edgecoder.io"
    )

    static let staging = AppConfig(
        environment: .staging,
        // The Fly origins (*.fly.dev) only answer through Cloudflare (docs/security/cloudflare.md),
        // so staging reaches the same services by their public names.
        portalBaseURL: URL(string: "https://edgecoder.io")!,
        controlPlaneBaseURL: URL(string: "https://coordinator-eu.edgecoder.io")!,
        coordinatorBootstrapURL: URL(string: "https://coordinator-eu.edgecoder.io")!,
        relyingPartyId: "edgecoder.io",
        passkeyOrigin: "https://edgecoder.io"
    )

    static let local = AppConfig(
        environment: .local,
        portalBaseURL: URL(string: "http://127.0.0.1:4301")!,
        controlPlaneBaseURL: URL(string: "http://127.0.0.1:4301")!,
        coordinatorBootstrapURL: URL(string: "http://127.0.0.1:4301")!,
        relyingPartyId: "localhost",
        passkeyOrigin: "http://127.0.0.1:4301"
    )

    static var current: AppConfig {
        let env = ProcessInfo.processInfo.environment["EDGECODER_IOS_ENV"]?.lowercased()
        if env == "staging" {
            return .staging
        }
        if env == "local" {
            return .local
        }
        return .production
    }
}
