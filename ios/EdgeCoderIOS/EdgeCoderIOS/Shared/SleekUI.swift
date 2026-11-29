import SwiftUI

// Shared pieces for Chat, Code and Bits: a floating composer pill, a floating title pill, round
// icon buttons, quiet chips, collapsed tool activity and inbox rows. Built on Theme tokens only, so
// light mode follows; every icon-only control carries an accessibility label and a 44 pt target.

/// Links to the documentation, where long explanations live (the app keeps to one short line).
enum DocsLink {
    static let chat = URL(string: "https://docs.edgecoder.io/guide/web-chat")!
    static let bits = URL(string: "https://docs.edgecoder.io/guide/bots")!
    static let iosApp = URL(string: "https://docs.edgecoder.io/guide/ios-app")!
}

// MARK: - Round icon button

/// The look of a round, slightly raised control (also used as a Menu label).
struct RoundIconLabel: View {
    let systemName: String
    var size: CGFloat = 44
    /// Filled with the accent (the main action on a screen, e.g. send or new).
    var prominent = false
    var dimmed = false

    var body: some View {
        Image(systemName: systemName)
            .font(.system(size: size * 0.4, weight: .semibold))
            .foregroundColor(prominent ? Theme.onAccent : Theme.textPrimary)
            .frame(width: size, height: size)
            .background(
                Circle().fill(prominent ? Theme.accent : Theme.bgElevated)
            )
            .overlay(Circle().stroke(prominent ? Color.clear : Theme.borderStrong, lineWidth: 0.5))
            .opacity(dimmed ? 0.45 : 1)
            .shadow(color: .black.opacity(prominent ? 0 : 0.18), radius: 6, y: 2)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Circle())
    }
}

/// A round, slightly raised icon button (menu, new, search, more).
struct RoundIconButton: View {
    let systemName: String
    /// Read by VoiceOver; the button has no visible text.
    let label: String
    var size: CGFloat = 44
    var prominent = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            RoundIconLabel(systemName: systemName, size: size, prominent: prominent)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

// MARK: - Floating title pill

/// The conversation, session or bit title in a small centred glass pill, with an optional second line.
struct FloatingTitlePill<Leading: View>: View {
    let title: String
    var subtitle: String?
    @ViewBuilder var leading: () -> Leading

    var body: some View {
        HStack(spacing: 8) {
            leading()
            VStack(spacing: 0) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(Theme.textPrimary)
                    .lineLimit(1)
                if let subtitle, !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.caption)
                        .foregroundColor(Theme.textSecondary)
                        .lineLimit(1)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, subtitle?.isEmpty == false ? 5 : 8)
        .background(.ultraThinMaterial, in: Capsule())
        .overlay(Capsule().stroke(Theme.border, lineWidth: 0.5))
        .frame(maxWidth: 280)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

extension FloatingTitlePill where Leading == EmptyView {
    init(title: String, subtitle: String? = nil) {
        self.init(title: title, subtitle: subtitle) { EmptyView() }
    }
}

// MARK: - Composer pill

/// One fully rounded, raised message box: an optional "+" menu on the left, the text, and a round
/// accent send button on the right (dimmed until there is something to send).
struct ComposerPill<PlusMenu: View>: View {
    @Binding var text: String
    let placeholder: String
    var focused: FocusState<Bool>.Binding
    var canSend: Bool
    var sendLabel = "Send message"
    let onSend: () -> Void
    /// Items for the "+" menu (attachments, tools, options); nil hides the button.
    var plusMenu: (() -> PlusMenu)?

    var body: some View {
        HStack(alignment: .bottom, spacing: 6) {
            if let plusMenu {
                Menu {
                    plusMenu()
                } label: {
                    RoundIconLabel(systemName: "plus", size: 40)
                }
                .accessibilityLabel("More options")
                .accessibilityIdentifier("composerPlus")
            }
            TextField(placeholder, text: $text, axis: .vertical)
                .focused(focused)
                .textFieldStyle(.plain)
                .font(.body)
                .foregroundColor(Theme.textPrimary)
                .lineLimit(1...6)
                .padding(.leading, plusMenu == nil ? 12 : 2)
                .padding(.vertical, 12)
                .onSubmit { if canSend { onSend() } }
            Button(action: onSend) {
                RoundIconLabel(systemName: "arrow.up", size: 40, prominent: true, dimmed: !canSend)
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .accessibilityLabel(sendLabel)
            .accessibilityIdentifier("composerSend")
        }
        .padding(.horizontal, 2)
        .padding(.vertical, 2)
        .frame(minHeight: 56)
        .background(
            RoundedRectangle(cornerRadius: 28, style: .continuous).fill(Theme.bgElevated)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 28, style: .continuous).stroke(Theme.borderStrong, lineWidth: 0.5)
        )
        .shadow(color: .black.opacity(0.22), radius: 12, y: 4)
    }
}

extension ComposerPill where PlusMenu == EmptyView {
    init(text: Binding<String>, placeholder: String, focused: FocusState<Bool>.Binding, canSend: Bool,
         sendLabel: String = "Send message", onSend: @escaping () -> Void) {
        self.init(text: text, placeholder: placeholder, focused: focused, canSend: canSend, sendLabel: sendLabel, onSend: onSend, plusMenu: nil)
    }
}

/// Fades the content out under the floating composer instead of a hard bar.
struct ComposerBackdrop: View {
    var body: some View {
        LinearGradient(
            colors: [Theme.bgBase.opacity(0), Theme.bgBase.opacity(0.92), Theme.bgBase],
            startPoint: .top, endPoint: .bottom
        )
        .ignoresSafeArea()
    }
}

// MARK: - Chips

/// A small, quiet chip (model, web, diff, PR summaries).
struct QuietChip<Content: View>: View {
    var filled = true
    @ViewBuilder var content: () -> Content

