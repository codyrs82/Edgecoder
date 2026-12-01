import Foundation

// The Wallet's Activity, Usage and plan budget (docs/wallet-activity.md): the portal's `items` (one
// per thing: a model call's set-aside and its return folded into one net cost, with what spent it),
// GET /portal/api/wallet/spend (where the period's cSats went by class) and the plan's cSats left.
// Pure formatting; nothing here prices anything.

/// The Wallet's number and ledger-reason formatting (shared by WalletView and the Activity list).
enum WalletFormat {
    static func sats(_ n: Double) -> String { Int(n.rounded()).formatted(.number.grouping(.automatic)) }
    /// msat as sats with up to 3 decimals, so earnings below 1 sat are not shown as 0.
    static func msat(_ m: Double) -> String { (m / 1000).formatted(.number.precision(.fractionLength(0...3))) }
    static func num(_ n: Double, digits: Int = 2) -> String { n.formatted(.number.precision(.fractionLength(0...digits))) }
    static func pct(_ bps: Int) -> String { "\(num(Double(bps) / 100)) %" }
    static func usd(_ sats: Double, _ btcUsd: Double?) -> String? {
        guard let btcUsd, btcUsd > 0 else { return nil }
        let usd = sats / 1e8 * btcUsd
        if usd == 0 { return "≈ $0.00" }
        return "≈ $" + usd.formatted(.number.precision(.fractionLength(usd < 1 ? 3...4 : 2...2)))
    }
    /// floor(amount × bps / 10000), the coordinator's own formula (docs/economy-math.md section 2).
    static func preview(_ amount: Int, feeBps: Int) -> (fee: Int, get: Int) {
        let fee = amount * feeBps / 10_000
        return (fee, amount - fee)
    }
    static func time(_ ms: Double) -> String {
        Date(timeIntervalSince1970: ms / 1000).formatted(.dateTime.month(.abbreviated).day().hour().minute())
    }
    static func reason(_ r: String) -> String {
        if r.hasPrefix("credit_purchase:onchain:") { return "Bitcoin deposit" }
        let base = String(r.split(separator: ":").first ?? "")
        let map = [
            "credit_purchase": "Bought cSats", "inference_reserve": "Model call (set aside)", "inference": "Model call",
            "task_submit": "Code job (set aside)", "task_submit_refund": "Unused set-aside returned", "compute_reservation": "Reserved a machine", "cloud_workspace": "Cloud workspace time",
            "reservation_refund": "Reservation time returned", "compute_contribution": "Earned running jobs", "payout": "Withdrawal",
            "payout_refund": "Withdrawal returned", "fee_pool_distribution": "Infrastructure host share",
        ]
        return map[base] ?? base.replacingOccurrences(of: "_", with: " ")
    }
}

/// One Activity item from GET /portal/api/wallet/overview `items` (null from older portals: `recent` is shown).
struct WalletActivityItem: Decodable, Identifiable, Equatable {
    struct Origin: Decodable, Equatable {
        let kind: String
        let id: String?
        let title: String?
        let machine: String?
        let parentId: String?
        let parentTitle: String?
        let encrypted: Bool?
    }
    struct Where: Decodable, Equatable {
        let label: String
        let own: Bool?
        let hardware: String?
        let region: String?
        let city: String?
    }

    let id: String
    let kind: String
    let type: String
    let cSats: Double
    let reason: String
    let atMs: Double
    let rows: Int?
    let status: String?
    let taskId: String?
    let setAsideCSats: Double?
    let extraCSats: Double?
    let returnedCSats: Double?
    let failed: Bool?
    let origin: Origin?
    let model: String?
    let computeClass: String?
    let whereRan: Where?
    let promptTokens: Int?
    let outputTokens: Int?
    let cachedPromptTokens: Int?
    let durationMs: Double?
    let basis: String?
    let routing: String?
    let minutes: Double?
    let coordinator: String?
    let bucket: String?
    let expiresAtMs: Double?

    enum CodingKeys: String, CodingKey {
        case id, kind, type, cSats, reason, atMs, rows, status, taskId, setAsideCSats, extraCSats, returnedCSats, failed, origin, model, computeClass
        case whereRan = "where"
        case promptTokens, outputTokens, cachedPromptTokens, durationMs, basis, routing, minutes, coordinator, bucket, expiresAtMs
    }

    var inProgress: Bool { status == "in_progress" }
}

