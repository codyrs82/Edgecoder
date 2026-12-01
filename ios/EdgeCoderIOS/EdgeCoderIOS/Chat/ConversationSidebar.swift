import SwiftUI

/// The side drawer's content, top to bottom: a heading with a search button, the Chat | Code
/// switch, Bits (with +), the source's rows grouped by day (each group folds shut), "Archived
/// chats", and a bottom bar with the account row and, where the screen has no other one, a round
/// "New" button: the same sidebar as the web's and the Mac's. No settings pages here (they are in
/// Settings, from the account row). The other tabs are in the tab bar, so the drawer doesn't repeat
/// them. Works with any DrawerDataSource (chats, code sessions).
struct ConversationSidebar<Source: DrawerDataSource, Footer: View>: View {
    @ObservedObject var source: Source
    /// The Chat | Code switch under the heading; nil leaves it out.
    var mode: Binding<WorkspaceMode>? = nil
    /// The round "New" button in the bottom bar. Off where the screen already has one (the iPad's
    /// top bar beside the sidebar), so there is one New button per screen.
    var showsNewButton = true
    /// Shown as a small close button beside the heading (the overlay drawer); nil hides it.
    var onClose: (() -> Void)? = nil
    /// Rows above the source's (the Bits section); left out while searching.
    var accessory: AnyView? = nil
    let onSelect: (String) -> Void
    let onNew: () -> Void
    @ViewBuilder var footer: () -> Footer

    @State private var searchQuery = ""
    /// The search field is out (the magnifying glass was tapped).
    @State private var searching = false
    @FocusState private var searchFocused: Bool
    /// Sections folded shut with their chevron (by section id).
    @State private var collapsed: Set<String> = []
    /// The row being renamed, and the name being typed.
    @State private var renamingId: String?
    @State private var renameText = ""
    @AccessibilityFocusState private var headingFocused: Bool

    /// One grid for every row: text starts 20 pt in, icons sit in a fixed column.
    private let gutter: CGFloat = 20
    @ScaledMetric(relativeTo: .body) private var iconColumn: CGFloat = 30
    @ScaledMetric(relativeTo: .body) private var newButtonSize: CGFloat = 52

