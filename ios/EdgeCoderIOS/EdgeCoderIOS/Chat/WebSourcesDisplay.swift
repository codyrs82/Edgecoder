import SwiftUI

/// Sources under a web answer are hidden until asked for (docs/web-tool.md). The reply keeps them
/// (`webSources`, or the "**Sources**" list the portal saves after a reply's text), and the quiet
/// web line ("3 searches · 2 pages · 1.9 cSats") has a "Sources" tap target that opens them. A reply
/// whose question asked for sources, citations, links or references shows them open.
/// The same rules as src/web-tool/sources-display.ts and desktop/src/lib/web-tool.ts.
enum WebSourcesDisplay {
    private static let asks = try! NSRegularExpression(pattern: #"\b(?:sources?|citations?|cite|references?|links?)\b"#, options: [.caseInsensitive])
    private static let storedBlock = try! NSRegularExpression(pattern: #"\n\n\*\*Sources\*\*\n((?:\d{1,3}\. \[[^\]\n]*\]\(https?://[^\s)]+\)\n?)+)\s*$"#)
    private static let storedLine = try! NSRegularExpression(pattern: #"^(\d{1,3})\. \[([^\]\n]*)\]\((https?://[^\s)]+)\)$"#)

    /// The user's message asks for sources, citations, links or references, in so many words.
    static func asksForSources(_ text: String?) -> Bool {
        guard let text, !text.isEmpty else { return false }
        return asks.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }

    /// Show the reply at `index` with its sources open: the user's message before it asked for them.
    static func startsOpen(_ messages: [ChatMessage], index: Int) -> Bool {
        guard index > 0, index <= messages.count else { return false }
        for i in stride(from: index - 1, through: 0, by: -1) where messages[i].role == .user {
            return asksForSources(messages[i].content)
        }
        return false
    }

    /// A stored reply split into its text and the sources list saved after it (src/web-tool/tools.ts
    /// sourcesMarkdown). No list: the text as it is.
    static func splitStoredSources(_ content: String) -> (text: String, sources: [PortalWebSource]) {
        let ns = content as NSString
        guard let m = storedBlock.firstMatch(in: content, range: NSRange(location: 0, length: ns.length)) else { return (content, []) }
        var sources: [PortalWebSource] = []
        for raw in ns.substring(with: m.range(at: 1)).split(separator: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            let l = line as NSString
            guard let s = storedLine.firstMatch(in: line, range: NSRange(location: 0, length: l.length)), let n = Int(l.substring(with: s.range(at: 1))) else { continue }
            let title = l.substring(with: s.range(at: 2)), url = l.substring(with: s.range(at: 3))
            sources.append(PortalWebSource(n: n, title: title.isEmpty ? url : title, url: url))
        }
        return sources.isEmpty ? (content, []) : (ns.substring(to: m.range.location), sources)
    }
}

/// The web line under a reply with a quiet "Sources" tap target; one tap opens the numbered list in
/// place, another closes it.
struct WebSourcesLine: View {
    let sources: [PortalWebSource]
    let footer: String?
    @State private var open: Bool

    init(sources: [PortalWebSource], footer: String?, startsOpen: Bool = false) {
        self.sources = sources.filter { $0.link != nil }
        self.footer = footer
        _open = State(initialValue: startsOpen)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 4) {
                if let footer, !footer.isEmpty {
                    Text(footer).accessibilityLabel("Web: \(footer)")
                }
                if !sources.isEmpty {
                    if let footer, !footer.isEmpty { Text("\u{00B7}").accessibilityHidden(true) }
                    Button {
                        open.toggle()
                    } label: {
                        Text("Sources").underline()
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(open ? "Hide sources" : "Show sources")
                }
            }
            .font(.caption2)
            .foregroundColor(Theme.textMuted)
            if open {
                ForEach(sources) { src in
                    if let url = src.link {
                        Link(destination: url) {
                            HStack(alignment: .firstTextBaseline, spacing: 4) {
                                Text("\(src.n).").foregroundColor(Theme.textMuted)
                                Text(src.title.isEmpty ? src.url : src.title)
                                    .foregroundColor(Theme.accent)
                                    .multilineTextAlignment(.leading)
                                if !src.host.isEmpty {
                                    Text(src.host).foregroundColor(Theme.textMuted).lineLimit(1)
                                }
                            }
                            .font(.caption)
                        }
                        .accessibilityLabel("Source \(src.n): \(src.title.isEmpty ? src.url : src.title), \(src.host)")
                    }
                }
            }
        }
    }
}