    var body: some View {
        HStack(spacing: 5) { content() }
            .font(.caption.weight(.medium))
            .foregroundColor(Theme.textSecondary)
            .padding(.horizontal, filled ? 12 : 4)
            .padding(.vertical, filled ? 7 : 4)
            .background(filled ? AnyShapeStyle(Theme.bgElevated) : AnyShapeStyle(Color.clear), in: Capsule())
            .overlay(Capsule().stroke(filled ? Theme.border : Color.clear, lineWidth: 0.5))
            .frame(minHeight: 32)
            .contentShape(Capsule())
    }
}

// MARK: - Tool activity

/// Tool calls collapsed to one muted line ("Ran 2 commands ›") that expands on tap.
struct ToolActivityLine<Detail: View>: View {
    let summary: String
    var systemImage = "wrench.and.screwdriver"
    @State var expanded = false
    @ViewBuilder var detail: () -> Detail
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) { expanded.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: systemImage)
                        .font(.footnote)
                        .accessibilityHidden(true)
                    Text(summary)
                        .font(.subheadline)
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                        .accessibilityHidden(true)
                }
                .foregroundColor(Theme.textMuted)
                .frame(minHeight: 32)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(expanded ? "Expanded" : "Collapsed")
            .accessibilityHint(expanded ? "Hides the steps" : "Shows the steps")
            if expanded {
                detail()
                    .padding(.leading, 26)
            }
        }
    }

    /// "Ran 2 commands" when every step is a shell command, else "Used 3 tools".
    static func summary(tools: [String]) -> String {
        let n = tools.count
        if n > 0 && tools.allSatisfy({ $0 == "run_shell" || $0 == "shell" || $0 == "bash" }) {
            return "Ran \(n) command\(n == 1 ? "" : "s")"
        }
        let names = Array(NSOrderedSet(array: tools)).compactMap { $0 as? String }
        if names.count == 1 { return "Used \(names[0])\(n > 1 ? " \u{00D7}\(n)" : "")" }
        return "Used \(n) tool\(n == 1 ? "" : "s")"
    }
}

// MARK: - Inbox row

/// A messaging-inbox row: a large round avatar, "name · role", a one-line preview and a time.
struct InboxRow<Avatar: View>: View {
    let title: String
    var detail: String?
    var preview: String?
    var previewColor: Color = Theme.textSecondary
    var time: String?
    /// A short accent note on the right ("2 to approve").
    var badge: String?
    @ViewBuilder var avatar: () -> Avatar

    var body: some View {
        HStack(alignment: .center, spacing: 14) {
            avatar()
                .frame(width: 52, height: 52)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    (Text(title).foregroundColor(Theme.textPrimary)
                     + Text(detail.map { " \u{00B7} \($0)" } ?? "").foregroundColor(Theme.textSecondary))
                        .font(.body.weight(.medium))
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 4)
                    if let time {
                        Text(time)
                            .font(.footnote)
                            .foregroundColor(Theme.textMuted)
                            .layoutPriority(1)
                    }
                }
                HStack(spacing: 8) {
                    if let preview {
                        Text(preview)
                            .font(.subheadline)
                            .foregroundColor(previewColor)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    Spacer(minLength: 0)
                    if let badge {
                        Text(badge)
                            .font(.caption.weight(.semibold))
                            .foregroundColor(Theme.accent)
                            .layoutPriority(1)
                    }
                }
            }
        }
        .padding(.vertical, 8)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    /// "2:52 PM" today, "Yesterday", a weekday this week, else "Nov 12".
    static func timeLabel(_ date: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
        if calendar.isDate(date, inSameDayAs: now) { return date.formatted(date: .omitted, time: .shortened) }
        if calendar.isDateInYesterday(date) { return "Yesterday" }
        if let days = calendar.dateComponents([.day], from: date, to: now).day, days < 7 {
            return date.formatted(.dateTime.weekday(.wide))
        }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }
}

/// A round avatar with an initial on a colour (used when there is no picture).
struct InitialAvatar: View {
    let name: String
    var color: Color = Theme.accent

    var body: some View {
        Circle()
            .fill(color)
            .overlay(
                Text(String(name.trimmingCharacters(in: .whitespaces).prefix(1)).uppercased())
                    .font(.title3.weight(.bold))
                    .foregroundColor(.white)
            )
    }
}
