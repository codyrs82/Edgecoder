import Combine
import Foundation

/// The drawer's Chat list: the conversations on this device (ConversationStore) and, signed in, the
/// account's synced chats from the desktop (ConversationSync; Code chats marked), newest first,
/// searchable by title and message text, deletable.
@MainActor
final class ChatDrawerSource: DrawerDataSource {
    @Published private(set) var conversations: [Conversation] = []
    @Published var selectedId: String?

    let title = "Chats"
    let newLabel: String? = "New chat"
    let searchPrompt = "Search chats"
    let emptyTitle = "No chats yet"
    let emptyMessage: String? = "Your chats here and on your computer show here."
    let canDelete = true

    private let reloadAction: () -> Void
    private let refreshAction: () async -> Void
    private let deleteAction: (String) -> Void
    private let now: () -> Date
    private let calendar: Calendar

    /// `conversations` publishes every saved conversation (any source); this keeps the chat ones
    /// and the desktop's synced Code chats.
    init(
        conversations: AnyPublisher<[Conversation], Never>,
        reload: @escaping () -> Void = {},
        refresh: (() async -> Void)? = nil,
        delete: @escaping (String) -> Void = { _ in },
        now: @escaping () -> Date = Date.init,
        calendar: Calendar = .current
    ) {
        self.reloadAction = reload
        self.refreshAction = refresh ?? { reload() }
        self.deleteAction = delete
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
            delete: { [weak store] id in store?.delete(id: id) }
        )
    }

    func sections(matching query: String) -> [DrawerSection] {
        let rows = Self.filter(conversations, query: query).map(Self.row)
        return DrawerRecency.sections(rows, now: now(), calendar: calendar)
    }

    func reload() { reloadAction() }

    func refresh() async { await refreshAction() }

    func delete(id: String) {
        deleteAction(id)
        conversations.removeAll { $0.id == id }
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
        let subtitle = preview?.isEmpty == false ? preview : (isCode ? folder : nil)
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
