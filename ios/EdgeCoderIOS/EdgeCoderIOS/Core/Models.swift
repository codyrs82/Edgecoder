import Foundation

struct PortalUser: Codable, Equatable {
    let userId: String
    let email: String
    let emailVerified: Bool
}

struct AuthResponse: Codable {
    let ok: Bool
    let user: PortalUser?
}

struct WalletOnboardingStatus: Codable {
    let accountId: String
    let network: String
    let createdAtMs: Double
    let acknowledgedAtMs: Double?
}

struct WalletGuidance: Codable {
    let title: String
    let steps: [String]
}

struct WalletOnboardingSignupPayload: Codable {
    let created: Bool
    let accountId: String
    let network: String
    let seedPhrase: String?
    let guidance: WalletGuidance?
}

struct SignupResponse: Codable {
    let ok: Bool
    let userId: String
    let emailVerification: String
    let walletOnboarding: WalletOnboardingSignupPayload?
}

struct EnrollmentResponse: Codable {
    let ok: Bool
    let nodeId: String
    let nodeKind: String
    let registrationToken: String
    let active: Bool
    let nodeApproved: Bool
}

struct PasskeyOptionsResponse: Codable {
    let challengeId: String
    let options: PasskeyPublicKeyOptions
}

struct PasskeyPublicKeyOptions: Codable {
    let challenge: String
    let user: PasskeyUser?
    let allowCredentials: [PasskeyCredentialDescriptor]?
    let excludeCredentials: [PasskeyCredentialDescriptor]?

    struct PasskeyUser: Codable {
        let id: String
        let name: String?
        let displayName: String?
    }
}

struct PasskeyCredentialDescriptor: Codable {
    let id: String
    let transports: [String]?
}

/// GET /nodes/discover-coordinator (portal; the agent's registration token): the platform
/// coordinator for this device's region, or null when none is healthy.
struct PortalCoordinatorResponse: Codable {
    let coordinatorUrl: String?
    let coordinatorNodeId: String?
    let region: String?
    let source: String?
    let reason: String?
}

struct DiscoveryResponse: Codable {
    struct CoordinatorRecord: Codable, Hashable {
        let peerId: String
        let coordinatorUrl: String
        let source: String
    }

    let generatedAt: Double
    let count: Int
    let coordinators: [CoordinatorRecord]
}

struct AuthCapabilitiesPayload: Codable {
    struct PasskeyPayload: Codable {
        let enabled: Bool
        let rpId: String
        let allowedOrigins: [String]
    }

    struct OAuthPayload: Codable {
        let google: Bool
        let microsoft: Bool
        let apple: Bool
    }

    let password: Bool
    let passkey: PasskeyPayload
    let oauth: OAuthPayload
}

// MARK: - Wallet (portal /portal/api/wallet/overview, /portal/api/wallet/topup, /wallet/payouts/withdraw)
// docs/design/wallet-and-market.md. Every field is optional where the coordinator may not send it,
// so an older coordinator degrades to "–" instead of failing to decode.

struct WalletOverview: Decodable {
    struct Fees: Decodable { let purchaseFeeBps: Int?; let networkFeeBps: Int? }
    struct Topup: Decodable { let minSats: Int; let maxSats: Int }
    struct RecentRow: Decodable, Identifiable {
        var id: String { "\(atMs)-\(reason)" }
        let type: String
        let cSats: Double
        let reason: String
        let atMs: Double
    }
    struct ClassPrice: Decodable { let label: String?; let cSatsPerSecondBaseTier: Double? }
    struct ModelPrice: Decodable, Identifiable {
        struct PerMTokens: Decodable { let input: Double; let output: Double }
        var id: String { model }
        let model: String
        let agents: Int?
        let cSatsPerMTokens: PerMTokens?
    }
    struct PayoutBalance: Decodable {
        let earnedMsat: Double
        let heldMsat: Double
        let maturesAtMs: Double?
        let paidMsat: Double
        let pendingMsat: Double
        let payableMsat: Double
    }
    struct PayoutPolicy: Decodable {
        struct Limits: Decodable { let maxSingleSats: Int?; let maxAccountDailySats: Int? }
        let network: String?
        let minPayoutSats: Int?
        let maxFeeBps: Int?
        let autoMinPayoutSats: Int?
        let lightningEnabled: Bool?
        let paused: Bool?
        let limits: Limits?
        /// Bitcoin on-chain (ONCHAIN_ENABLED on the coordinator); nil or enabled false = "Coming soon".
        let onchain: OnchainPolicy?
    }
    struct OnchainPolicy: Decodable {
        let enabled: Bool
        let depositConfirmations: Int?
        let depositMinSats: Int?
        let payoutMinSats: Int?
        let payoutIntervalMs: Double?
        let payoutFeePayer: String?
        let payoutMaxFeeSats: Int?
    }
    struct PayoutRow: Decodable, Identifiable {
        var id: String { "\(createdAtMs)-\(kind)-\(amountMsat)" }
        let createdAtMs: Double
        let kind: String
        let amountMsat: Double
        let feeMsat: Double?
        let status: String
        let error: String?
        let txid: String?
    }
    struct Payouts: Decodable {
        let balance: PayoutBalance?
        let policy: PayoutPolicy?
        let payouts: [PayoutRow]
    }

