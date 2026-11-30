import StoreKit

/// TestFlight (and Xcode/debug) builds: where preview switches may show. App Store builds never show them.
enum BetaBuild {
    static func isBeta() async -> Bool {
        #if DEBUG
        return true
        #else
        guard let result = try? await AppTransaction.shared, case .verified(let transaction) = result else { return false }
        return transaction.environment == .sandbox || transaction.environment == .xcode
        #endif
    }
}
