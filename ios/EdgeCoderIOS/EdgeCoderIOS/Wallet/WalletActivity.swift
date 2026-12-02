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
    /// Auto in a few words ("Picked for agent work; no machine free"); the full line is `routing` ("Why").
    let routingWhy: String?
    let minutes: Double?
    let coordinator: String?
    let bucket: String?
    let expiresAtMs: Double?

    enum CodingKeys: String, CodingKey {
        case id, kind, type, cSats, reason, atMs, rows, status, taskId, setAsideCSats, extraCSats, returnedCSats, failed, origin, model, computeClass
        case whereRan = "where"
        case promptTokens, outputTokens, cachedPromptTokens, durationMs, basis, routing, routingWhy, minutes, coordinator, bucket, expiresAtMs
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

/// One chat turn, Code turn or Bit run's model calls folded into one Activity row (newest call first;
/// `atMs` is the first call's).
struct WalletActivityRun: Equatable {
    let key: String
    let origin: WalletActivityItem.Origin
    var items: [WalletActivityItem]
    var atMs: Double
}

/// A row of the Activity list: one item, or a run of model calls.
enum WalletActivityRow: Identifiable, Equatable {
    case item(WalletActivityItem)
    case run(WalletActivityRun)
    var id: String {
        switch self {
        case .item(let i): return i.id
        case .run(let r): return r.key
        }
    }
    var atMs: Double {
        switch self {
        case .item(let i): return i.atMs
        case .run(let r): return r.atMs
        }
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

    /// "BTIG proposal", "Encrypted chat", "Fix tests · Helper of BTIG proposal", or the kind when there is
    /// no title. Never a machine's name (the same words on the web and desktop).
    static func originTitle(_ o: WalletActivityItem.Origin?) -> String? {
        guard let o else { return nil }
        if o.kind == "helper" {
            let parent = o.encrypted == true ? "Encrypted chat" : (o.parentTitle ?? "a session")
            if let t = o.title, o.encrypted != true { return "\(t) · Helper of \(parent)" }
            return "Helper of \(parent)"
        }
        if o.encrypted == true { return "Encrypted chat" }
        return o.title ?? kindLabel(o)
    }

    /// "Chat", "Code", "Code in the cloud", "Bit", "API key", "Helper".
    static func kindLabel(_ o: WalletActivityItem.Origin?) -> String? {
        guard let o else { return nil }
        switch o.kind {
        case "chat": return "Chat"
        case "code": return "Code"
        case "cloud-code": return "Code in the cloud"
        case "bit": return "Bit"
        case "api": return "API key"
        case "helper": return "Helper"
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
        case "tokens": return "by tokens"
        case "power_floor": return "power floor (time on the machine)"
        case "per_second": return "per second"
        default: return b
        }
    }

    /// "Cloud (hosted API)", "Datacenter GPU (gpu.dc40)": the hardware once, without its class repeated.
    static func computeText(_ i: WalletActivityItem) -> String? {
        if var hw = i.whereRan?.hardware, !hw.isEmpty {
            if let c = i.computeClass, hw.hasSuffix(" (\(c))") { hw = String(hw.dropLast(c.count + 3)) }
            return hw
        }
        return classLabel(i.computeClass)
    }

    private static func cSatsText(_ n: Double) -> String { "\(WalletFormat.num(n, digits: 3)) cSats" }
    private static func tokens(_ n: Int) -> String { n.formatted(.number.grouping(.automatic)) }

    /// The expanded detail rows (label, value), only those known; the same rows and order as the web and
    /// desktop. The full Auto line (`routing`) goes behind a "Why" disclosure.
    static func details(_ i: WalletActivityItem) -> [(String, String)] {
        var d: [(String, String)] = []
        if let o = i.origin {
            let t = originTitle(o)
            if let t { d.append(("Used by", t)) }
            if let k = kindLabel(o), k != t { d.append(("Kind", k)) }
        }
        if let m = i.model { d.append(("Model", m)) }
        if let c = computeText(i) { d.append(("Compute", c)) }
        if let w = i.whereRan {
            let place = w.city ?? w.region
            d.append(("Ran on", w.own == true ? "Your machine" : (place.map { "\(w.label) · \($0)" } ?? w.label)))
        }
        if i.promptTokens != nil || i.outputTokens != nil {
            var t = "\(tokens(i.promptTokens ?? 0)) in · \(tokens(i.outputTokens ?? 0)) out"
            if let c = i.cachedPromptTokens, c > 0 { t += " · \(tokens(c)) cached" }
            d.append(("Tokens", t))
        }
        if let ms = i.durationMs, ms > 0 { d.append(("Time", ms < 60_000 ? "\(WalletFormat.num(ms / 1000, digits: 1)) s" : "\(WalletFormat.num(ms / 60_000, digits: 1)) min")) }
        if let b = basisText(i.basis) { d.append(("Priced", b)) }
        if i.routing != nil { d.append(("Auto", i.routingWhy ?? "Picked automatically")) }
        if let s = i.setAsideCSats { d.append(("Set aside", cSatsText(s))) }
        if let e = i.extraCSats, e > 0 { d.append(("Taken past the set-aside", cSatsText(e))) }
        if let r = i.returnedCSats { d.append(("Returned", cSatsText(r))) }
        if let m = i.minutes, m > 0 { d.append(("Minutes", WalletFormat.num(m, digits: 1))) }
        if let c = i.coordinator { d.append(("Coordinator", c)) }
        if i.failed == true { d.append(("Result", "Failed")) }
        return d
    }

    // MARK: Runs: one chat turn, Code turn or Bit run's model calls as one row (docs/wallet-activity.md)

    /// A call joins its origin's run when it began within this long of the run's earliest call.
    static let runGapMs: Double = 120_000

    private static func runKey(_ i: WalletActivityItem) -> String? {
        guard i.kind == "model_call", i.type == "spend", !i.inProgress, let o = i.origin else { return nil }
        return "\(o.kind):\(o.id ?? o.title ?? "")"
    }

    /// Items (newest first) as rows: a run of 2+ model calls from one chat, session or Bit is one row dated by its first call.
    static func foldRuns(_ items: [WalletActivityItem]) -> [WalletActivityRow] {
        var runs: [WalletActivityRun] = []
        var open: [String: Int] = [:]
        var slots: [(item: WalletActivityItem?, run: Int?)] = []
        for i in items {
            guard let k = runKey(i), let o = i.origin else { slots.append((i, nil)); continue }
            if let idx = open[k], runs[idx].atMs - i.atMs <= runGapMs {
                runs[idx].items.append(i)
                runs[idx].atMs = i.atMs
                continue
            }
            runs.append(WalletActivityRun(key: "run:\(i.id)", origin: o, items: [i], atMs: i.atMs))
            open[k] = runs.count - 1
            slots.append((nil, runs.count - 1))
        }
        let rows: [WalletActivityRow] = slots.map { s in
            if let i = s.item { return .item(i) }
            let r = runs[s.run!]
            return r.items.count > 1 ? .run(r) : .item(r.items[0])
        }
        return rows.enumerated().sorted { $0.element.atMs > $1.element.atMs || ($0.element.atMs == $1.element.atMs && $0.offset < $1.offset) }.map(\.element)
    }

    static func runTitle(_ r: WalletActivityRun) -> String { originTitle(r.origin) ?? "Model calls" }

    /// "12 model calls · deepseek-v4 · Bit".
    static func runSecondary(_ r: WalletActivityRun) -> String {
        var models: [String] = []
        for m in r.items.compactMap(\.model) where !models.contains(m) { models.append(m) }
        var parts = ["\(r.items.count) model calls"]
        if models.count == 1 { parts.append(models[0]) } else if models.count > 1 { parts.append("\(models.count) models") }
        if let k = kindLabel(r.origin), k != runTitle(r) { parts.append(k) }
        return parts.joined(separator: " · ")
    }

    static func runCSats(_ r: WalletActivityRun) -> Double { r.items.reduce(0) { $0 + $1.cSats } }
    static func runAmount(_ r: WalletActivityRun) -> String { "−\(WalletFormat.num(runCSats(r), digits: 3))" }

    /// The run's totals, shown above its calls.
    static func runDetails(_ r: WalletActivityRun) -> [(String, String)] {
        var d: [(String, String)] = [("Calls", "\(r.items.count)")]
        if r.items.contains(where: { $0.promptTokens != nil || $0.outputTokens != nil }) {
            let p = r.items.reduce(0) { $0 + ($1.promptTokens ?? 0) }, o = r.items.reduce(0) { $0 + ($1.outputTokens ?? 0) }
            d.append(("Tokens", "\(tokens(p)) in · \(tokens(o)) out"))
        }
        if r.items.contains(where: { $0.setAsideCSats != nil }) { d.append(("Set aside", cSatsText(r.items.reduce(0) { $0 + ($1.setAsideCSats ?? 0) }))) }
        if r.items.contains(where: { $0.returnedCSats != nil }) { d.append(("Returned", cSatsText(r.items.reduce(0) { $0 + ($1.returnedCSats ?? 0) }))) }
        d.append(("Net", cSatsText(runCSats(r))))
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
