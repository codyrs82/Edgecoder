import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The "EdgeCoder" share extension: pick one of your chats (or a new one), add a note, and the files
/// wait in the App Group container for the app to put on that chat's composer (ShareHandoff). No
/// network and no sign-in here.
final class ShareViewController: UIViewController {
    private lazy var model = ShareModel(providers: Self.providers(of: extensionContext), root: ShareHandoff.containerURL) { [weak self] done in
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
    }

    private static func providers(of context: NSExtensionContext?) -> [NSItemProvider] {
        (context?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
    }
}

/// One shared item, as the sheet lists it before anything is read.
struct SharedItemPreview: Identifiable {
    let id = UUID()
    let name: String
    let systemImage: String
}

@MainActor
final class ShareModel: ObservableObject {
    @Published var chats: [ShareHandoff.ChatSummary] = []
    /// The chosen chat; nil is a new chat.
    @Published var chatId: String?
    @Published var note = ""
    @Published var saving = false
    @Published var error: String?
    let items: [SharedItemPreview]

    private let providers: [NSItemProvider]
    private let root: URL?
    private let finish: (Bool) -> Void

    init(providers: [NSItemProvider], root: URL?, finish: @escaping (Bool) -> Void) {
        self.providers = providers
        self.root = root
        self.finish = finish
        self.items = providers.map(Self.preview)
        if let root, let recent = ShareHandoff.readRecentChats(root: root) {
            chats = recent.chats
        }
    }

    var hasContainer: Bool { root != nil }

    func cancel() { finish(false) }

    /// Copies the shared files and writes the manifest, then closes the sheet.
    func save() {
        guard let root, !saving else { return }
        saving = true
        error = nil
        let providers = self.providers
        let chatId = self.chatId
        let note = self.note
        Task {
            do {
                try await ShareWriter.write(providers: providers, chatId: chatId, note: note, root: root)
                ShareHandoff.postWaiting()
                finish(true)
            } catch {
                self.error = (error as? ShareWriter.Failure)?.message ?? "Couldn't save the files for EdgeCoder: \(error.localizedDescription)"
                saving = false
            }
        }
    }

    private static func preview(_ p: NSItemProvider) -> SharedItemPreview {
        let types = p.registeredTypeIdentifiers.compactMap(UTType.init)
        let image: String
        if types.contains(where: { $0.conforms(to: .pdf) }) { image = "doc.richtext" }
        else if types.contains(where: { $0.conforms(to: .image) }) { image = "photo" }
        else if types.contains(where: { $0.conforms(to: .url) && !$0.conforms(to: .fileURL) }) && p.suggestedName == nil { image = "link" }
        else if types.contains(where: { $0.conforms(to: .text) }) { image = "doc.text" }
        else { image = "doc" }
        let name = p.suggestedName ?? (image == "link" ? "Link" : image == "doc.text" ? "Text" : image == "photo" ? "Photo" : "File")
        return SharedItemPreview(name: name, systemImage: image)
    }
}

/// Reads the shared items into a new share folder (files copied, text and links into the note).
enum ShareWriter {
    struct Failure: Error { let message: String }

    /// Text longer than this goes as a text file rather than into the message box.
    static let inlineTextMax = 4_000
    /// Each file at most this (the largest any attachment can be: a zip).
    static let fileMaxBytes = 50 * 1024 * 1024

    static func write(providers: [NSItemProvider], chatId: String?, note: String, root: URL) async throws {
        let fm = FileManager.default
        let id = UUID().uuidString
        let folder = ShareHandoff.inboxURL(in: root).appendingPathComponent(id, isDirectory: true)
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        var files: [ShareHandoff.File] = []
        var texts: [String] = []
        var skipped: [String] = []
        do {
            for p in providers.prefix(ShareHandoff.maxFiles) {
                switch try await load(p) {
                case .text(let t):
                    if t.count > inlineTextMax {
                        let path = ShareHandoff.storedName(for: "Shared text.txt", taken: Set(files.map(\.path)))
                        try Data(t.utf8).write(to: folder.appendingPathComponent(path))
                        files.append(.init(path: path, name: path, typeIdentifier: UTType.plainText.identifier))
                    } else {
                        texts.append(t)
                    }
                case .file(let url, let name, let type):
                    let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
                    if size > fileMaxBytes { skipped.append(name); continue }
                    let path = ShareHandoff.storedName(for: name, taken: Set(files.map(\.path)))
                    try fm.copyItem(at: url, to: folder.appendingPathComponent(path))
                    files.append(.init(path: path, name: name, typeIdentifier: type))
                case .none:
                    continue
                }
            }
            if !skipped.isEmpty && files.isEmpty && texts.isEmpty {
                throw Failure(message: "\(skipped.joined(separator: ", ")) is too large to send to a chat.")
            }
            let text = ShareHandoff.noteText(note: note, sharedText: texts)
            guard !files.isEmpty || !text.isEmpty else { throw Failure(message: "Nothing here can be sent to a chat.") }
            let manifest = ShareHandoff.Manifest(version: ShareHandoff.manifestVersion, id: id, createdAtMs: Int64(Date().timeIntervalSince1970 * 1000),
                                                 chatId: chatId, note: text, files: files)
            // Written last: the app only takes a folder once its manifest is there.
            try ShareHandoff.encode(manifest).write(to: folder.appendingPathComponent("manifest.json"), options: .atomic)
        } catch {
            try? fm.removeItem(at: folder)
            throw error
        }
    }

    private enum Loaded {
        case text(String)
        /// A file to copy now (a temporary copy is only valid in the callback; see loadFile).
        case file(URL, name: String, type: String?)
        case none
    }

    /// One item: a file (a PDF, an image, a document, a text file from Files), else a web link or
    /// plain text.
    private static func load(_ p: NSItemProvider) async throws -> Loaded {
        let types = p.registeredTypeIdentifiers.compactMap(UTType.init)
        // A file: any data type, except bare text or a link with no file name behind it.
        if let fileType = types.first(where: { t in
            t.conforms(to: .data) && !t.conforms(to: .url) && !(t.conforms(to: .plainText) && p.suggestedName == nil)
        }) {
            return try await loadFile(p, type: fileType)
        }
        if types.contains(where: { $0.conforms(to: .fileURL) }), let url = try await loadItem(p, .fileURL) as? URL {
            return .file(url, name: url.lastPathComponent, type: UTType(filenameExtension: url.pathExtension)?.identifier)
        }
        if types.contains(where: { $0.conforms(to: .url) }) {
            let item = try await loadItem(p, .url)
            if let url = item as? URL { return url.isFileURL ? .file(url, name: url.lastPathComponent, type: nil) : .text(url.absoluteString) }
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

    /// The file's bytes, copied out of the system's temporary file into our own temporary folder.
    private static func loadFile(_ p: NSItemProvider, type: UTType) async throws -> Loaded {
        try await withCheckedThrowingContinuation { c in
            _ = p.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, error in
                guard let url else {
                    c.resume(throwing: error ?? Failure(message: "A shared file couldn't be read."))
                    return
                }
                var name = p.suggestedName ?? url.lastPathComponent
                if (name as NSString).pathExtension.isEmpty, let ext = type.preferredFilenameExtension { name += ".\(ext)" }
                let tmp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
                do {
                    try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
                    let copy = tmp.appendingPathComponent(url.lastPathComponent)
                    try FileManager.default.copyItem(at: url, to: copy)
                    c.resume(returning: .file(copy, name: name, type: type.identifier))
                } catch {
                    c.resume(throwing: error)
                }
            }
        }
    }
}