    var body: some View {
        let sections = source.sections(matching: searchQuery)
        let hasAnything = !source.sections(matching: "").isEmpty

        VStack(alignment: .leading, spacing: 0) {
            header
            if searching {
                searchField
            } else if let mode {
                modeSwitch(mode)
            }

            List {
                if source.showingArchived {
                    archiveToggle("Back to chats", systemImage: "chevron.left", on: false)
                } else if let accessory, searchQuery.isEmpty {
                    accessory
                }
                if !hasAnything {
                    emptyView(title: source.emptyTitle, message: source.emptyMessage)
                } else if sections.isEmpty {
                    emptyView(title: "No results for \u{201C}\(searchQuery)\u{201D}", message: nil)
                } else {
                    ForEach(sections) { section in
                        let isCollapsed = collapsed.contains(section.id) && searchQuery.isEmpty
                        sectionHeader(section, isCollapsed: isCollapsed)
                        if !isCollapsed {
                            ForEach(section.rows) { row in
                                rowView(row)
                            }
                        }
                    }
                }
                if source.canArchive && !source.showingArchived && searchQuery.isEmpty {
                    // The web's and the Mac's "Archived chats", always at the end of the list.
                    archiveToggle("Archived chats", systemImage: "archivebox", on: true)
                }
            }
            .listStyle(.plain)
            .refreshable { await source.refresh() }
            .environment(\.defaultMinListRowHeight, 0)
            .scrollContentBackground(.hidden)
            .scrollDismissesKeyboard(.immediately)
            .contentMargins(.bottom, 12, for: .scrollContent)

            bottomBar
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(Theme.bgBase)
        .alert("Rename chat", isPresented: Binding(get: { renamingId != nil }, set: { if !$0 { renamingId = nil } })) {
            TextField("Name", text: $renameText)
            Button("Cancel", role: .cancel) { renamingId = nil }
            Button("Rename") {
                if let id = renamingId { source.rename(id: id, title: renameText) }
                renamingId = nil
            }
        }
        .onAppear {
            source.reload()
            if UIAccessibility.isVoiceOverRunning { headingFocused = true }
        }
    }

    // MARK: - Header

    private var header: some View {
        HStack(alignment: .center, spacing: 12) {
            Text(source.title)
                .font(.title2.weight(.bold))
                .foregroundColor(Theme.textPrimary)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
                .accessibilityAddTraits(.isHeader)
                .accessibilityFocused($headingFocused)
            Spacer(minLength: 0)
            if !searching && !source.sections(matching: "").isEmpty {
                Button(action: openSearch) {
                    Image(systemName: "magnifyingglass")
                        .font(.body.weight(.semibold))
                        .foregroundColor(Theme.textSecondary)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(source.searchPrompt)
                .accessibilityIdentifier("drawerSearch")
            }
            if let onClose {
                Button(action: onClose) {
                    Image(systemName: "xmark")
                        .font(.footnote.weight(.semibold))
                        .foregroundColor(Theme.textSecondary)
                        .frame(width: 32, height: 32)
                        .background(Circle().fill(Theme.bgElevated))
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close \(source.title)")
                .accessibilityIdentifier("drawerClose")
            }
        }
        .padding(.leading, gutter)
        .padding(.trailing, onClose == nil ? gutter : gutter - 6)
        .frame(minHeight: 52)
        .padding(.top, 4)
    }

    // MARK: - Chat | Code

    private func modeSwitch(_ mode: Binding<WorkspaceMode>) -> some View {
        Picker("Mode", selection: mode) {
            ForEach(WorkspaceMode.allCases) { m in
                Text(m.label).tag(m)
            }
        }
        .pickerStyle(.segmented)
        .accessibilityIdentifier("drawerModeSwitch")
        .padding(.horizontal, gutter - 4)
        .padding(.top, 2)
        .padding(.bottom, 6)
    }

    // MARK: - Search

    private func openSearch() {
        searching = true
        // After the field is on screen, so the keyboard comes up with it.
        DispatchQueue.main.async { searchFocused = true }
    }

    /// Cancel: the field goes back to the magnifying glass and every row shows again.
    private func closeSearch() {
        searchQuery = ""
        searchFocused = false
        searching = false
    }

    private var searchField: some View {
        HStack(spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.subheadline)
                    .foregroundColor(Theme.textMuted)
                    .accessibilityHidden(true)
                TextField(source.searchPrompt, text: $searchQuery)
                    .font(.body)
                    .foregroundColor(Theme.textPrimary)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .focused($searchFocused)
                    .accessibilityIdentifier("drawerSearchField")
                if !searchQuery.isEmpty {
                    Button { searchQuery = "" } label: {
                        Image(systemName: "xmark.circle.fill").foregroundColor(Theme.textMuted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear search")
                }
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 42)
            .background(Theme.bgElevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            Button("Cancel", action: closeSearch)
                .font(.body)
                .foregroundColor(Theme.accent)
                .accessibilityIdentifier("drawerSearchCancel")
        }
        .padding(.horizontal, gutter - 4)
        .padding(.top, 2)
        .padding(.bottom, 6)
        // Cleared and left: back to the icon.
        .onChange(of: searchFocused) { _, focused in
            if !focused && searchQuery.isEmpty { closeSearch() }
        }
    }

    // MARK: - Sections

    private func sectionHeader(_ section: DrawerSection, isCollapsed: Bool) -> some View {
        Button {
            if collapsed.contains(section.id) { collapsed.remove(section.id) } else { collapsed.insert(section.id) }
        } label: {
            HStack(spacing: 6) {
                Text(section.title)
                    .font(.footnote.weight(.semibold))
                    .foregroundColor(Theme.textMuted)
                Spacer(minLength: 0)
                Image(systemName: "chevron.down")
                    .font(.caption2.weight(.bold))
                    .foregroundColor(Theme.textMuted)
                    .rotationEffect(.degrees(isCollapsed ? -90 : 0))
                    .accessibilityHidden(true)
            }
            .frame(minHeight: 36)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(section.title)
        .accessibilityAddTraits(.isHeader)
        .accessibilityValue(isCollapsed ? "Collapsed" : "Expanded")
        .accessibilityHint(isCollapsed ? "Shows this group" : "Hides this group")
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 14, leading: gutter, bottom: 2, trailing: gutter))
    }

    private func emptyView(title: String, message: String?) -> some View {
        VStack(spacing: 6) {
            Text(title)
                .font(.subheadline.weight(.medium))
                .foregroundColor(Theme.textSecondary)
            if let message {
                Text(message)
                    .font(.footnote)
                    .foregroundColor(Theme.textMuted)
            }
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 32)
        .accessibilityElement(children: .combine)
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 0, leading: gutter, bottom: 0, trailing: gutter))
    }

    @ViewBuilder
    private func rowView(_ row: DrawerRow) -> some View {
        let isActive = row.id == source.selectedId
        let button = Button {
            onSelect(row.id)
        } label: {
            HStack(alignment: .center, spacing: 14) {
                if let icon = row.icon {
                    Image(systemName: icon)
                        .font(.body)
                        .foregroundColor(Theme.textSecondary)
                        .frame(width: iconColumn)
                        .accessibilityLabel(icon == "cloud" ? "Cloud" : "Your computer")
                }
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(row.title)
                            .font(.body.weight(.medium))
                            .foregroundColor(Theme.textPrimary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        if let marker = row.marker {
                            Image(systemName: marker)
                                .font(.caption)
                                .foregroundColor(Theme.textMuted)
                                .accessibilityLabel(row.markerLabel ?? "")
                        }
                    }
                    if let subtitle = row.subtitle {
                        Text(subtitle)
                            .font(.subheadline)
                            .foregroundColor(Theme.textMuted)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.vertical, 9)
            .frame(minHeight: 56)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityValue(row.date.map { Self.relativeTime($0) } ?? "")
        .accessibilityAddTraits(isActive ? .isSelected : [])
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 0, leading: gutter, bottom: 0, trailing: gutter))
        // The open row: a rounded filled highlight inside the same margins.
        .listRowBackground(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(isActive ? Theme.bgElevated : Color.clear)
                .padding(.horizontal, 8)
        )

        if source.canDelete {
            let archived = source.isArchived(id: row.id)
            button
                .swipeActions(edge: .trailing) {
                    Button(role: .destructive) {
                        source.delete(id: row.id)
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                    if source.canArchive {
                        Button {
                            source.archive(id: row.id, archived: !archived)
                        } label: {
                            Label(archived ? "Restore" : "Archive", systemImage: archived ? "tray.and.arrow.up" : "archivebox")
                        }
                        .tint(Theme.accentSecondary)
                    }
                }
                // Rename, Archive and Delete act on the one chat everywhere (the web's and the Mac's menu).
                .contextMenu {
                    if source.canRename {
                        Button {
                            renameText = row.title
                            renamingId = row.id
                        } label: { Label("Rename", systemImage: "pencil") }
                    }
                    if source.canArchive {
                        Button {
                            source.archive(id: row.id, archived: !archived)
                        } label: { Label(archived ? "Restore" : "Archive", systemImage: archived ? "tray.and.arrow.up" : "archivebox") }
                    }
                    Button(role: .destructive) {
                        source.delete(id: row.id)
                    } label: { Label("Delete", systemImage: "trash") }
                }
        } else {
            button
        }
    }

    /// "Archived chats" at the end of the list, and "Back to chats" at the top of the archived list.
    private func archiveToggle(_ title: String, systemImage: String, on: Bool) -> some View {
        Button {
            source.setShowingArchived(on)
        } label: {
            HStack(spacing: 10) {
                Image(systemName: systemImage)
                    .font(.subheadline)
                    .foregroundColor(Theme.textMuted)
                    .accessibilityHidden(true)
                Text(title)
                    .font(.subheadline)
                    .foregroundColor(Theme.textSecondary)
                Spacer(minLength: 0)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(on ? "drawerArchivedChats" : "drawerBackToChats")
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: on ? 10 : 0, leading: gutter, bottom: 0, trailing: gutter))
    }

    // MARK: - Bottom bar

    /// The account row on the left and the one "New" button on the right, on the rows' grid.
    private var bottomBar: some View {
        // Grows with Dynamic Type, but not past a size that crowds the account row.
        let newSize = min(newButtonSize, 64)
        return HStack(spacing: 12) {
            footer()
            if showsNewButton, let newLabel = source.newLabel {
                Button(action: onNew) {
                    Image(systemName: "square.and.pencil")
                        .font(.system(size: newSize * 0.38, weight: .semibold))
                        .foregroundColor(Theme.onAccent)
                        .frame(width: newSize, height: newSize)
                        .background(Circle().fill(Theme.accent))
                        .shadow(color: .black.opacity(0.22), radius: 8, y: 3)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(newLabel)
                .accessibilityIdentifier("drawerNew")
            }
        }
        .padding(.leading, gutter - 4)
        .padding(.trailing, gutter - 4)
        .padding(.vertical, 10)
        .background(alignment: .top) {
            Rectangle().fill(Theme.border).frame(height: 0.5)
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
