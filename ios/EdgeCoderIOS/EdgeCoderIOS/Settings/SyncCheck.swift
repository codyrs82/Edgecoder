import SwiftUI

// Settings > Sync check (read-only): the account's lists fetched fresh from the portal, the same
// lists the web shows (tests/e2e/account-identity.test.ts `webLists`), against what this app lists
// in its drawers. Nothing is changed either way.

/// One listed thing: its account id and the name to show.
struct SyncCheckItem: Equatable {
    let id: String
    let name: String
}

/// The three lists, on the portal or in this app.
struct SyncCheckLists: Equatable {
    var bits: [SyncCheckItem] = []
    var sessions: [SyncCheckItem] = []
    var chats: [SyncCheckItem] = []

    subscript(kind: SyncCheckKind) -> [SyncCheckItem] {
        switch kind {
        case .bits: return bits
        case .chats: return chats
        case .sessions: return sessions
        }
    }
}

enum SyncCheckKind: CaseIterable, Equatable {
    case bits, chats, sessions

    func noun(_ n: Int) -> String {
        switch self {
        case .bits: return n == 1 ? "bit" : "bits"
        case .chats: return n == 1 ? "chat" : "chats"
        case .sessions: return n == 1 ? "session" : "sessions"
        }
    }
}

/// One kind's differences.
struct SyncCheckDiff: Equatable {
    let kind: SyncCheckKind
    /// On the account, not listed here.
    let onlyOnPortal: [SyncCheckItem]
    /// Listed here, not on the account.
    let onlyHere: [SyncCheckItem]
}

struct SyncCheckResult: Equatable {
    /// Every kind, in `SyncCheckKind.allCases` order.
    let diffs: [SyncCheckDiff]
    /// How many of each the account has (ids counted once).
    let counts: [SyncCheckKind: Int]

    var inSync: Bool { diffs.allSatisfy { $0.onlyOnPortal.isEmpty && $0.onlyHere.isEmpty } }

    /// "In sync: 4 bits, 12 chats, 3 sessions", or one line per difference.
    var lines: [String] {
        if inSync {
            let parts = SyncCheckKind.allCases.map { k in "\(counts[k] ?? 0) \(k.noun(counts[k] ?? 0))" }
            return ["In sync: " + parts.joined(separator: ", ")]
        }
        var out: [String] = []
        for d in diffs {
            if !d.onlyOnPortal.isEmpty {
                let n = d.onlyOnPortal.count
                out.append("\(n) \(d.kind.noun(n)) on your account \(n == 1 ? "isn't" : "aren't") shown here: \(Self.names(d.onlyOnPortal))")
            }
            if !d.onlyHere.isEmpty {
                let n = d.onlyHere.count
                out.append("\(n) \(d.kind.noun(n)) here \(n == 1 ? "isn't" : "aren't") on your account: \(Self.names(d.onlyHere))")
            }
        }
        return out
    }

    /// "Foo, Bar, and 3 more" (at most five names).
    static func names(_ items: [SyncCheckItem], max: Int = 5) -> String {
        let shown = items.prefix(max).map(\.name).joined(separator: ", ")
        return items.count > max ? "\(shown) and \(items.count - max) more" : shown
    }
}

enum SyncCheck {
    /// Per kind: ids on one side only. Duplicates and blank ids are ignored; names come from the
    /// first item with that id.
    static func compare(portal: SyncCheckLists, app: SyncCheckLists) -> SyncCheckResult {
        var diffs: [SyncCheckDiff] = []
        var counts: [SyncCheckKind: Int] = [:]
        for kind in SyncCheckKind.allCases {
            let p = unique(portal[kind]), a = unique(app[kind])
            let pIds = Set(p.map(\.id)), aIds = Set(a.map(\.id))
            counts[kind] = p.count
            diffs.append(SyncCheckDiff(
                kind: kind,
                onlyOnPortal: p.filter { !aIds.contains($0.id) },
                onlyHere: a.filter { !pIds.contains($0.id) }
            ))
        }
        return SyncCheckResult(diffs: diffs, counts: counts)
    }

    static func unique(_ items: [SyncCheckItem]) -> [SyncCheckItem] {
        var seen = Set<String>()
        return items.filter { !$0.id.isEmpty && seen.insert($0.id).inserted }
    }

    // MARK: - The portal's lists

