import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The "EdgeCoder" share extension: pick one of your chats (or a new one), add a note, and the files
/// go to your account's share inbox on the portal; EdgeCoder opens them in that chat's composer
/// (ShareHandoff). Signed in with the app's session from the shared keychain group.
final class ShareViewController: UIViewController {
    private lazy var model = ShareModel(providers: Self.providers(of: extensionContext), session: ShareSession.load()) { [weak self] done in
        guard let self else { return }
        if done {
            self.extensionContext?.completeRequest(returningItems: nil)
        } else {
            self.extensionContext?.cancelRequest(withError: NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError))
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        let host = UIHostingController(rootView: ShareView(model: model))
        addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        host.didMove(toParent: self)
        model.start()
    }

    private static func providers(of context: NSExtensionContext?) -> [NSItemProvider] {
        (context?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
    }
}

/// One shared item in the sheet: being read, read into a composer chip, or why it can't go.
struct SharedItemRow: Identifiable {
    enum Status: Equatable {
        case reading
        case ready(ChatAttachment)
        /// Shared text or a link: it goes in the message box.
        case inNote
        case failed(String)
    }

    let id = UUID()
    var name: String
    let systemImage: String
    var status: Status = .reading
}

@MainActor
final class ShareModel: ObservableObject {
    @Published var chats: [ShareHandoff.ChatSummary] = []
    @Published var loadingChats = false
    @Published var chatsError: String?
    /// The chosen chat; nil is a new chat.
    @Published var chatId: String?
    @Published var note = ""
    @Published var rows: [SharedItemRow]
    @Published var sending = false
    @Published var error: String?
    /// No session in the shared keychain, or the portal refused it.
    @Published private(set) var signedOut: Bool

    private let providers: [NSItemProvider]
    private var session: ShareSession?
    private var sharedTexts: [String] = []
    private let finish: (Bool) -> Void
    private var started = false

    init(providers: [NSItemProvider], session: ShareSession?, finish: @escaping (Bool) -> Void) {
        self.providers = Array(providers.prefix(ShareHandoff.maxSharedItems))
        self.session = session
        self.finish = finish
        self.signedOut = session == nil
        self.rows = self.providers.map(Self.row)
    }

    var reading: Bool { rows.contains { $0.status == .reading } }

    private var readyAttachments: [ChatAttachment] {
        rows.compactMap { if case .ready(let a) = $0.status { return a } else { return nil } }
    }

    private var noteToSend: String { ShareHandoff.noteText(note: note, sharedText: sharedTexts) }

    /// The files that fit in one message with the note, and the ones left out.
    var fitting: (sent: [ChatAttachment], left: [ChatAttachment]) {
        ShareHandoff.fitting(note: noteToSend, attachments: readyAttachments)
    }

    var canSend: Bool {
        !signedOut && !sending && !reading && (!fitting.sent.isEmpty || !noteToSend.isEmpty)
    }

    func start() {
        guard !started else { return }
        started = true
        guard let session else { return }
        Task { await loadChats(session) }
        Task { await readItems() }
    }

    func cancel() { finish(false) }

    private func loadChats(_ s: ShareSession) async {
        loadingChats = true
        defer { loadingChats = false }
        do {
            chats = try await ShareInboxAPI(shared: s).recentChats()
            chatsError = nil
        } catch let e as ShareInboxAPI.HTTPError where e.status == 401 {
            signedOut = true
        } catch {
            chatsError = "Couldn't load your chats. You can still send to a new chat."
        }
    }

    /// Reads the items one at a time (the extension has little memory): files become composer
    /// chips with their text, read here; text and links go in the message box.
    private func readItems() async {
        for (i, p) in providers.enumerated() {
            let status: SharedItemRow.Status
            do {
                switch try await ShareItemLoader.load(p) {
                case .text(let t):
                    if t.count > ShareItemLoader.inlineTextMax {
                        status = Self.status(ChatAttachmentReader.text(data: Data(t.utf8), name: "Shared text.txt"))
                        if case .ready = status { rows[i].name = "Shared text.txt" }
                    } else {
                        sharedTexts.append(t)
                        status = .inNote
                    }
                case .file(let url, let name):
                    let result = await ChatAttachmentReader.read(url: url, name: name)
                    try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
                    status = Self.status(result)
                case .none:
                    status = .failed("This item can't be sent to a chat.")
                }
            } catch {
                status = .failed((error as? ShareItemLoader.Failure)?.message ?? "This item couldn't be read.")
            }
            rows[i].status = status
        }
    }

    private static func status(_ r: Result<ChatAttachment, ChatAttachmentReader.Failure>) -> SharedItemRow.Status {
        switch r {
        case .success(let a): return .ready(a)
        case .failure(let e): return .failed(e.message)
        }
    }

