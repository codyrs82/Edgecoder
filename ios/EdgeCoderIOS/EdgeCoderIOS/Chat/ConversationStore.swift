import Foundation

@MainActor
final class ConversationStore: ObservableObject {
    @Published var conversations: [Conversation] = []
    /// Chat sync: conversation id → the account it syncs with (claimed chats only).
    @Published private(set) var owners: [String: String] = [:]

    /// Chat sync hooks (ConversationSync): a chat was saved or deleted here by you.
    var onSaved: ((Conversation) -> Void)?
    var onDeleted: ((String) -> Void)?
    /// A deleted chat ran through a separate web chat on the portal (its portalConversationId).
    var onDeletedPortalChat: ((String) -> Void)?

    private let fileManager = FileManager.default
    private var records: [String: ConversationSyncRecord] = [:]
    private var recordsLoaded = false

    private let rootDirectory: URL

    init(directory: URL? = nil) {
        if let directory {
            rootDirectory = directory
        } else {
            let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            rootDirectory = docs.appendingPathComponent("Conversations")
        }
    }

    private var conversationsDirectory: URL {
        try? fileManager.createDirectory(at: rootDirectory, withIntermediateDirectories: true)
        return rootDirectory
    }

    /// What this phone knows of each chat on the portal, one file per chat (never read by the chat screen).
    private var recordsDirectory: URL {
        let dir = rootDirectory.appendingPathComponent("sync", isDirectory: true)
        try? fileManager.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .millisecondsSince1970
        return e
    }()

