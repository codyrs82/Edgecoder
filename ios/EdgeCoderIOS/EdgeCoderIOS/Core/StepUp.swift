import Foundation

/// The portal's 403 `step_up_required` (src/portal/code-step-up.ts): Full access and commands that
/// make a Mac act need a passkey or authenticator / recovery code made in this same portal session
/// within `stepUpSeconds`. APIClient catches it for every call, shows the step-up sheet
/// (Auth/StepUpSheet.swift) and retries the call once after a step-up.
struct StepUpChallenge: Equatable, Identifiable {
    let scope: String
    /// "passkey", "totp", "recovery_code". Empty: the account has no second factor yet.
    let methods: [String]
    let stepUpSeconds: Int
    let message: String

    var id: String { scope }
    var hasPasskey: Bool { methods.contains("passkey") }
    var hasAuthenticator: Bool { methods.contains("totp") }
    var hasRecoveryCode: Bool { methods.contains("recovery_code") }
    var hasFactor: Bool { hasPasskey || hasAuthenticator || hasRecoveryCode }
    var minutes: Int { max(1, Int((Double(stepUpSeconds) / 60).rounded())) }

    /// The challenge in a portal answer, or nil when the answer is anything else.
    static func parse(status: Int, data: Data) -> StepUpChallenge? {
        guard status == 403, let body = try? JSONDecoder().decode(Body.self, from: data), body.error == "step_up_required" else { return nil }
        let message = body.message?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return StepUpChallenge(
            scope: body.scope ?? "mac_command",
            methods: body.methods ?? [],
            stepUpSeconds: body.stepUpSeconds ?? 300,
            message: message.isEmpty ? "Confirm it's you to continue." : message
        )
    }

    private struct Body: Decodable {
        let error: String?
        let scope: String?
        let methods: [String]?
        let stepUpSeconds: Int?
        let message: String?
    }
}

/// Shows the step-up and answers true once this session has made one.
typealias StepUpConfirm = (StepUpChallenge) async -> Bool

enum StepUp {
    /// Tells the portal this client shows its own step-up screen (STEP_UP_CLIENT_HEADER).
    static let clientHeader = "x-edgecoder-step-up"

    /// Set by the app at launch (StepUpCoordinator). nil (unit tests): refusals come back as they are.
    static var confirm: StepUpConfirm?

    /// Sends, and when the portal asks for a step-up, confirms and sends the same request once more.
    /// Without a step-up (cancelled, no factor) the first answer comes back for the caller to show.
    static func perform(
        confirm: StepUpConfirm?,
        send: () async throws -> (status: Int, data: Data)
    ) async throws -> (status: Int, data: Data) {
        let first = try await send()
        guard let confirm, let challenge = StepUpChallenge.parse(status: first.status, data: first.data) else { return first }
        guard await confirm(challenge) else { return first }
        try Task.checkCancellation()
        return try await send()
    }
}

enum StepUpError: LocalizedError, Equatable {
    case server(code: String, status: Int)

    var errorDescription: String? {
        switch self {
        case .server(let code, let status):
            switch code {
            case "two_factor_code_invalid": return "That code isn't right. Use the current code from your authenticator app, or a recovery code."
            case "two_factor_rate_limited": return "Too many wrong codes. Wait 15 minutes and try again."
            case "two_factor_not_enabled": return "This account has no authenticator app. Use your passkey."
            case "invalid_request": return "Enter the 6-digit code, or a recovery code."
            case "passkey_challenge_invalid": return "The passkey request expired. Try again."
            case "passkey_credential_not_found": return "That passkey isn't on this account."
            case "passkey_verification_failed": return "The passkey couldn't be verified. Try again."
            case "passkey_not_registered": return "This account has no passkey yet."
            case "passkeys_not_configured", "portal_database_not_configured": return "Confirming it's you isn't available right now. Try again shortly."
            case "not_authenticated": return "Your sign-in ended. Sign in again."
            default: return code.isEmpty ? "Couldn't confirm it's you (HTTP \(status))." : "Couldn't confirm it's you (\(code))."
            }
        }
    }

    static func from(status: Int, data: Data) -> StepUpError {
        let code = (try? JSONDecoder().decode([String: AnyDecodableString].self, from: data))?["error"]?.value ?? ""
        return .server(code: code, status: status)
    }
}

/// Reads a string field and ignores the others' types.
struct AnyDecodableString: Decodable {
    let value: String?
    init(from decoder: Decoder) throws {
        value = try? decoder.singleValueContainer().decode(String.self)
    }
}

/// The portal calls that make a step-up for this session. They go through the same client (and so
/// the same session cookie) as the command that asked for it: the portal binds the step-up to the
/// sha256 of that session token.
struct StepUpVerifier {
    typealias Post = (_ path: String, _ body: Encodable) async throws -> (status: Int, data: Data)

    static let codePath = "/portal/api/security/2fa/verify"
    static let passkeyOptionsPath = "/portal/api/security/2fa/passkey/options"
    static let passkeyVerifyPath = "/portal/api/security/2fa/passkey/verify"

    let post: Post

    /// The app's portal client, without the step-up wrapper (these calls never ask for one).
    static var app: StepUpVerifier {
        StepUpVerifier { path, body in
            try await APIClient.shared.requestRaw(baseURL: APIClient.shared.config.portalBaseURL, path: path, method: "POST", body: body, stepUp: false)
        }
    }

    /// An authenticator code (spaces dropped) or a recovery code (as typed; the portal ignores case and dashes).
    static func normalized(_ code: String, recovery: Bool) -> String {
        let trimmed = code.trimmingCharacters(in: .whitespacesAndNewlines)
        return recovery ? trimmed : trimmed.filter { !$0.isWhitespace }
    }

    func verify(code: String) async throws {
        let r = try await post(Self.codePath, ["code": code])
        guard (200...299).contains(r.status) else { throw StepUpError.from(status: r.status, data: r.data) }
    }

    func verifyPasskey(_ body: PasskeyRequests.AssertionBody) async throws {
        let r = try await post(Self.passkeyVerifyPath, body)
        guard (200...299).contains(r.status) else { throw StepUpError.from(status: r.status, data: r.data) }
    }
}
