import Combine
import Foundation

/// A share from the "EdgeCoder" share extension, ready for the chat's composer.
struct SharedDraft: Equatable {
    let id: String
    /// The chat to open; nil for a new chat.
    let chatId: String?
    let note: String
    let attachments: [ChatAttachment]
    /// Files that couldn't be attached, and why.
    let errors: [String]
}

/// The app's side of ShareHandoff: takes waiting shares from the portal's share inbox (on launch,
/// on foreground, on edgecoder://share, and when the extension says one is waiting) for the Chat tab
/// to open, and deletes each once it is on the composer.
@MainActor
final class ShareInbox: ObservableObject {
    @Published var draft: SharedDraft?
    /// Counts shares handed to the chat (the Chat tab shows the chat for each, even when the chat
    /// screen took the draft in the same update).
    @Published private(set) var deliveries = 0
    /// A share is being fetched or waits for the chat screen.
    var busy: Bool { draft != nil || checking }

    private let api: () -> ShareInboxAPI
    private let defaults: UserDefaults
    private var checking = false
    private var signedIn = false
    /// Items already put on a composer whose DELETE hasn't reached the portal yet (kept across
    /// launches, so a share never opens twice).
    private var taken: Set<String>
    private static let takenKey = "edgecoder.shareInbox.taken"

    init(api: @escaping () -> ShareInboxAPI = { ShareInboxAPI(baseURL: APIClient.shared.config.portalBaseURL) }, defaults: UserDefaults = .standard) {
        self.api = api
        self.defaults = defaults
        self.taken = Set(defaults.stringArray(forKey: Self.takenKey) ?? [])
        ShareHandoff.observeWaiting { [weak self] in self?.check() }
    }

    /// Follows who is signed in (RootTabView): shares are fetched only for an account.
    func setSignedIn(_ on: Bool) {
        signedIn = on
        if on { check() }
    }

    /// Takes the oldest waiting share, if any (and none is showing yet).
    func check() {
        guard signedIn, draft == nil, !checking else { return }
        checking = true
        Task {
            defer { checking = false }
            let api = api()
            guard let items = try? await api.list() else { return }
            // Deletes that didn't reach the portal before.
            for id in taken {
                if !items.contains(where: { $0.id == id }) {
                    forget(id)
                } else if (try? await api.delete(id: id)) != nil {
                    forget(id)
                }
            }
            guard let next = items.first(where: { !taken.contains($0.id) }) else { return }
            remember(next.id)
            draft = Self.draft(next)
            deliveries += 1
            if (try? await api.delete(id: next.id)) != nil { forget(next.id) }
        }
    }

    /// The share as composer chips (at most the composer's limit; the rest noted).
    static func draft(_ item: ShareHandoff.Item) -> SharedDraft {
        var attachments: [ChatAttachment] = []
        var errors: [String] = []
        for a in item.attachments {
            guard let chip = ShareHandoff.chatAttachment(a) else {
                errors.append("\(a.name) couldn't be attached.")
                continue
            }
            if attachments.count >= ChatAttachmentFormat.maxAttachments {
                errors.append("\(a.name) wasn't attached: a message can have up to \(ChatAttachmentFormat.maxAttachments) files.")
                continue
            }
            attachments.append(chip)
        }
        let chatId = item.chatId.flatMap { ShareHandoff.validId($0) ? $0 : nil }
        return SharedDraft(id: item.id, chatId: chatId, note: item.note, attachments: attachments, errors: errors)
    }

    private func remember(_ id: String) {
        taken.insert(id)
        defaults.set(Array(taken), forKey: Self.takenKey)
    }

    private func forget(_ id: String) {
        taken.remove(id)
        defaults.set(Array(taken), forKey: Self.takenKey)
    }
}