    let connected: Bool
    let network: String
    let cSats: Double?
    let earnedSats: Double?
    let recent: [RecentRow]
    let btcUsd: Double?
    let rateStale: Bool?
    let fees: Fees
    let topup: Topup
    /// The coordinator's early-access caps (LAUNCH_MODE=invite), null when open.
    let launch: LaunchCaps?
    let classes: [String: ClassPrice]
    let models: [ModelPrice]
    let payouts: Payouts?
    /// The Activity list, one item per thing (docs/wallet-activity.md); nil from older portals (then `recent` is shown).
    /// An item that doesn't decode is skipped rather than failing the whole wallet.
    let items: LossyList<WalletActivityItem>?
    /// Plans: plan cSats (spent first) and bought cSats; nil without plan data.
    let planCSats: Double?
    let boughtCSats: Double?
    /// An hour of cloud workspace time in cSats (for "what your plan cSats cover").
    let workspaceCSatsPerHour: Double?

    var activity: [WalletActivityItem]? { items?.values }
}

/// A JSON array decoded element by element: elements that don't decode are dropped.
struct LossyList<T: Decodable>: Decodable {
    let values: [T]
    init(_ values: [T]) { self.values = values }
    init(from decoder: Decoder) throws {
        var c = try decoder.unkeyedContainer()
        var out: [T] = []
        while !c.isAtEnd {
            if let v = try? c.decode(T.self) { out.append(v) } else { _ = try? c.decode(Skip.self) }
        }
        values = out
    }
    /// Takes any JSON value (so the container moves past it).
    private struct Skip: Decodable { init(from decoder: Decoder) throws {} }
}

struct TopupInvoice: Decodable {
    let intentId: String
    let invoice: String
    let amountSats: Int
    let cSats: Double
    let feeSats: Int
    let network: String
    let expiresInSeconds: Int
}

struct TopupStatus: Decodable {
    let intentId: String
    let status: String
    let cSats: Double?
}

/// Fund with Bitcoin: the deposit address and deposits (portal /portal/api/wallet/onchain*).
struct OnchainFunding: Decodable {
    struct Deposit: Decodable, Identifiable {
        var id: String { "\(txid):\(vout)" }
        let txid: String
        let vout: Int
        let amountSats: Int
        let confirmations: Int
        let requiredConfirmations: Int
        let status: String
        let seenAtMs: Double
    }
    let enabled: Bool
    let network: String?
    let address: String?
    let confirmationsRequired: Int?
    let minSats: Int?
    let maxSats: Int?
    let deposits: [Deposit]
    let error: String?
    let detail: String?
}

struct WithdrawResponse: Decodable {
    struct Payout: Decodable { let amountMsat: Double }
    let ok: Bool?
    let verificationRequired: Bool?
    let challengeId: String?
    let amountMsat: Double?
    let detail: String?
    let code: String?
    let error: String?
    let payout: Payout?
    /// Two-factor step-up (#420): the methods the account can use ("totp", "passkey").
    let methods: [String]?
    /// Account locked or payout destination cooling off: when withdrawals open again.
    let unlocksAtMs: Double?
}

struct PayoutDestinationView: Decodable {
    struct Destination: Decodable { let kind: String; let destination: String }
    let network: String
    let destination: Destination?
}

/// Host tax info (portal GET /portal/api/tax/status, docs/host-tax-info.md). The app only shows it
/// and opens the web form; it never collects tax IDs. `show` is false for accounts that never earned.
struct TaxStatusView: Decodable {
    struct Profile: Decodable { let form: String; let tinLast4: String? }
    let state: String
    let needed: Bool
    let show: Bool
    let enforceFromMs: Double?
    let profile: Profile?

    /// "Tax info: added (W-9, ending 1234)" or "Tax info: needed".
    var line: String {
        if needed { return "Tax info: needed" }
        guard let p = profile else { return "Tax info: added" }
        return "Tax info: added (\(p.form)\(p.tinLast4.map { ", ending \($0)" } ?? ""))"
    }
}

/// What a withdrawal answer asks for next (src/portal/routes/payouts.ts, account-security.ts #420).
enum WithdrawStep: Equatable {
    /// 2FA is on with an authenticator: ask for the code and send it with both withdraw steps.
    case twoFactorCode(String)
    /// The account's second factor is passkey-only: the web does the step-up.
    case passkeyOnWeb
    /// Locked, or a new payout address is cooling off.
    case held(String)
    case other

    static func classify(status: Int, response w: WithdrawResponse?) -> WithdrawStep {
        let code = w?.error ?? w?.code
        switch code {
        case "two_factor_required", "two_factor_code_invalid", "two_factor_rate_limited":
            let methods = w?.methods ?? ["totp"]
            if !methods.contains("totp") { return .passkeyOnWeb }
            return .twoFactorCode(w?.detail ?? "Enter the code from your authenticator app to continue.")
        case "account_locked", "payout_destination_cooling_off":
            return .held(w?.detail ?? "Withdrawals are paused on this account right now.")
        default:
            return status == 423 ? .held(w?.detail ?? "Withdrawals are paused on this account right now.") : .other
        }
    }
}