    /// Posts the share to the portal's inbox, then closes the sheet.
    func send() {
        guard canSend, let session else { return }
        sending = true
        error = nil
        let item = ShareHandoff.NewItem(chatId: chatId, note: noteToSend, attachments: fitting.sent.map(ShareHandoff.attachment))
        Task {
            do {
                try await ShareInboxAPI(shared: session).post(item)
                ShareHandoff.postWaiting()
                finish(true)
            } catch let e as ShareInboxAPI.HTTPError {
                sending = false
                switch (e.status, e.code) {
                case (401, _): signedOut = true
                case (409, _): error = "Files you shared before are still waiting. Open EdgeCoder to take them, then try again."
                case (413, _): error = "These files have too much text for one chat message. Share fewer of them."
                default: error = "Couldn't send the files to EdgeCoder (\(e.status)). Try again."
                }
            } catch {
                sending = false
                self.error = "Couldn't reach EdgeCoder. Check your connection and try again."
            }
        }
    }

    private static func row(_ p: NSItemProvider) -> SharedItemRow {
        let types = p.registeredTypeIdentifiers.compactMap(UTType.init)
        let image: String
        if types.contains(where: { $0.conforms(to: .pdf) }) { image = "doc.richtext" }
        else if types.contains(where: { $0.conforms(to: .image) }) { image = "photo" }
        else if types.contains(where: { $0.conforms(to: .url) && !$0.conforms(to: .fileURL) }) && p.suggestedName == nil { image = "link" }
        else if types.contains(where: { $0.conforms(to: .text) }) { image = "doc.text" }
        else { image = "doc" }
        let name = p.suggestedName ?? (image == "link" ? "Link" : image == "doc.text" ? "Text" : image == "photo" ? "Photo" : "File")
        return SharedItemRow(name: name, systemImage: image)
    }
}

/// Loads one shared item: a file copied to a temporary folder, or text.
enum ShareItemLoader {
    struct Failure: Error { let message: String }

    /// Text longer than this goes as a text file rather than into the message box.
    static let inlineTextMax = 4_000

    enum Loaded {
        case text(String)
        /// A temporary copy in its own folder (the caller removes the folder).
        case file(URL, name: String)
        case none
    }

    /// One item: a file (a PDF, an image, a document, a text file from Files), else a web link or
    /// plain text.
    static func load(_ p: NSItemProvider) async throws -> Loaded {
        let types = p.registeredTypeIdentifiers.compactMap(UTType.init)
        // A file: any data type, except bare text or a link with no file name behind it.
        if let fileType = types.first(where: { t in
            t.conforms(to: .data) && !t.conforms(to: .url) && !(t.conforms(to: .plainText) && p.suggestedName == nil)
        }) {
            return try await loadFile(p, type: fileType)
        }
        if types.contains(where: { $0.conforms(to: .fileURL) }), let url = try await loadItem(p, .fileURL) as? URL {
            return try copy(url, name: url.lastPathComponent)
        }
        if types.contains(where: { $0.conforms(to: .url) }) {
            let item = try await loadItem(p, .url)
            if let url = item as? URL { return url.isFileURL ? try copy(url, name: url.lastPathComponent) : .text(url.absoluteString) }
            if let s = item as? String { return .text(s) }
        }
        if types.contains(where: { $0.conforms(to: .text) }) {
            let item = try await loadItem(p, .plainText)
            if let s = item as? String { return .text(s) }
            if let d = item as? Data, let s = String(data: d, encoding: .utf8) { return .text(s) }
            if let url = item as? URL, let s = try? String(contentsOf: url, encoding: .utf8) { return .text(s) }
        }
        return .none
    }

    private static func loadItem(_ p: NSItemProvider, _ type: UTType) async throws -> NSSecureCoding? {
        try await withCheckedThrowingContinuation { c in
            p.loadItem(forTypeIdentifier: type.identifier, options: nil) { item, error in
                if let error { c.resume(throwing: error) } else { c.resume(returning: item) }
            }
        }
    }

    /// A copy in a new temporary folder, under the file's own name.
    private static func copy(_ url: URL, name: String) throws -> Loaded {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
        let dest = tmp.appendingPathComponent(safeName(url.lastPathComponent))
        try FileManager.default.copyItem(at: url, to: dest)
        return .file(dest, name: name)
    }

    private static func safeName(_ s: String) -> String {
        let n = s.replacingOccurrences(of: "/", with: "_")
        return n.isEmpty || n == "." || n == ".." ? "file" : n
    }

    /// The file's bytes, copied out of the system's temporary file (valid only in the callback).
    private static func loadFile(_ p: NSItemProvider, type: UTType) async throws -> Loaded {
        try await withCheckedThrowingContinuation { c in
            _ = p.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, error in
                guard let url else {
                    c.resume(throwing: error ?? Failure(message: "A shared file couldn't be read."))
                    return
                }
                var name = p.suggestedName ?? url.lastPathComponent
                if (name as NSString).pathExtension.isEmpty, let ext = type.preferredFilenameExtension { name += ".\(ext)" }
                do {
                    c.resume(returning: try copy(url, name: name))
                } catch {
                    c.resume(throwing: error)
                }
            }
        }
    }
}
