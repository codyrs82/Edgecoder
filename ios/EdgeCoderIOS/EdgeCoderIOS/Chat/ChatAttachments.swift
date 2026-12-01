import Foundation

/// Files attached in the chat's composer (Attach file, Photo library, Take photo, or shared to
/// EdgeCoder from another app), in the same wire format as the desktop's chat
/// (desktop/src/lib/attachments.ts): the portal's chat takes one text message, so a chat sent through
/// it carries
///
///     <what you typed>
///
///     [Attached: report.pdf, notes.md]
///
///     Attached file notes.md:
///     ```
///     <the file's text>
///     ```
///
/// with a bracketed note for a file the model can't read (an image, a Word file, a zip). The
/// conversation keeps that whole message (the portal saves it, and chat sync matches your message by
/// its text); the bubble shows only what you typed and a chip per file (`split`).
///
/// Unlike the desktop (which sends a PDF's bytes to a model that can read them), this iPhone reads a
/// PDF's text with PDFKit and an image's text with Vision, and sends that text as a text file: no chat
/// model on the network reads PDFs or images, so this is how they reach it.
enum ChatAttachmentKind: String, Codable, Equatable {
    case image, text, pdf, archive, document
}

struct ChatAttachment: Identifiable, Equatable {
    var id = UUID().uuidString
    var name: String
    var kind: ChatAttachmentKind
    var size: Int
    /// The text the model gets (a text file, or the text read from a PDF or an image).
    var text: String?
    /// A short line on the chip, e.g. "Text from 3 pages" or "The model can't see images".
    var detail: String?
}

enum ChatAttachmentFormat {
    /// The portal's limit on one chat message (src/portal/routes/chat.ts CHAT_MESSAGE_MAX_CHARS),
    /// counted in UTF-16 code units like JavaScript's `length`.
    static let messageMaxChars = 32_000
    static let maxAttachments = 5
    /// Per text/code file (the desktop's TEXT_MAX_BYTES).
    static let textMaxBytes = 200 * 1024
    /// The desktop's PDF_MAX_BYTES.
    static let pdfMaxBytes = 10 * 1024 * 1024
    /// An image file larger than this isn't read (the desktop's IMAGE_SOURCE_MAX_BYTES).
    static let imageMaxBytes = 25 * 1024 * 1024
    /// The desktop's DOCUMENT_MAX_BYTES and ARCHIVE_MAX_BYTES.
    static let documentMaxBytes = 25 * 1024 * 1024
    static let archiveMaxBytes = 50 * 1024 * 1024
    /// Text read from a PDF or an image is cut here so one file still fits in a message.
    static let extractedTextMaxChars = 28_000
    static let truncatedNote = "[\u{2026}the rest of the text was left out: it is too long for one chat message]"

    /// What the composer takes (the desktop's SUPPORTED_TYPES, less the formats this iPhone can't read).
    static let supportedTypes = "images, PDFs, text, code and data files (CSV, Markdown, JSON, XML, HTML, logs\u{2026}), Word, Excel and PowerPoint files, and .zip archives"

