import Combine
import Foundation

/// A share from the "EdgeCoder" share extension, read and ready for the chat's composer.
struct SharedDraft: Equatable {
    let id: String
    /// The chat to open; nil for a new chat.
    let chatId: String?
    let note: String
    let attachments: [ChatAttachment]
    /// Files that couldn't be attached, and why.
    let errors: [String]
}

/// The app's side of ShareHandoff: keeps the extension's list of recent chats current, and takes
/// waiting shares (on launch, on foreground, on edgecoder://share) for the Chat tab to open.
@MainActor
final class ShareInbox: ObservableObject {
    @Published var draft: SharedDraft?
    /// Counts shares handed to the chat (the Chat tab shows the chat for each, even when the chat
    /// screen took the draft in the same update).
    @Published private(set) var deliveries = 0
    /// A share is being read or waits for the chat screen.
    var busy: Bool { draft != nil || checking }

    private let root: URL?
    private var cancellables: Set<AnyCancellable> = []
    private var checking = false

    init(store: ConversationStore, sync: ConversationSync, root: URL? = ShareHandoff.containerURL) {
        self.root = root
        guard let root else { return }
        store.$conversations
            .combineLatest(store.$owners, sync.$userId)
            .debounce(for: .seconds(1), scheduler: DispatchQueue.main)
            .sink { conversations, owners, userId in
                let chats = ConversationSyncLogic.visible(conversations, owners: owners, userId: userId)
                    .filter { $0.source == .chat }
                    .map { ShareHandoff.ChatSummary(id: $0.id, title: $0.title, updatedAtMs: ConversationSyncLogic.ms($0.updatedAt), synced: $0.synced) }
                ShareHandoff.writeRecentChats(ShareHandoff.recentChats(chats, userId: userId), root: root)
            }
            .store(in: &cancellables)
        // The list is written from what is loaded; load it once so the extension has it from the start.
        store.loadAll()
        ShareHandoff.observeWaiting { [weak self] in self?.check() }
        // A share waiting at launch is taken before the Chat tab decides what to show.
        check()
    }

    /// Takes the oldest waiting share, if any (and none is showing yet).
    func check() {
        guard let root, draft == nil, !checking else { return }
        guard let next = ShareHandoff.pending(root: root, nowMs: ConversationSyncLogic.ms(Date())).first else { return }
        checking = true
        Task {
            let d = await Self.read(next.manifest, folder: next.folder)
            try? FileManager.default.removeItem(at: next.folder)
            checking = false
            draft = d
            deliveries += 1
        }
    }

    /// The share's files as composer attachments (at most the composer's limit; the rest noted).
    static func read(_ m: ShareHandoff.Manifest, folder: URL) async -> SharedDraft {
        var attachments: [ChatAttachment] = []
        var errors: [String] = []
        for f in m.files {
            if attachments.count >= ChatAttachmentFormat.maxAttachments {
                errors.append("\(f.name) wasn't attached: a message can have up to \(ChatAttachmentFormat.maxAttachments) files.")
                continue
            }
            switch await ChatAttachmentReader.read(url: folder.appendingPathComponent(f.path), name: f.name) {
            case .success(let a): attachments.append(a)
            case .failure(let e): errors.append(e.message)
            }
        }
        return SharedDraft(id: m.id, chatId: m.chatId, note: m.note, attachments: attachments, errors: errors)
    }
}