/// GET /portal/api/wallet/spend.
struct WalletSpend: Decodable, Equatable {
    struct Category: Decodable, Equatable, Identifiable {
        var id: String { key }
        let key: String
        let cSats: Double
        let pct: Double
        let count: Int?
    }
    let sinceMs: Double?
    let untilMs: Double?
    let totalCSats: Double?
    let categories: [Category]?
}

/// GET /portal/api/plans, only what the Wallet needs: the plan, its dates and this month's allowance
/// (src/portal/plans/service.ts view). Every field beyond the tier is optional for older portals.
struct WalletPlanState: Decodable, Equatable {
    struct Change: Decodable, Equatable {
        let tier: String
        let cycle: String?
    }
    struct Next: Decodable, Equatable {
        let tier: String
        let startMs: Double?
    }
    struct Current: Decodable, Equatable {
        let tier: String
        let label: String?
        let cycle: String?
        let termEndMs: Double?
        var inGrace: Bool? = nil
        var graceEndsMs: Double? = nil
        var autoRenew: Bool? = nil
        var pendingChange: Change? = nil
        var next: Next? = nil
    }
    /// Plan cSats left (last month's rollover included), this month's allowance and when the month ends.
    struct Allowance: Decodable, Equatable {
        let planCSats: Double?
        var monthCSats: Double? = nil
        var monthEndMs: Double? = nil
    }
    let enabled: Bool?
    let current: Current?
    var allowance: Allowance? = nil
}

/// The Wallet's Plan card in words (the desktop's planCard in desktop/src/lib/wallet-activity.ts).
struct WalletPlanCard: Equatable {
    struct Month: Equatable {
        let usedCSats: Double
        let leftCSats: Double
        let monthCSats: Double
        /// 0...1
        let usedShare: Double
        let resetsOn: String?
    }
    let title: String
    /// "Renews on 2026-12-31", "Ends on …", "Ended; renew by …"; nil on Free.
    let dateLine: String?
    let autoRenew: Bool?
    let changeLine: String?
    let month: Month?

    static func day(_ ms: Double) -> String {
        let f = DateFormatter()
        f.calendar = Calendar(identifier: .gregorian)
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyy-MM-dd"
        return f.string(from: Date(timeIntervalSince1970: ms / 1000))
    }

    private static func tierWord(_ t: String) -> String { t.prefix(1).uppercased() + t.dropFirst() }

    /// nil when plans are off or the portal has none.
    static func make(_ plan: WalletPlanState?) -> WalletPlanCard? {
        guard let plan, plan.enabled != false, let c = plan.current else { return nil }
        let name = c.label ?? tierWord(c.tier)
        let paid = c.tier != "free" && c.termEndMs != nil
        let title = paid && c.cycle != nil ? "\(name) · \(c.cycle == "annual" ? "annual" : "monthly")" : name
        var dateLine: String?
        if paid, let end = c.termEndMs {
            if c.inGrace == true { dateLine = c.graceEndsMs.map { "Ended; renew by \(day($0))" } ?? "Ended" }
            else if let n = c.next, let start = n.startMs { dateLine = "Renewed; next term from \(day(start))" }
            else if c.autoRenew == true && c.pendingChange == nil { dateLine = "Renews on \(day(end))" }
            else { dateLine = "Ends on \(day(end))" }
        }
        var changeLine: String?
        if paid, let pc = c.pendingChange {
            changeLine = "Changes to \(tierWord(pc.tier))\(pc.tier != "free" ? " (\(pc.cycle ?? "monthly"))" : "") at the renewal"
        }
        var month: Month?
        if paid, let a = plan.allowance, let m = a.monthCSats, m > 0, let left = a.planCSats {
            // Spends take the oldest plan cSats first: last month's rollover goes before this month's allowance.
            let l = max(0, min(left, m))
            month = Month(usedCSats: m - l, leftCSats: l, monthCSats: m, usedShare: (m - l) / m, resetsOn: a.monthEndMs.map(day))
        }
        return WalletPlanCard(title: title, dateLine: dateLine, autoRenew: paid ? (c.autoRenew ?? false) : nil, changeLine: changeLine, month: month)
    }
}

/// A group of Activity items spent by one chat, session, Bit or key.
struct WalletActivityGroup: Identifiable, Equatable {
    let id: String
    let title: String
    let subtitle: String?
    let count: Int
    let cSats: Double
    let latestAtMs: Double
}