    /// GET /portal/api/bots, /portal/api/code/machines and /portal/api/conversations/index, read
    /// leniently: only ids and names.
    struct PortalBots: Decodable {
        struct Bot: Decodable { let id: String; let name: String? }
        let bots: [Bot]?
        let desktopBits: [Bot]?
    }

    struct PortalCode: Decodable {
        struct Machine: Decodable { let sessions: [Session]? }
        struct Session: Decodable { let sessionId: String; let title: String? }
        let machines: [Machine]?
    }

    struct PortalChats: Decodable {
        struct Chat: Decodable { let conversationId: String; let title: String? }
        let conversations: [Chat]?
    }

    /// The web's lists (account-identity.test.ts `webLists`): bits are `bots` plus `desktopBits`;
    /// sessions are every machine's; chats are the index's.
    static func portalLists(bots: PortalBots, code: PortalCode, chats: PortalChats) -> SyncCheckLists {
        SyncCheckLists(
            bits: ((bots.bots ?? []) + (bots.desktopBits ?? [])).map { SyncCheckItem(id: $0.id, name: $0.name ?? "Bit") },
            sessions: (code.machines ?? []).flatMap { $0.sessions ?? [] }.map { SyncCheckItem(id: $0.sessionId, name: FilesNote.sessionTitle($0.title)) },
            chats: (chats.conversations ?? []).map { SyncCheckItem(id: $0.conversationId, name: ($0.title?.isEmpty == false ? $0.title! : "Untitled chat")) }
        )
    }

    static func fetchPortal(client: APIClient = .shared) async throws -> SyncCheckLists {
        let base = client.config.portalBaseURL
        async let bots: PortalBots = client.request(baseURL: base, path: "/portal/api/bots")
        async let code: PortalCode = client.request(baseURL: base, path: "/portal/api/code/machines")
        async let chats: PortalChats = client.request(baseURL: base, path: "/portal/api/conversations/index")
        return try await portalLists(bots: bots, code: code, chats: chats)
    }

    // MARK: - This app's lists

    /// The chats the drawer lists (ConversationSyncLogic.visible, archived ones too), by their id on
    /// the account. A new chat with no messages that never reached the account stays out: it is
    /// only ever on this phone.
    static func appChats(_ visible: [Conversation], hasRecord: (String) -> Bool) -> [SyncCheckItem] {
        visible.compactMap { c in
            if c.messages.isEmpty && c.fromWeb != true && c.synced != true && !hasRecord(c.id) { return nil }
            return SyncCheckItem(id: c.portalConversationId ?? c.id, name: c.title.isEmpty ? "Untitled chat" : c.title)
        }
    }

    /// What the drawers list: the Bits rows, the Code sessions and the chats.
    static func appLists(bits: [AccountBitRow], machines: [CodeMachine], chats: [SyncCheckItem]) -> SyncCheckLists {
        SyncCheckLists(
            bits: bits.map { SyncCheckItem(id: $0.botId, name: $0.name) },
            sessions: machines.flatMap(\.sessions).map { SyncCheckItem(id: $0.sessionId, name: $0.title) },
            chats: chats
        )
    }
}

/// The Sync check row in Settings' account card: "Check sync", then the result.
struct SyncCheckSection: View {
    /// What this app lists now; nil where Settings can't see the app's lists.
    let appLists: (@MainActor () async -> SyncCheckLists)?

    @State private var checking = false
    @State private var result: SyncCheckResult?
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Sync check")
                    .font(.subheadline)
                    .foregroundColor(Theme.textPrimary)
                Spacer()
                if checking {
                    ProgressView().controlSize(.small)
                } else {
                    Button("Check sync") { Task { await run() } }
                        .font(.caption.weight(.medium))
                        .foregroundColor(Theme.accent)
                        .disabled(appLists == nil)
                        .accessibilityIdentifier("settingsCheckSync")
                }
            }
            if failed {
                Text("Couldn't reach your account. Try again.")
                    .font(.caption)
                    .foregroundColor(Theme.red)
            } else if let result {
                ForEach(Array(result.lines.enumerated()), id: \.offset) { _, line in
                    Text(line)
                        .font(.caption)
                        .foregroundColor(result.inSync ? Theme.green : Theme.yellow)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .accessibilityElement(children: .contain)
    }

    @MainActor
    private func run() async {
        guard let appLists else { return }
        checking = true
        defer { checking = false }
        do {
            let portal = try await SyncCheck.fetchPortal()
            let app = await appLists()
            result = SyncCheck.compare(portal: portal, app: app)
            failed = false
        } catch {
            result = nil
            failed = true
        }
    }
}
