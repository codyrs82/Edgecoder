import SwiftUI

/// The side drawer's content: a heading, a "New" button, search, and the source's rows in
/// sections. Works with any DrawerDataSource (local chats, code sessions).
struct ConversationSidebar<Source: DrawerDataSource, Footer: View>: View {
    @ObservedObject var source: Source
    let onSelect: (String) -> Void
    let onNew: () -> Void
    @ViewBuilder var footer: () -> Footer

    @State private var searchQuery = ""
    /// Sections folded shut with their chevron (by section id).
    @State private var collapsed: Set<String> = []
    @AccessibilityFocusState private var headingFocused: Bool

    var body: some View {
        let sections = source.sections(matching: searchQuery)
        let hasAnything = !source.sections(matching: "").isEmpty

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Text(source.title)
                    .font(.title2.weight(.bold))
                    .foregroundColor(Theme.textPrimary)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityFocused($headingFocused)
                Spacer(minLength: 0)
                if let newLabel = source.newLabel {
                    RoundIconButton(systemName: "square.and.pencil", label: newLabel, size: 44, prominent: true, action: onNew)
                        .accessibilityIdentifier("drawerNew")
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 10)

            if hasAnything {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .font(.caption)
                        .foregroundColor(Theme.textMuted)
                        .accessibilityHidden(true)
                    TextField(source.searchPrompt, text: $searchQuery)
                        .font(.subheadline)
                        .foregroundColor(Theme.textPrimary)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.search)
                    if !searchQuery.isEmpty {
                        Button { searchQuery = "" } label: {
                            Image(systemName: "xmark.circle.fill").foregroundColor(Theme.textMuted)
                        }
                        .accessibilityLabel("Clear search")
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(Theme.bgElevated, in: Capsule())
                .padding(.horizontal, 16)
                .padding(.top, 12)
            }

            if !hasAnything {
                emptyView(title: source.emptyTitle, message: source.emptyMessage)
            } else if sections.isEmpty {
                emptyView(title: "No results for \u{201C}\(searchQuery)\u{201D}", message: nil)
            } else {
                List {
                    ForEach(sections) { section in
                        let isCollapsed = collapsed.contains(section.id) && searchQuery.isEmpty
                        Section {
                            if !isCollapsed {
                                ForEach(section.rows) { row in
                                    rowView(row)
                                }
                            }
                        } header: {
                            Button {
                                if collapsed.contains(section.id) { collapsed.remove(section.id) } else { collapsed.insert(section.id) }
                            } label: {
                                HStack {
                                    Text(section.title)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundColor(Theme.textMuted)
                                        .textCase(nil)
                                    Spacer()
                                    Image(systemName: "chevron.up")
                                        .font(.caption.weight(.semibold))
                                        .foregroundColor(Theme.textMuted)
                                        .rotationEffect(.degrees(isCollapsed ? 180 : 0))
                                        .accessibilityHidden(true)
                                }
                                .frame(minHeight: 32)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(section.title)
                            .accessibilityValue(isCollapsed ? "Collapsed" : "Expanded")
                            .accessibilityHint(isCollapsed ? "Shows these chats" : "Hides these chats")
                        }
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .scrollDismissesKeyboard(.immediately)
            }

            footer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(Theme.bgBase)
        .onAppear {
            source.reload()
            if UIAccessibility.isVoiceOverRunning { headingFocused = true }
        }
    }

    private func emptyView(title: String, message: String?) -> some View {
        VStack(spacing: 8) {
            Spacer(minLength: 24)
            Text(title)
                .font(.subheadline.weight(.medium))
                .foregroundColor(Theme.textSecondary)
            if let message {
                Text(message)
                    .font(.footnote)
                    .foregroundColor(Theme.textMuted)
            }
            Spacer(minLength: 24)
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 24)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private func rowView(_ row: DrawerRow) -> some View {
        let isActive = row.id == source.selectedId
        let button = Button {
            onSelect(row.id)
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                if let icon = row.icon {
                    Image(systemName: icon)
                        .font(.body)
                        .foregroundColor(Theme.textSecondary)
                        .frame(width: 22)
                        .accessibilityLabel(icon == "cloud" ? "Cloud" : "Your computer")
                }
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(row.title)
                            .font(.body)
                            .foregroundColor(Theme.textPrimary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Spacer(minLength: 8)
                        if let date = row.date {
                            Text(Self.relativeTime(date))
                                .font(.caption2)
                                .foregroundColor(Theme.textMuted)
                        }
                    }
                    if let subtitle = row.subtitle {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundColor(Theme.textSecondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
            }
            .padding(.vertical, 6)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isActive ? .isSelected : [])
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 2, leading: 24, bottom: 2, trailing: 20))
        // The open row: a rounded filled highlight.
        .listRowBackground(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(isActive ? Theme.bgElevated : Color.clear)
                .padding(.horizontal, 10)
        )

        if source.canDelete {
            button.swipeActions(edge: .trailing) {
                Button(role: .destructive) {
                    source.delete(id: row.id)
                } label: {
                    Label("Delete", systemImage: "trash")
                }
            }
        } else {
            button
        }
    }

    static func relativeTime(_ date: Date, now: Date = Date()) -> String {
        let seconds = Int(now.timeIntervalSince(date))
        let minutes = seconds / 60
        let hours = minutes / 60
        let days = hours / 24
        if seconds < 60 { return "Just now" }
        if minutes < 60 { return "\(minutes)m ago" }
        if hours < 24 { return "\(hours)h ago" }
        if days == 1 { return "Yesterday" }
        if days < 7 { return "\(days)d ago" }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }
}
