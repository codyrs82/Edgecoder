import Foundation

/// The "(Files used so far …)" note a run appends to its line. No list shows it: not a bit's line,
/// nor a Code session's title or line. The portal strips it too; this keeps an older portal's or a
/// cached line clean.
enum FilesNote {
    /// The text before the note, trimmed.
    static func strip(_ text: String) -> String {
        guard let r = text.range(of: "Files used so far", options: .caseInsensitive) else {
            return text.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        var head = text[..<r.lowerBound]
        while let last = head.last, last.isWhitespace { head = head.dropLast() }
        if head.last == "(" { head = head.dropLast() }
        return head.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// `strip`, nil when nothing is left.
    static func clean(_ text: String?) -> String? {
        guard let text else { return nil }
        let s = strip(text)
        return s.isEmpty ? nil : s
    }

    /// A Code session's title without the note; "Untitled session" when nothing is left.
    static func sessionTitle(_ text: String?) -> String {
        clean(text) ?? "Untitled session"
    }
}
