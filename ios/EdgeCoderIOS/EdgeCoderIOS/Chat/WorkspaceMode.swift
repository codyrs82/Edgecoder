import Foundation

/// The Chat | Code switch at the top of the first tab. The last choice is kept in UserDefaults
/// (the view reads it with @AppStorage under the same key).
enum WorkspaceMode: String, CaseIterable, Identifiable {
    case chat, code

    static let storageKey = "edgecoder.firstTab.mode"
    static let defaultValue: WorkspaceMode = .chat

    var id: String { rawValue }

    var label: String {
        switch self {
        case .chat: return "Chat"
        case .code: return "Code"
        }
    }

    /// The drawer's Bits section (with +): on the Chat side only, as on the web and the Mac. The Code
    /// side is New session, Search and sessions by project.
    var showsBits: Bool { self == .chat }

    /// Unknown or missing stored values fall back to Chat.
    static func load(from defaults: UserDefaults = .standard) -> WorkspaceMode {
        defaults.string(forKey: storageKey).flatMap(WorkspaceMode.init(rawValue:)) ?? defaultValue
    }

    func save(to defaults: UserDefaults = .standard) {
        defaults.set(rawValue, forKey: Self.storageKey)
    }
}

/// Wording shared by the Code screens and the drawer's Code list.
enum CodeCopy {
    static let emptyState = "Turn on 'Code from your phone' in the desktop app."
}
