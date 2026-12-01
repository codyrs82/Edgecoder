import SwiftUI

/// The share sheet's screen: what is being shared, which chat it goes to, and a note.
struct ShareView: View {
    @ObservedObject var model: ShareModel
    @FocusState private var noteFocused: Bool

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    ForEach(model.items) { item in
                        Label(item.name, systemImage: item.systemImage)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    TextField("Add a note (optional)", text: $model.note, axis: .vertical)
                        .lineLimit(1...4)
                        .focused($noteFocused)
                }

                Section {
                    chatRow(id: nil, title: "New chat", subtitle: nil, systemImage: "square.and.pencil")
                    ForEach(model.chats, id: \.id) { chat in
                        chatRow(id: chat.id, title: chat.title.isEmpty ? "Untitled chat" : chat.title,
                                subtitle: Self.when(chat.updatedAtMs), systemImage: "bubble.left.and.bubble.right")
                    }
                } header: {
                    Text("Send to")
                } footer: {
                    if !model.hasContainer {
                        Text("EdgeCoder can't receive files here. Update the EdgeCoder app and try again.")
                    } else if model.chats.isEmpty {
                        Text("Open EdgeCoder once to list your chats here.")
                    } else {
                        Text("The chat opens in EdgeCoder with your files ready to send.")
                    }
                }

                if let error = model.error {
                    Section {
                        Text(error).foregroundColor(.red)
                    }
                }
            }
            .navigationTitle("EdgeCoder")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { model.cancel() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if model.saving {
                        ProgressView()
                    } else {
                        Button("Send") { model.save() }
                            .bold()
                            .disabled(!model.hasContainer)
                    }
                }
            }
        }
    }

    private func chatRow(id: String?, title: String, subtitle: String?, systemImage: String) -> some View {
        Button {
            model.chatId = id
        } label: {
            HStack(spacing: 12) {
                Image(systemName: systemImage)
                    .foregroundColor(.secondary)
                    .frame(width: 24)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .foregroundColor(.primary)
                        .lineLimit(1)
                    if let subtitle {
                        Text(subtitle).font(.caption).foregroundColor(.secondary)
                    }
                }
                Spacer()
                if model.chatId == id {
                    Image(systemName: "checkmark").foregroundColor(.accentColor).bold()
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(model.chatId == id ? .isSelected : [])
    }

    private static func when(_ ms: Int64) -> String {
        let date = Date(timeIntervalSince1970: Double(ms) / 1000)
        return RelativeDateTimeFormatter().localizedString(for: date, relativeTo: Date())
    }
}