enum WalletActivity {
    private static let classLabels = ["cpu": "CPU", "apple": "Apple silicon", "gpu": "GPU", "gpu.dc": "Datacenter GPU", "cloud": "Cloud hosted"]
    private static let categoryLabels = classLabels.merging(["workspace": "Cloud workspace time", "web": "Web tools", "other": "Other"]) { a, _ in a }

    static func classLabel(_ c: String?) -> String? { c.map { classLabels[$0] ?? $0 } }
    static func categoryLabel(_ key: String) -> String { categoryLabels[key] ?? key }

    /// The row's first line.
    static func title(_ i: WalletActivityItem) -> String {
        switch i.kind {
        case "model_call": return "Model call"
        case "code_job": return "Code job"
        case "web_search": return "Web search"
        case "page_read": return "Page read"
        case "cloud_workspace": return "Cloud workspace time"
        default:
            if i.reason.hasPrefix("tool:web_search_refund") || i.reason.hasPrefix("tool:read_page_refund") { return "Web call returned" }
            return WalletFormat.reason(i.reason)
        }
    }

    /// "BTIG proposal", "Encrypted chat", or the kind when there is no title.
    static func originTitle(_ o: WalletActivityItem.Origin?) -> String? {
        guard let o else { return nil }
        if o.kind == "helper" { return o.encrypted == true ? "Helper" : (o.title ?? "Helper") }
        if o.encrypted == true { return "Encrypted chat" }
        return o.title ?? kindLabel(o)
    }

    /// "Chat", "Code on Cody's Mac", "Code in the cloud", "Bit", "API key", "Helper of BTIG proposal".
    static func kindLabel(_ o: WalletActivityItem.Origin?) -> String? {
        guard let o else { return nil }
        switch o.kind {
        case "chat": return "Chat"
        case "code": return o.machine.map { "Code on \($0)" } ?? "Code"
        case "cloud-code": return "Code in the cloud"
        case "bit": return "Bit"
        case "api": return "API key"
        case "helper": return "Helper of \(o.encrypted == true ? "Encrypted chat" : (o.parentTitle ?? "a session"))"
        default: return nil
        }
    }

    /// The one short secondary line: what spent it, the model and class ("BTIG proposal · qwen3.5:9b · GPU").
    static func secondary(_ i: WalletActivityItem) -> String {
        var parts: [String] = []
        if let t = originTitle(i.origin) { parts.append(t) }
        if let m = i.model { parts.append(m) }
        if let c = classLabel(i.computeClass) { parts.append(c) }
        if i.kind == "cloud_workspace", let m = i.minutes { parts.append("\(WalletFormat.num(m, digits: 1)) min") }
        if let c = i.coordinator { parts.append("coordinator \(c)") }
        return parts.joined(separator: " · ")
    }

    /// "−9.42", "+27.03", or "in progress (set aside 36.45)".
    static func amount(_ i: WalletActivityItem) -> String {
        if i.inProgress { return "in progress (set aside \(WalletFormat.num(i.setAsideCSats ?? i.cSats, digits: 2)))" }
        return "\(i.type == "earn" ? "+" : "−")\(WalletFormat.num(abs(i.cSats), digits: 3))"
    }

    static func basisText(_ b: String?) -> String? {
        switch b {
        case "tokens": return "By tokens"
        case "power_floor": return "Power floor (per second of the machine)"
        case "per_second": return "Per second"
        default: return nil
        }
    }

