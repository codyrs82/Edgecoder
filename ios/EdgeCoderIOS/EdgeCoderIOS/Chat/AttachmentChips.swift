import SwiftUI
import UIKit

/// The files on the composer, above the message box: name, size and what the model gets, with a
/// remove (×) each.
struct AttachmentChipsRow: View {
    let attachments: [ChatAttachment]
    var reading = 0
    let onRemove: (String) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(attachments) { a in
                    HStack(spacing: 8) {
                        Image(systemName: Self.icon(a.kind))
                            .font(.subheadline)
                            .foregroundColor(Theme.textSecondary)
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(a.name)
                                .font(.caption.weight(.medium))
                                .foregroundColor(Theme.textPrimary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Text([ChatAttachmentFormat.formatBytes(a.size), a.detail].compactMap { $0 }.joined(separator: " \u{00B7} "))
                                .font(.caption2)
                                .foregroundColor(Theme.textMuted)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: 200, alignment: .leading)
                        Button {
                            onRemove(a.id)
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.subheadline)
                                .foregroundColor(Theme.textMuted)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Remove \(a.name)")
                    }
                    .padding(.leading, 10)
                    .padding(.trailing, 8)
                    .padding(.vertical, 7)
                    .background(Theme.bgElevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Theme.border, lineWidth: 0.5))
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("attachmentChip")
                }
                if reading > 0 {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.small)
                        Text("Reading\u{2026}").font(.caption).foregroundColor(Theme.textMuted)
                    }
                    .padding(.horizontal, 10)
                }
            }
            .padding(.horizontal, 2)
        }
    }

    static func icon(_ kind: ChatAttachmentKind) -> String {
        switch kind {
        case .image: return "photo"
        case .pdf: return "doc.richtext"
        case .text: return "doc.text"
        case .archive: return "doc.zipper"
        case .document: return "doc"
        }
    }
}

/// The files a sent message carried, as small chips in its bubble (ChatAttachmentFormat.split).
struct SentAttachmentChips: View {
    let names: [String]

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            ForEach(Array(names.enumerated()), id: \.offset) { _, name in
                HStack(spacing: 6) {
                    Image(systemName: Self.icon(name))
                        .font(.caption)
                        .accessibilityHidden(true)
                    Text(name)
                        .font(.caption.weight(.medium))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                .foregroundColor(Theme.textSecondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Theme.bgBase.opacity(0.5), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .accessibilityLabel("Attached \(name)")
            }
        }
    }

    static func icon(_ name: String) -> String {
        ChatAttachmentFormat.classify(name: name).map(AttachmentChipsRow.icon) ?? "doc"
    }
}

/// The camera, for "Take photo" (UIImagePickerController; only offered where there is a camera).
struct CameraPicker: UIViewControllerRepresentable {
    let onImage: (UIImage) -> Void
    @Environment(\.dismiss) private var dismiss

    static var isAvailable: Bool { UIImagePickerController.isSourceTypeAvailable(.camera) }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        init(_ parent: CameraPicker) { self.parent = parent }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage { parent.onImage(image) }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            parent.dismiss()
        }
    }
}
