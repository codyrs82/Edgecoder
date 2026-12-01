import SwiftUI

/// The share sheet's screen: what is being shared, which chat it goes to, and a note.
struct ShareView: View {
    @ObservedObject var model: ShareModel

    var body: some View {
        NavigationStack {
            Form {
                if model.signedOut {
                    Section {
                        Label("Open EdgeCoder and sign in, then share again.", systemImage: "person.crop.circle.badge.exclamationmark")
                    } footer: {
                        Text("Files go to the chats of the account signed in to the EdgeCoder app.")
                    }
                }

                Section {
                    ForEach(model.rows) { row in
                        itemRow(row)
                    }
                    TextField("Add a note (optional)", text: $model.note, axis: .vertical)
                        .lineLimit(1...4)
                } footer: {
                    let left = model.fitting.left
                    if !left.isEmpty {
                        Text("\(left.map(\.name).joined(separator: ", ")) won't be sent: one message can hold up to \(ChatAttachmentFormat.maxAttachments) files and \(ChatAttachmentFormat.messageMaxChars.formatted()) characters.")
                    }
                }

                if !model.signedOut {
                    Section {
                        chatRow(id: nil, title: "New chat", subtitle: nil, systemImage: "square.and.pencil")
                        ForEach(model.chats) { chat in
                            chatRow(id: chat.id, title: chat.title.isEmpty ? "Untitled chat" : chat.title,
                                    subtitle: Self.when(chat.updatedAtMs), systemImage: "bubble.left.and.bubble.right")
                        }
                        if model.loadingChats {
                            HStack { ProgressView(); Text("Loading your chats").foregroundColor(.secondary) }
                        }
                    } header: {
                        Text("Send to")
                    } footer: {
                        Text(model.chatsError ?? "The chat opens in EdgeCoder with your files ready to send.")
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
                    if model.sending {
                        ProgressView()
                    } else {
                        Button("Send") { model.send() }
                            .bold()
                            .disabled(!model.canSend)
                    }
                }
            }
        }
    }

    private func itemRow(_ row: SharedItemRow) -> some View {
        HStack(spacing: 12) {
            Image(systemName: row.systemImage)
                .foregroundColor(.secondary)
                .frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text(row.name)
                    .lineLimit(1)
                    .truncationMode(.middle)
                switch row.status {
                case .reading:
                    Text("Reading\u{2026}").font(.caption).foregroundColor(.secondary)
                case .ready(let a):
                    Text([ChatAttachmentFormat.formatBytes(a.size), a.detail].compactMap { $0 }.joined(separator: " \u{00B7} "))
                        .font(.caption).foregroundColor(.secondary).lineLimit(2)
                case .inNote:
                    Text("Goes in the message").font(.caption).foregroundColor(.secondary)
                case .failed(let why):
                    Text(why).font(.caption).foregroundColor(.red).lineLimit(3)
                }
            }
            Spacer()
            if row.status == .reading { ProgressView() }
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
