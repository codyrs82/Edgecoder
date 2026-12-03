import Combine
import Foundation

/// The drawer's Code list: the account's sessions, one section per project, newest first (no
/// computer names; routing to the computer that runs one happens behind the scenes). A row's id is "agentId/sessionId" (see `parse`).
@MainActor
final class CodeDrawerSource: DrawerDataSource {
    @Published private(set) var machines: [CodeMachine] = []
    @Published var selectedId: String?

    let title = "Code sessions"
    let newLabel: String? = "New session"
    let searchPrompt = "Search sessions"
    let emptyTitle = "No code sessions"
    let emptyMessage: String? = CodeCopy.emptyState
    let canDelete = false

    private let reloadAction: () -> Void

    init(machines: AnyPublisher<[CodeMachine], Never>, reload: @escaping () -> Void = {}) {
        self.reloadAction = reload
        machines
            .receive(on: DispatchQueue.main)
            .assign(to: &$machines)
    }

    convenience init(store: CodeStore) {
        self.init(
            machines: store.$machines.eraseToAnyPublisher(),
            reload: { [weak store] in store?.refreshInBackground() }
        )
    }

    func sections(matching query: String) -> [DrawerSection] {
        Self.sections(machines, query: query)
    }

    func reload() { reloadAction() }
    func delete(id: String) {}

    // MARK: - Mapping (pure, tested)

    static func rowId(agentId: String, sessionId: String) -> String { "\(agentId)/\(sessionId)" }

    /// (agentId, sessionId) from a row id; nil when it isn't one.
    static func parse(_ rowId: String) -> (agentId: String, sessionId: String)? {
        guard let slash = rowId.lastIndex(of: "/") else { return nil }
        let agent = String(rowId[..<slash]), session = String(rowId[rowId.index(after: slash)...])
        guard !agent.isEmpty, !session.isEmpty else { return nil }
        return (agent, session)
    }

    /// One section per project ("Edgecoder"), the project with the newest session first; sessions
    /// newest first. Sessions are account items: never grouped by or labelled with the computer that
    /// runs them (the same project on two computers is one section). A blank query lists
    /// everything; otherwise session or project names containing it (case-insensitive).
    static func sections(_ machines: [CodeMachine], query: String) -> [DrawerSection] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var groups: [String: (name: String, rows: [(at: Double, row: DrawerRow)])] = [:]
        for m in machines {
            for s in m.sessions {
                let name = m.project(s.projectId)?.name ?? "Other project"
                guard q.isEmpty || s.title.lowercased().contains(q) || name.lowercased().contains(q) else { continue }
                let key = name.lowercased()
                let row = DrawerRow(
                    id: rowId(agentId: m.agentId, sessionId: s.sessionId),
                    title: FilesNote.sessionTitle(s.title),
                    subtitle: FilesNote.clean(m.online ? s.statusLine : s.awayLine),
                    date: s.updatedAtMs > 0 ? s.updatedAt : nil
                )
                groups[key, default: (name, [])].rows.append((s.updatedAtMs, row))
            }
        }
        return groups
            .map { key, g in (key: key, name: g.name, rows: g.rows.sorted { $0.at > $1.at }) }
            .sorted { a, b in
                let ta = a.rows.first?.at ?? 0, tb = b.rows.first?.at ?? 0
                return ta != tb ? ta > tb : a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
            }
            .map { DrawerSection(id: "project/\($0.key)", title: $0.name, rows: $0.rows.map(\.row)) }
    }
}