    // Keep in step with desktop/src/lib/attachments.ts.
    static let imageExt: Set<String> = ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "tif", "tiff", "bmp"]
    static let textExt: Set<String> = [
        "txt", "text", "md", "markdown", "rst", "adoc", "csv", "tsv", "json", "jsonl", "ndjson", "yaml", "yml", "toml", "ini", "cfg", "conf", "properties",
        "xml", "html", "htm", "xhtml", "css", "scss", "less", "rtf", "tex", "bib", "srt", "vtt", "ics", "vcf", "eml",
        "js", "mjs", "cjs", "jsx", "ts", "tsx", "svelte", "vue", "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cc", "cpp", "hpp", "cs", "php",
        "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", "sql", "graphql", "proto", "lua", "pl", "r", "dart", "scala", "ex", "exs", "erl", "hs", "ml", "tf", "hcl",
        "log", "out", "diff", "patch", "gitignore", "dockerfile", "makefile", "lock",
    ]
    static let documentExt: Set<String> = ["docx", "docm", "xlsx", "xlsm", "pptx", "pptm", "doc", "xls", "ppt", "pages", "numbers", "key"]
    static let textTypes: Set<String> = ["application/json", "application/xml", "application/rtf", "text/rtf", "application/x-ndjson", "application/xhtml+xml", "application/yaml", "application/x-yaml", "application/sql"]

    static func ext(_ name: String) -> String {
        let base = (name.lowercased().split(separator: "/").last.map(String.init)) ?? name.lowercased()
        if base == "dockerfile" || base == "makefile" { return base }
        guard let dot = base.lastIndex(of: ".") else { return "" }
        return String(base[base.index(after: dot)...])
    }

    /// The kind of a file by its name and MIME type (either may be empty); nil when it isn't one the
    /// composer takes (an unknown binary file).
    static func classify(name: String, mediaType: String = "") -> ChatAttachmentKind? {
        let e = ext(name)
        let t = mediaType.lowercased()
        if t.hasPrefix("image/") || imageExt.contains(e) { return .image }
        if t == "application/pdf" || e == "pdf" { return .pdf }
        if t.contains("zip") || e == "zip" { return .archive }
        if documentExt.contains(e) || t.contains("officedocument") || t == "application/msword" || t == "application/vnd.ms-excel" || t == "application/vnd.ms-powerpoint" { return .document }
        if t.hasPrefix("text/") || textExt.contains(e) || textTypes.contains(t) { return .text }
        return nil
    }

    /// "512 B", "12 KB", "1.5 MB" (the desktop's formatBytes).
    static func formatBytes(_ n: Int) -> String {
        if n < 1024 { return "\(n) B" }
        if n < 1024 * 1024 { return "\(Int((Double(n) / 1024).rounded(.toNearestOrAwayFromZero))) KB" }
        return String(format: "%.1f MB", Double(n) / (1024 * 1024))
    }

    /// A fence longer than any run of backticks in the text (the desktop's fence).
    static func fence(_ text: String) -> String {
        var ticks = "```"
        while text.contains(ticks) { ticks += "`" }
        return ticks
    }

    /// "[Attached: a.pdf, b.png]" (the desktop's attachmentLabel).
    static func label(_ list: [ChatAttachment]) -> String {
        list.isEmpty ? "" : "[Attached: \(list.map(\.name).joined(separator: ", "))]"
    }

    /// The text the model reads for the attachments (the desktop's attachmentsText with no vision).
    static func attachmentsText(_ list: [ChatAttachment]) -> String {
        var parts: [String] = []
        for a in list {
            if let text = a.text {
                let f = fence(text)
                parts.append("Attached file \(a.name):\n\(f)\n\(text)\n\(f)")
                continue
            }
            switch a.kind {
            case .text:
                let f = fence("")
                parts.append("Attached file \(a.name):\n\(f)\n\n\(f)")
            case .archive:
                parts.append("[Attached zip \(a.name). Its contents can't be opened in this chat; say so if the request depends on them, and suggest opening a project or messaging one of their bits (background agents) instead.]")
            case .document:
                parts.append("[Attached document \(a.name). It can't be read in this chat; say so if the request depends on it, and suggest opening a project or pasting the text.]")
            case .image, .pdf:
                parts.append("[Attached \(a.kind == .image ? "image" : "PDF") \(a.name), \(formatBytes(a.size)). You can't see its contents; say so if the request depends on them.]")
            }
        }
        return parts.joined(separator: "\n\n")
    }

    /// The whole message sent and kept: what you typed, the label, then the files (the desktop's
    /// `inlineText`).
    static func compose(typed: String, attachments: [ChatAttachment]) -> String {
        let text = [typed, label(attachments)].filter { !$0.isEmpty }.joined(separator: "\n\n")
        guard !attachments.isEmpty else { return text }
        return [text, attachmentsText(attachments)].filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    /// JavaScript's `length` (what the portal measures).
    static func jsLength(_ s: String) -> Int { s.utf16.count }

    /// Why a composed message can't be sent, or nil.
    static func sizeError(_ message: String) -> String? {
        let n = jsLength(message)
        guard n > messageMaxChars else { return nil }
        return "This message and its files come to \(n.formatted()) characters; one chat message can be up to \(messageMaxChars.formatted()). Remove a file or send a shorter one."
    }

    /// Cuts text read from a PDF or an image so it fits in one message.
    static func clip(_ text: String, max: Int = extractedTextMaxChars) -> (text: String, clipped: Bool) {
        guard jsLength(text) > max else { return (text, false) }
        var out = ""
        var n = 0
        for ch in text {
            let w = String(ch).utf16.count
            if n + w > max { break }
            out.append(ch)
            n += w
        }
        return (out + "\n" + truncatedNote, true)
    }

    /// A message as the bubble shows it: what you typed and the names of the attached files. A
    /// message without the "[Attached: …]" line is all text.
    static func split(_ content: String) -> (text: String, files: [String]) {
        let lines = content.components(separatedBy: "\n")
        guard let i = lines.firstIndex(where: { $0.hasPrefix("[Attached: ") && $0.hasSuffix("]") }) else { return (content, []) }
        // The label always follows what was typed by a blank line (or starts the message).
        guard i == 0 || lines[i - 1].isEmpty else { return (content, []) }
        let inner = lines[i].dropFirst("[Attached: ".count).dropLast()
        let files = inner.components(separatedBy: ", ").filter { !$0.isEmpty }
        let typed = lines[..<i].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        return (typed, files)
    }

    /// A short title for a new chat: what you typed, else the first file's name.
    static func title(typed: String, attachments: [ChatAttachment]) -> String {
        let t = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        if !t.isEmpty { return String(t.prefix(60)) }
        return String((attachments.first?.name ?? "New chat").prefix(60))
    }
}
