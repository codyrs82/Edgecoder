import SwiftUI

struct MessageBubble: View {
    let message: ChatMessage
    var streaming: Bool = false
    var progress: StreamProgress?
    /// The portal's "Thinking..." note while nothing has arrived yet.
    var statusText: String = ""
    /// Buy cSats under an out-of-cSats reply (nil where the App Store rules do not allow it).
    var buyAction: (() -> Void)?
    var retryAction: (() -> Void)?
    /// "Signed in as you@example.com · 12 cSats" under an out-of-cSats reply.
    var signedInLine: String?

    @State private var verb = StreamProgress.randomVerb()
    @State private var pulseOpacity: Double = 1.0

    @State private var copied = false

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            if message.role == .user {
                Spacer(minLength: 56)
            }

            VStack(alignment: message.role == .user ? .trailing : .leading, spacing: 6) {
                // Content
                if message.role == .assistant {
                    if let events = message.toolEvents, !streaming {
                        let steps = SyncToolEvent.steps(events)
                        if !steps.isEmpty { toolActivity(steps) }
                    }
                    if !message.content.isEmpty { assistantContent }
                    if message.inProgress == true, !streaming { stillRunningNote }
                    if let f = message.failure { failureView(f) }
                    if message.cutShort == true { cutShortView }
                    if let sources = message.webSources, !sources.isEmpty, !streaming { sourcesView(sources) }
                    if let webFooter = message.webFooter, !streaming {
                        Text(webFooter)
                            .font(.caption2)
                            .foregroundColor(Theme.textMuted)
                            .accessibilityLabel("Web: \(webFooter)")
                    }
                    if let footer = message.footer, !streaming {
                        Text(footer)
                            .font(.caption2)
                            .foregroundColor(Theme.textMuted)
                            .accessibilityLabel("Ran on: \(footer)")
                    }
                    if let note = message.webNote, !streaming {
                        Text(note)
                            .font(.caption2)
                            .foregroundColor(Theme.textMuted)
                    }
                    if !streaming && !message.content.isEmpty { actionRow }
                } else {
                    // Attached files show as chips, not their text (ChatAttachmentFormat).
                    let shown: (text: String, files: [String]) = message.role == .user ? ChatAttachmentFormat.split(message.content) : (message.content, [])
                    if !shown.text.isEmpty {
                        Text(shown.text)
                            .font(.body)
                            .lineSpacing(3)
                            .foregroundColor(Theme.textPrimary)
                            .textSelection(.enabled)
                    }
                    if !shown.files.isEmpty {
                        SentAttachmentChips(names: shown.files)
                    }
                }

                // Streaming progress indicator
                if streaming {
                    streamingProgressView
                }
            }
            // Replies sit on the background (no bubble); your messages and notes get a soft bubble.
            .padding(.horizontal, message.role == .assistant ? 0 : 16)
            .padding(.vertical, message.role == .assistant ? 4 : 11)
            .background(bubbleBackground)
            .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))

            if message.role == .assistant {
                Spacer(minLength: 0)
            }
        }
        .frame(maxWidth: 720, alignment: message.role == .user ? .trailing : .leading)
        .frame(maxWidth: .infinity, alignment: message.role == .user ? .trailing : .leading)
        .padding(.horizontal, 20)
        .padding(.vertical, message.role == .assistant ? 8 : 6)
    }

    // MARK: - Synced from the desktop

    /// The reply's tool calls, collapsed to one line ("Ran 2 commands ›").
    private func toolActivity(_ steps: [ToolActivityStep]) -> some View {
        ToolActivityLine(summary: ToolActivityLine<EmptyView>.summary(tools: steps.map(\.tool))) {
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                    Text(step.detail.isEmpty ? step.tool : "\(step.tool) \u{00B7} \(step.detail)")
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundColor(step.failed ? Theme.red : Theme.textMuted)
                        .lineLimit(2)
                }
            }
        }
    }

    /// Saved while its turn was still running on the desktop.
    private var stillRunningNote: some View {
        HStack(spacing: 6) {
            Image(systemName: "laptopcomputer")
                .font(.caption2)
                .accessibilityHidden(true)
            Text("Still running on your computer")
                .font(.caption2)
        }
        .foregroundColor(Theme.textMuted)
        .accessibilityElement(children: .combine)
    }

    // MARK: - Actions under a reply

    /// Copy (and Retry when the reply can be asked again), as muted icons.
    private var actionRow: some View {
        HStack(spacing: 4) {
            Button {
                UIPasteboard.general.string = message.content
                copied = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
            } label: {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.subheadline)
                    .foregroundColor(Theme.textMuted)
                    .frame(width: 36, height: 36)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copied ? "Copied" : "Copy reply")
            if let retryAction, message.failure == nil, message.cutShort != true {
                Button(action: retryAction) {
                    Image(systemName: "arrow.clockwise")
                        .font(.subheadline)
                        .foregroundColor(Theme.textMuted)
                        .frame(width: 36, height: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Retry")
            }
        }
        .padding(.leading, -8)
    }

    // MARK: - Streaming Progress

    private var streamingProgressView: some View {
        HStack(spacing: 6) {
            // Pulsing dot
            Circle()
                .fill(Theme.accent)
                .frame(width: 6, height: 6)
                .opacity(pulseOpacity)
                .onAppear {
                    withAnimation(.easeInOut(duration: 0.8).repeatForever(autoreverses: true)) {
                        pulseOpacity = 0.3
                    }
                }

            // Verb (or the portal's note, e.g. "Answering with EdgeCoder's own model (free, slower)...")
            Text(statusText.isEmpty ? "\(verb)…" : statusText)
                .font(.caption)
                .foregroundColor(Theme.textMuted)

            if let p = progress {
                // Elapsed time
                let seconds = p.elapsedMs / 1000
                Text("(\(seconds)s")
                    .font(.caption)
                    .foregroundColor(Theme.textMuted)

                // Token count
                Text("· \u{2191} \(p.tokenCount) tokens")
                    .font(.caption)
                    .foregroundColor(Theme.textMuted)

                // Route info
                if !p.routeLabel.isEmpty {
                    Text("·")
                        .font(.caption)
                        .foregroundColor(Theme.textMuted)
                    Image(systemName: p.routeIcon)
                        .font(.caption2)
                        .foregroundColor(Theme.textMuted)
                    Text("\(p.routeLabel))")
                        .font(.caption)
                        .foregroundColor(Theme.textMuted)
                }  else {
                    Text(")")
                        .font(.caption)
                        .foregroundColor(Theme.textMuted)
                }

                if let webLine = p.webLine, !webLine.isEmpty {
                    Text("· \(webLine)")
                        .font(.caption)
                        .foregroundColor(Theme.textMuted)
                }

                if let credits = p.creditsSpent {
                    Text("· \(String(format: "%.1f", credits)) cr")
                        .font(.caption)
                        .foregroundColor(Theme.accent)
                }
            }
        }
        .padding(.top, 4)
    }

    // MARK: - Web sources (src/portal/pages/web-toggle.ts renderWebSources)

    private func sourcesView(_ sources: [PortalWebSource]) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text("SOURCES")
                .font(.caption2.weight(.bold))
                .foregroundColor(Theme.textMuted)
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
        .padding(.top, 6)
    }

    // MARK: - Failure (src/portal/pages/chat.ts showChatFailure)

    private func failureView(_ f: ChatFailureInfo) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(f.headline, systemImage: f.offersBuy ? "bolt.slash" : "exclamationmark.triangle")
                .font(.subheadline.weight(.semibold))
                .foregroundColor(Theme.red)
            if !f.detail.isEmpty {
                Text(f.detail).font(.caption).foregroundColor(Theme.textSecondary)
            }
            if f.offersBuy, let who = signedInLine {
                Text(who).font(.caption).foregroundColor(Theme.textSecondary)
            }
            HStack(spacing: 8) {
                if f.offersBuy, let buyAction {
                    Button("Buy cSats on edgecoder.io", action: buyAction)
                        .buttonStyle(.borderedProminent).tint(Theme.accent).foregroundColor(Theme.onAccent)
                        .font(.caption.weight(.semibold))
                }
                if let retryAction {
                    Button("Retry", action: retryAction)
                        .buttonStyle(.bordered).tint(Theme.textPrimary)
                        .font(.caption.weight(.semibold))
                }
            }
        }
        .accessibilityElement(children: .contain)
    }

    private var cutShortView: some View {
        HStack(spacing: 6) {
            Text("Reply may be cut short").font(.caption).foregroundColor(Theme.textMuted)
            if let retryAction {
                Text("\u{00B7}").font(.caption).foregroundColor(Theme.textMuted)
                Button("Retry", action: retryAction).font(.caption)
            }
        }
    }

    // MARK: - Assistant content with code blocks

    @ViewBuilder
    private var assistantContent: some View {
        let segments = parseContent(message.content)
        VStack(alignment: .leading, spacing: 12) {
            ForEach(segments.indices, id: \.self) { i in
                switch segments[i] {
                case .text(let text):
                    Text(text)
                        .font(.body)
                        .lineSpacing(5)
                        .foregroundColor(Theme.textPrimary)
                        .textSelection(.enabled)
                case .code(let code, let lang):
                    codeBlock(code: code, language: lang)
                }
            }
        }
    }

    private func codeBlock(code: String, language: String) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            // Header
            HStack {
                Text(language.isEmpty ? "code" : language)
                    .font(.caption2)
                    .foregroundColor(Theme.textMuted)
                Spacer()
                Button {
                    UIPasteboard.general.string = code
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "doc.on.doc")
                            .font(.caption2)
                        Text("Copy")
                            .font(.caption2)
                    }
                    .foregroundColor(Theme.textSecondary)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Theme.bgDeep)

            // Code
            ScrollView(.horizontal, showsIndicators: false) {
                Text(code)
                    .font(.system(.caption, design: .monospaced))
                    .foregroundColor(Theme.textPrimary)
                    .padding(10)
            }
            .background(Theme.bgInput)
        }
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(Theme.border, lineWidth: 0.5)
        )
    }

    private var bubbleBackground: Color {
        switch message.role {
        case .user:
            return Theme.bgElevated
        case .assistant:
            return .clear
        case .system:
            return Theme.bgElevated
        }
    }

    // MARK: - Content Parsing

    private enum ContentSegment {
        case text(String)
        case code(String, String) // code, language
    }

    private func parseContent(_ content: String) -> [ContentSegment] {
        var segments: [ContentSegment] = []
        let pattern = "```(\\w*)\\n([\\s\\S]*?)```"
        guard let regex = try? NSRegularExpression(pattern: pattern) else {
            return [.text(content)]
        }

        let nsContent = content as NSString
        let matches = regex.matches(in: content, range: NSRange(location: 0, length: nsContent.length))

        if matches.isEmpty {
            return [.text(content)]
        }

        var lastEnd = 0
        for match in matches {
            let matchRange = match.range
            if matchRange.location > lastEnd {
                let textBefore = nsContent.substring(with: NSRange(location: lastEnd, length: matchRange.location - lastEnd))
                let trimmed = textBefore.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    segments.append(.text(trimmed))
                }
            }
            let lang = match.numberOfRanges > 1 ? nsContent.substring(with: match.range(at: 1)) : ""
            let code = match.numberOfRanges > 2 ? nsContent.substring(with: match.range(at: 2)).trimmingCharacters(in: .newlines) : ""
            segments.append(.code(code, lang))
            lastEnd = matchRange.location + matchRange.length
        }

        if lastEnd < nsContent.length {
            let remaining = nsContent.substring(from: lastEnd).trimmingCharacters(in: .whitespacesAndNewlines)
            if !remaining.isEmpty {
                segments.append(.text(remaining))
            }
        }

        return segments
    }
}