    private let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .millisecondsSince1970
        return d
    }()

    // MARK: - Save

    /// You changed a chat here (a turn ended, a rename): written, and sent to your account.
    func save(_ conversation: Conversation) {
        var merged = keepingSyncedState(conversation)
        // The chat screen's copy may predate an Archive (archive/restore write the store directly).
        if merged.archived == nil || merged.fromWeb == nil, let stored = load(id: merged.id) {
            if merged.archived == nil { merged.archived = stored.archived }
            if merged.fromWeb == nil { merged.fromWeb = stored.fromWeb }
        }
        write(merged)
        onSaved?(merged)
    }

    /// Written without telling the sync (a copy pulled from your account isn't pushed back).
    func write(_ conversation: Conversation) {
        let url = conversationsDirectory.appendingPathComponent("\(conversation.id).json")
        do {
            let data = try encoder.encode(conversation)
            try data.write(to: url, options: .atomic)
        } catch {
            print("[ConversationStore] save failed: \(error.localizedDescription)")
        }
        // Update in-memory list
        if let idx = conversations.firstIndex(where: { $0.id == conversation.id }) {
            conversations[idx] = conversation
        } else {
            conversations.insert(conversation, at: 0)
        }
    }

    /// The chat screen holds its own copy; a pull may have added messages (or the portal's ids for
    /// a turn) to the saved one since. Messages the portal has that the copy lacks are kept.
    private func keepingSyncedState(_ incoming: Conversation) -> Conversation {
        guard let stored = load(id: incoming.id), let rec = record(incoming.id), !rec.synced.isEmpty else { return incoming }
        var out = incoming
        let have = Set(incoming.messages.map(\.id))
        for m in stored.messages where rec.synced[m.id] != nil && !have.contains(m.id) {
            // A message the copy holds under its old id (before the portal's id was taken) isn't kept twice.
            if out.messages.contains(where: { rec.synced[$0.id] == nil && $0.role == m.role && $0.content == m.content }) {
                out.messages.removeAll { rec.synced[$0.id] == nil && $0.role == m.role && $0.content == m.content }
            }
            var at = out.messages.count
            while at > 0 && out.messages[at - 1].timestamp > m.timestamp { at -= 1 }
            out.messages.insert(m, at: at)
        }
        if out.synced == nil { out.synced = stored.synced }
        if out.projectRoot == nil { out.projectRoot = stored.projectRoot }
        return out
    }

    // MARK: - Load single

    func load(id: String) -> Conversation? {
        let url = conversationsDirectory.appendingPathComponent("\(id).json")
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? decoder.decode(Conversation.self, from: data)
    }

    // MARK: - List by source

    func list(source: Conversation.Source) -> [Conversation] {
        loadAll()
        return conversations
            .filter { $0.source == source }
            .sorted { $0.updatedAt > $1.updatedAt }
    }

    // MARK: - Delete

    /// You deleted a chat here: gone from this phone, and from your account.
    func delete(id: String) {
        let webChat = load(id: id)?.portalConversationId.flatMap { $0 == id ? nil : $0 }
        remove(id: id)
        onDeleted?(id)
        if let webChat { onDeletedPortalChat?(webChat) }
    }

    /// Deleted here only (deleted on another device); the sync record stays until the caller drops it.
    func remove(id: String) {
        let url = conversationsDirectory.appendingPathComponent("\(id).json")
        try? fileManager.removeItem(at: url)
        conversations.removeAll { $0.id == id }
    }

    // MARK: - Rename

    func rename(id: String, title: String) {
        guard var convo = load(id: id) else { return }
        convo.title = title
        convo.updatedAt = Date()
        save(convo)
    }

    // MARK: - Load all from disk

    /// Decoded chats by file, with the file's modification date: a reload (the drawer opening, every
    /// sync pull) decodes only the chats that changed on disk, not every chat each time.
    private var decoded: [String: (modified: Date, conversation: Conversation)] = [:]

    func loadAll() {
        loadRecordsIfNeeded()
        guard let files = try? fileManager.contentsOfDirectory(
            at: conversationsDirectory,
            includingPropertiesForKeys: [.contentModificationDateKey]
        ) else { return }

        var loaded: [Conversation] = []
        var seen = Set<String>()
        for file in files where file.pathExtension == "json" {
            let name = file.lastPathComponent
            seen.insert(name)
            let modified = (try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            if let hit = decoded[name], hit.modified == modified, modified != .distantPast {
                loaded.append(hit.conversation)
                continue
            }
            if let data = try? Data(contentsOf: file),
               let convo = try? decoder.decode(Conversation.self, from: data) {
                loaded.append(convo)
                decoded[name] = (modified, convo)
            }
        }
        for name in decoded.keys where !seen.contains(name) { decoded[name] = nil }
        conversations = loaded.sorted { $0.updatedAt > $1.updatedAt }
    }

    // MARK: - Sync records

    func record(_ id: String) -> ConversationSyncRecord? {
        loadRecordsIfNeeded()
        return records[id]
    }

    var allRecords: [String: ConversationSyncRecord] {
        loadRecordsIfNeeded()
        return records
    }

    func putRecord(_ record: ConversationSyncRecord) {
        loadRecordsIfNeeded()
        guard records[record.conversationId] != record else { return }
        records[record.conversationId] = record
        if owners[record.conversationId] != record.userId { owners[record.conversationId] = record.userId }
        let url = recordsDirectory.appendingPathComponent("\(record.conversationId).json")
        if let data = try? JSONEncoder().encode(record) { try? data.write(to: url, options: .atomic) }
    }

    func removeRecord(_ id: String) {
        loadRecordsIfNeeded()
        records[id] = nil
        owners[id] = nil
        try? fileManager.removeItem(at: recordsDirectory.appendingPathComponent("\(id).json"))
    }

    private func loadRecordsIfNeeded() {
        guard !recordsLoaded else { return }
        recordsLoaded = true
        guard let files = try? fileManager.contentsOfDirectory(at: recordsDirectory, includingPropertiesForKeys: nil) else { return }
        var loaded: [String: ConversationSyncRecord] = [:]
        for file in files where file.pathExtension == "json" {
            if let data = try? Data(contentsOf: file), let r = try? JSONDecoder().decode(ConversationSyncRecord.self, from: data) {
                loaded[r.conversationId] = r
            }
        }
        records = loaded
        owners = loaded.mapValues(\.userId)
    }

    // MARK: - Last active conversation tracking

    private let lastChatIdKey = "edgecoder.lastChatConversationId"
    private let lastEditorIdKey = "edgecoder.lastEditorConversationId"

    func saveLastId(_ id: String, source: Conversation.Source) {
        let key = source == .chat ? lastChatIdKey : lastEditorIdKey
        UserDefaults.standard.set(id, forKey: key)
    }

    func lastId(source: Conversation.Source) -> String? {
        let key = source == .chat ? lastChatIdKey : lastEditorIdKey
        return UserDefaults.standard.string(forKey: key)
    }
}