    /// The expanded detail rows (label, value), only those known.
    static func details(_ i: WalletActivityItem) -> [(String, String)] {
        var d: [(String, String)] = []
        if let o = i.origin {
            if let t = originTitle(o) { d.append(("Used by", t)) }
            if let k = kindLabel(o), k != originTitle(o) { d.append(("Kind", k)) }
        }
        if let s = i.setAsideCSats, i.kind == "model_call" || i.kind == "code_job" { d.append(("Set aside", "\(WalletFormat.num(s, digits: 3)) cSats")) }
        if let e = i.extraCSats { d.append(("Taken past the set-aside", "\(WalletFormat.num(e, digits: 3)) cSats")) }
        if let r = i.returnedCSats { d.append(("Returned", "\(WalletFormat.num(r, digits: 3)) cSats")) }
        if let m = i.model { d.append(("Model", m)) }
        if let c = classLabel(i.computeClass) { d.append(("Compute", i.whereRan?.hardware.map { "\(c) · \($0)" } ?? c)) }
        if let w = i.whereRan {
            let place = [w.city ?? w.region].compactMap { $0 }.joined()
            d.append(("Ran on", w.own == true ? "Your machine" : (place.isEmpty ? w.label : "\(w.label) (\(place))")))
        }
        if i.promptTokens != nil || i.outputTokens != nil {
            var t = "\(i.promptTokens.map { $0.formatted() } ?? "–") in / \(i.outputTokens.map { $0.formatted() } ?? "–") out"
            if let c = i.cachedPromptTokens, c > 0 { t += " (\(c.formatted()) cached)" }
            d.append(("Tokens", t))
        }
        if let ms = i.durationMs, ms > 0 { d.append(("Duration", ms < 60_000 ? "\(WalletFormat.num(ms / 1000, digits: 1)) s" : "\(WalletFormat.num(ms / 60_000, digits: 1)) min")) }
        if let b = basisText(i.basis) { d.append(("Priced", b)) }
        if let r = i.routing { d.append(("Auto", r)) }
        if let m = i.minutes { d.append(("Minutes", WalletFormat.num(m, digits: 1))) }
        if i.failed == true { d.append(("Result", "Failed")) }
        return d
    }

    /// Items the app may show: host earnings only where the build shows them (HostEarningsPolicy).
    static func visible(_ items: [WalletActivityItem], earningsInApp: Bool) -> [WalletActivityItem] {
        items.filter { earningsInApp || !HostEarningsPolicy.isEarningsReason($0.reason) }
    }

    /// Spends grouped by what spent them ("BTIG proposal · 12 calls · 48.3 cSats"), largest first; spends with no origin are left out.
    static func groups(_ items: [WalletActivityItem]) -> [WalletActivityGroup] {
        var order: [String] = []
        var acc: [String: (title: String, subtitle: String?, count: Int, cSats: Double, latest: Double)] = [:]
        for i in items where i.type == "spend" {
            guard let o = i.origin else { continue }
            let key = "\(o.kind):\(o.id ?? originTitle(o) ?? "")"
            var g = acc[key] ?? (originTitle(o) ?? "Other", kindLabel(o), 0, 0, 0)
            g.count += 1
            g.cSats += i.inProgress ? 0 : i.cSats
            g.latest = max(g.latest, i.atMs)
            if acc[key] == nil { order.append(key) }
            acc[key] = g
        }
        return order.compactMap { k in acc[k].map { WalletActivityGroup(id: k, title: $0.title, subtitle: $0.subtitle == $0.title ? nil : $0.subtitle, count: $0.count, cSats: ($0.cSats * 1000).rounded() / 1000, latestAtMs: $0.latest) } }
            .sorted { $0.cSats > $1.cSats || ($0.cSats == $1.cSats && $0.latestAtMs > $1.latestAtMs) }
    }

    static func groupLine(_ g: WalletActivityGroup) -> String {
        "\(g.count) \(g.count == 1 ? "call" : "calls") · \(WalletFormat.num(g.cSats, digits: 2)) cSats"
    }

    /// The Usage card's default period: the plan's current period (a month back from its term end) when
    /// the account has a plan, else this calendar month.
    static func periodStart(plan: WalletPlanState?, now: Date = Date(), calendar: Calendar = .current) -> Date {
        // The plan's month (an annual term's too) when the portal states it, else the term's last month.
        if let c = plan?.current, c.tier != "free", let end = plan?.allowance?.monthEndMs ?? c.termEndMs {
            let endDate = Date(timeIntervalSince1970: end / 1000)
            if let start = calendar.date(byAdding: .month, value: -1, to: endDate), start <= now { return start }
        }
        return calendar.date(from: calendar.dateComponents([.year, .month], from: now)) ?? now
    }

    /// Hours `cSats` buy at `cSatsPerSecond` (nil without a price).
    static func hours(_ cSats: Double, cSatsPerSecond: Double?) -> Double? {
        guard let p = cSatsPerSecond, p > 0, cSats > 0 else { return nil }
        return cSats / (p * 3600)
    }

    static func hoursText(_ h: Double) -> String {
        h >= 10 ? "≈ \(WalletFormat.num(h, digits: 0)) h" : "≈ \(WalletFormat.num(h, digits: 1)) h"
    }
}
