import SwiftUI

/// Settings > Chat > "Allow community models": the account's setting (CommunityModels), read when
/// shown and saved on change; a failed save puts the switch back.
struct CommunityModelsToggle: View {
    @State private var isOn = false
    @State private var loaded = false
    @State private var saving = false
    @State private var note = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Toggle(isOn: Binding(get: { isOn }, set: { on in Task { await save(on) } })) {
                Text("Allow community models")
                    .font(.subheadline)
                    .foregroundColor(Theme.textSecondary)
            }
            .tint(Theme.accent)
            .disabled(!loaded || saving)
            .accessibilityIdentifier("communityModelsToggle")
            Text(note.isEmpty ? "Models hosts added that EdgeCoder hasn't reviewed." : note)
                .font(.caption)
                .foregroundColor(Theme.textMuted)
        }
        .task { await load() }
    }

    private func load() async {
        if let on = await CommunityModels.load() {
            isOn = on
            loaded = true
            note = ""
        } else {
            note = "Couldn't load this setting."
        }
    }

    private func save(_ on: Bool) async {
        let before = isOn
        isOn = on
        saving = true
        defer { saving = false }
        do {
            isOn = try await CommunityModels.set(on)
            note = ""
        } catch {
            isOn = before
            note = "Couldn't save. Still \(before ? "on" : "off")."
        }
    }
}
