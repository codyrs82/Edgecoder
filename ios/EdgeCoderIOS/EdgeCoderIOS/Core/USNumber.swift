import Foundation

/// Numbers as the web and desktop print them (en-US, `toLocaleString("en-US")`): "1,234.5", whatever
/// the phone's region. One formatter per style, made once (they're costly to create and are used for
/// every reply footer and cost line).
enum USNumber {
    private static let lock = NSLock()
    private static var formatters: [String: NumberFormatter] = [:]

    /// `n` with at most `maxFractionDigits` decimals (no trailing zeros), grouped unless `grouping` is false.
    static func format(_ n: Double, maxFractionDigits: Int, grouping: Bool = true) -> String {
        let key = "\(maxFractionDigits)/\(grouping)"
        lock.lock()
        defer { lock.unlock() }
        let f = formatters[key] ?? {
            let f = NumberFormatter()
            f.locale = Locale(identifier: "en_US")
            f.numberStyle = .decimal
            f.usesGroupingSeparator = grouping
            f.minimumFractionDigits = 0
            f.maximumFractionDigits = maxFractionDigits
            formatters[key] = f
            return f
        }()
        return f.string(from: NSNumber(value: n)) ?? String(n)
    }
}
