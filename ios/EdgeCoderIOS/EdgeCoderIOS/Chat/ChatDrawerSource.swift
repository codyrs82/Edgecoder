import Combine
import Foundation

/// The drawer's Chat list: the conversations on this device (ConversationStore) and, signed in, the
/// account's chats from the web, the Mac and this phone (ConversationSync; Code chats marked),
/// newest first, grouped like the web's and the Mac's sidebars, searchable by title and message
/// text. Rename, Archive and Delete act on the one chat everywhere; archived chats show under
/// "Archived chats".
@MainActor
final class ChatDrawerSource: DrawerDataSource {
    /// Every chat to list, archived ones too (`sections` picks the side shown).
    @Published private(set) var conversations: [Conversation] = []
    @Published var selectedId: String?
    /// "Archived chats" is open: the list shows archived chats instead.
    @Published private(set) var showingArchived = false

    var title: String { showingArchived ? "Archived chats" : "Chats" }
    let newLabel: String? = "New chat"
    let searchPrompt = "Search chats"
    var emptyTitle: String { showingArchived ? "No archived chats" : "No chats yet" }
    var emptyMessage: String? { showingArchived ? nil : "Your chats here, on the web and on your computer show here." }
    let canDelete = true
    let canArchive = true
    let canRename = true

    private let reloadAction: () -> Void
    private let refreshAction: () async -> Void
    private let deleteAction: (String) -> Void
    private let archiveAction: (String, Bool) -> Void
    private let renameAction: (String, String) -> Void
    private let now: () -> Date
    private let calendar: Calendar

    /// `conversations` publishes every saved conversation (any source); this keeps the chat ones
    /// and the desktop's synced Code chats.
    init(
        conversations: AnyPublisher<[Conversation], Never>,
        reload: @escaping () -> Void = {},
        refresh: (() async -> Void)? = nil,
        delete: @escaping (String) -> Void = { _ in },
        archive: @escaping (String, Bool) -> Void = { _, _ in },
        rename: @escaping (String, String) -> Void = { _, _ in },
        now: @escaping () -> Date = Date.init,
        calendar: Calendar = .current
    ) {
        self.reloadAction = reload
        self.refreshAction = refresh ?? { reload() }
        self.deleteAction = delete
        self.archiveAction = archive
        self.renameAction = rename
        self.now = now
        self.calendar = calendar
        conversations
            .map { all in all.filter { $0.source == .chat || $0.synced == true }.sorted { $0.updatedAt > $1.updatedAt } }
            .receive(on: DispatchQueue.main)
            .assign(to: &$conversations)
    }

    /// Signed in, the list shows unclaimed chats and this account's, never another account's.
    convenience init(store: ConversationStore, sync: ConversationSync) {
        self.init(
            conversations: store.$conversations
                .combineLatest(store.$owners, sync.$userId)
                .map { ConversationSyncLogic.visible($0, owners: $1, userId: $2) }
                .eraseToAnyPublisher(),
            reload: { [weak store, weak sync] in
                store?.loadAll()
                Task { await sync?.pullAll() }
            },
            refresh: { [weak store, weak sync] in
                await sync?.pullAll()
                store?.loadAll()
            },
            delete: { [weak store] id in store?.delete(id: id) },
            archive: { [weak sync] id, archived in Task { await sync?.archive(id: id, archived: archived) } },
            rename: { [weak sync] id, title in Task { await sync?.rename(id: id, title: title) } }
        )
    }

    func sections(matching query: String) -> [DrawerSection] {
        let shown = conversations.filter { ($0.archived == true) == showingArchived }
        let rows = Self.filter(shown, query: query).map(Self.row)
        return DrawerRecency.sections(rows, now: now(), calendar: calendar)
    }

    func reload() { reloadAction() }

    func refresh() async { await refreshAction() }

    func delete(id: String) {
        deleteAction(id)
        conversations.removeAll { $0.id == id }
    }

    func setShowingArchived(_ on: Bool) { showingArchived = on }

    func isArchived(id: String) -> Bool { conversations.first { $0.id == id }?.archived == true }

    /// Moves the row to the other list now; the store and the account follow.
    func archive(id: String, archived: Bool) {
        if let i = conversations.firstIndex(where: { $0.id == id }) { conversations[i].archived = archived ? true : nil }
        archiveAction(id, archived)
    }

    func rename(id: String, title: String) {
        let t = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        if let i = conversations.firstIndex(where: { $0.id == id }) { conversations[i].title = t }
        renameAction(id, t)
    }

    // MARK: - Mapping (pure, tested)

    /// Case-insensitive match on the title or any message (the old history sheet's search).
    static func filter(_ conversations: [Conversation], query: String) -> [Conversation] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return conversations }
        return conversations.filter {
            $0.title.lowercased().contains(q) || $0.messages.contains { $0.content.lowercased().contains(q) }
        }
    }

    /// Title, a one-line preview of the latest message, and when it was last updated.
    static func row(_ conversation: Conversation) -> DrawerRow {
        let preview = conversation.messages.last.map { msg -> String in
            let oneLine = msg.content
                .components(separatedBy: .newlines)
                .joined(separator: " ")
                .trimmingCharacters(in: .whitespaces)
            return String(oneLine.prefix(80))
        }
        let isCode = conversation.source == .editor
        // A desktop Code chat: its project folder when the list has no preview yet.
        let folder = conversation.projectRoot.map { ($0 as NSString).lastPathComponent }.flatMap { $0.isEmpty ? nil : $0 }
        // A chat from the web not opened here yet: where it is from (its messages come when it opens).
        let fallback = isCode ? folder : (conversation.fromWeb == true ? "From your account" : nil)
        let subtitle = preview?.isEmpty == false ? preview : fallback
        return DrawerRow(
            id: conversation.id,
            title: conversation.title,
            subtitle: subtitle,
            date: conversation.updatedAt,
            marker: isCode ? "laptopcomputer" : nil,
            markerLabel: isCode ? "Code chat on your computer" : nil
        )
    }
}
