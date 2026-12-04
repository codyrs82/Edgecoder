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

/// Which coordinator address the app may use. The Fly origins (`<app>.fly.dev`) refuse internet
/// requests since the coordinators moved behind Cloudflare (403, docs/security/cloudflare.md), so no
/// source (a saved setting, the Settings field, a discovery answer, an old build's default) may put
/// one in use: the seeds map to their public names, any other `*.fly.dev` to the bootstrap.
enum CoordinatorURLPolicy {
    /// The seeds' Fly origins and the public names that front them (same coordinators, same tokens).
    static let publicNames: [String: String] = [
        "edgecoder-seed.fly.dev": "coordinator.edgecoder.io",
        "edgecoder-seed-eu.fly.dev": "coordinator-eu.edgecoder.io"
    ]

    /// Coordinators that are gone for good: using one again needs a new enrolment, not a new name.
    static let defunctHostMarkers = [
        "control.edgecoder.io",
        // The retired SIN and JNB test coordinators (shut down; never reach them again).
        "edgecoder-coord-sin",
        "edgecoder-coord3-jnb"
    ]

    static func isFlyOrigin(_ host: String) -> Bool {
        let h = host.lowercased()
        return h == "fly.dev" || h.hasSuffix(".fly.dev")
    }

    static func isDefunct(_ raw: String) -> Bool {
        let lowered = raw.lowercased()
        return defunctHostMarkers.contains { lowered.contains($0) }
    }

    /// The address to use for `raw`: unchanged unless it names a Fly origin, which becomes its
    /// public name (path and port dropped) or, for any other `*.fly.dev`, `bootstrap`.
    static func normalized(_ raw: String, bootstrap: URL) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let components = URLComponents(string: trimmed), let host = components.host, isFlyOrigin(host) else {
            return raw
        }
        if let publicHost = publicNames[host.lowercased()] { return "https://\(publicHost)" }
        return bootstrap.absoluteString
    }

    /// A coordinator answer that means "not this address": a 421 Misdirected Request (a connection
    /// opened before the move behind the edge), or a 403 that is the origin lock (`origin_locked`) or
    /// carries no coordinator error at all (a proxy's page). A 403 with any other coordinator error
    /// (a refused agent) is about the agent, not the address.
    static func isRefusedAddress(status: Int, error: String?) -> Bool {
        if status == 421 { return true }
        return status == 403 && (error == nil || error == "origin_locked")
    }

    /// Where to go after `refused` turned the app away: the address discovery found, when it found
    /// one that is usable and different, else `bootstrap`.
    static func addressAfterRefusal(refused: String, discovered: String?, bootstrap: URL) -> String {
        if let discovered {
            let candidate = normalized(discovered, bootstrap: bootstrap)
            if !candidate.isEmpty, !isDefunct(candidate), !sameOrigin(candidate, refused) { return candidate }
        }
        return bootstrap.absoluteString
    }

    static func sameOrigin(_ a: String, _ b: String) -> Bool {
        func key(_ s: String) -> String? {
            guard let c = URLComponents(string: s.trimmingCharacters(in: .whitespacesAndNewlines)), let host = c.host else { return nil }
            return "\(c.scheme?.lowercased() ?? "")://\(host.lowercased()):\(c.port ?? -1)"
        }
        guard let ka = key(a), let kb = key(b) else { return false }
        return ka == kb
    }
}
