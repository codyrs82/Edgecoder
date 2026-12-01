import SwiftUI

/// The drawer's Bits section, between the Chat | Code switch and the chats (the web's and the
/// Mac's sidebar): a "Bits" heading with +, then every bit on the account, newest first, in the
/// Bits screen's row style. A cloud or relayed bit opens on the Bits tab; a bit only its Mac
/// reported opens the Bits tab's list (you talk to it on its Mac).
struct DrawerBitsSection: View {
    @ObservedObject var store: AccountBitsStore
    var gutter: CGFloat = 20
    let onOpen: (AccountBitRow) -> Void
    let onNew: () -> Void
    @State private var collapsed = false

    var body: some View {
        Group {
            HStack(spacing: 6) {
                Button {
                    collapsed.toggle()
                } label: {
                    HStack(spacing: 6) {
                        Text("Bits")
                            .font(.footnote.weight(.semibold))
                            .foregroundColor(Theme.textMuted)
                        Image(systemName: "chevron.down")
                            .font(.caption2.weight(.bold))
                            .foregroundColor(Theme.textMuted)
                            .rotationEffect(.degrees(collapsed ? -90 : 0))
                            .accessibilityHidden(true)
                        Spacer(minLength: 0)
                    }
                    .frame(minHeight: 36)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Bits")
                .accessibilityAddTraits(.isHeader)
                .accessibilityValue(collapsed ? "Collapsed" : "Expanded")
                if store.canCreate {
                    Button(action: onNew) {
                        Image(systemName: "plus")
                            .font(.caption.weight(.bold))
                            .foregroundColor(Theme.textSecondary)
                            .frame(width: 26, height: 26)
                            .background(Circle().fill(Theme.bgElevated))
                            .overlay(Circle().stroke(Theme.borderStrong, lineWidth: 0.5))
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("New bit")
                    .accessibilityIdentifier("drawerNewBit")
                }
            }
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets(top: 8, leading: gutter, bottom: 0, trailing: gutter - 10))

            if !collapsed {
                if store.rows.isEmpty {
                    Text("Your bits show here.")
                        .font(.footnote)
                        .foregroundColor(Theme.textMuted)
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets(top: 2, leading: gutter, bottom: 6, trailing: gutter))
                }
                ForEach(store.rows) { row in
                    Button { onOpen(row) } label: { AccountBitRowView(row: row, avatarSize: 40) }
                        .buttonStyle(.plain)
                        .accessibilityHint(row.kind == .reported ? "On its Mac; opens your bits" : "Opens this bit")
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets(top: 0, leading: gutter, bottom: 0, trailing: gutter))
                }
            }
        }
    }
}

/// One account bit in the inbox row style (the Bits screen and the drawer).
struct AccountBitRowView: View {
    let row: AccountBitRow
    var avatarSize: CGFloat = 52

    var body: some View {
        InboxRow(
            title: row.name,
            detail: row.role.isEmpty ? nil : row.role,
            preview: row.line,
            previewColor: row.warn ? Theme.yellow : Theme.textSecondary,
            time: row.at.map { InboxRow<EmptyView>.timeLabel($0) },
            tag: row.isCloud ? "Cloud" : nil,
            avatarSize: avatarSize
        ) {
            BitAvatar(name: row.name, imageName: row.imageName, color: row.color)
                .overlay(alignment: .bottomTrailing) {
                    if row.running {
                        Circle().fill(Theme.green).frame(width: 11, height: 11)
                            .overlay(Circle().stroke(Theme.bgBase, lineWidth: 2))
                    }
                }
        }
    }
}
