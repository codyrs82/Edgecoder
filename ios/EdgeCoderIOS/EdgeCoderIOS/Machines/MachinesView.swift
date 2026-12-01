import SwiftUI
import UIKit

/// The signed-in account's machines (the web's Settings → Nodes): each one's name, what it computes
/// on (CPU, GPU, Apple silicon, Hosted API), whether it is online, when it was last seen, the model it
/// serves and how many bits run on it. This iPhone or iPad is always listed first: as one of the
/// account's machines when it is enrolled to this account, else with why it isn't and a way to add it.
struct MachinesView: View {
    @EnvironmentObject private var sessionStore: SessionStore
    @ObservedObject private var swarmRuntime = SwarmRuntimeController.shared
    @State private var rows: [MachineRow] = []
    @State private var loading = false
    @State private var loaded = false
    @State private var linking = false
    @State private var error = ""

    private var portal: URL { APIClient.shared.config.portalBaseURL }

    var body: some View {
        NavigationStack {
            List {
                if !sessionStore.isAuthenticated {
                    Text("Sign in to see your machines.").foregroundColor(Theme.textSecondary)
                } else if !error.isEmpty {
                    Text(error).foregroundColor(Theme.red)
                } else if loaded && rows.allSatisfy({ $0.isThisDevice && !$0.onAccount }) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("No machines yet").font(.headline).foregroundColor(Theme.textPrimary)
                        Text(MachinesDirectory.emptyMessage)
                            .font(.footnote).foregroundColor(Theme.textSecondary)
                    }
                    .accessibilityIdentifier("machinesEmpty")
                }
                ForEach(rows) { row in
                    MachineRowView(row: row, deviceLabel: Self.deviceLabel, linking: linking) {
                        Task { await addThisDevice() }
                    }
                }
            }
            .overlay { if loading && !loaded { ProgressView() } }
            .navigationTitle("Machines")
            .refreshable { await load() }
            .task(id: sessionStore.isAuthenticated) { await load() }
        }
    }

    static var deviceLabel: String { UIDevice.current.userInterfaceIdiom == .pad ? "This iPad" : "This iPhone" }

    private var thisDevice: ThisDevice {
        ThisDevice(agentId: swarmRuntime.agentId.trimmingCharacters(in: .whitespacesAndNewlines),
                   name: UIDevice.current.name,
                   enrolled: !swarmRuntime.registrationToken.isEmpty)
    }

    private func load() async {
        guard sessionStore.isAuthenticated else { rows = []; loaded = false; error = ""; return }
        loading = true
        defer { loading = false; loaded = true }
        async let machines: MachinesListResponse = APIClient.shared.request(baseURL: portal, path: "/portal/api/machines")
        // Names and bot counts; the list still shows without them.
        async let bots = loadBots()
        do {
            let m = try await machines
            rows = MachinesDirectory.rows(machines: m, bots: await bots, thisDevice: thisDevice)
            error = ""
        } catch {
            _ = await bots
            self.error = "Couldn't load your machines: \(error.localizedDescription)"
        }
    }

    /// Enrolls this device to the signed-in account (the Mac's "Link to this account"). An ID another
    /// account holds stays that account's: enrollment then gives this device a new ID on this one.
    private func addThisDevice() async {
        linking = true
        defer { linking = false }
        await swarmRuntime.ensureEnrollment(force: true)
        await load()
    }
}

private func loadBots() async -> BotsListResponse? {
    let r: BotsListResponse? = try? await APIClient.shared.request(baseURL: APIClient.shared.config.portalBaseURL, path: "/portal/api/bots") as BotsListResponse
    return r
}

private struct MachineRowView: View {
    let row: MachineRow
    let deviceLabel: String
    let linking: Bool
    let onAdd: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                Circle().fill(row.online ? Theme.green : Theme.textMuted).frame(width: 9, height: 9).padding(.top, 5)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(row.name).font(.subheadline.weight(.medium)).foregroundColor(Theme.textPrimary)
                        if row.isThisDevice { Pill(text: deviceLabel, color: Theme.accent) }
                    }
                    Text(MachinesDirectory.status(row)).font(.caption).foregroundColor(row.online ? Theme.green : Theme.textSecondary)
                    if let note = MachinesDirectory.thisDeviceNote(row) {
                        Text(note).font(.caption).foregroundColor(Theme.textSecondary)
                    } else {
                        Text(row.model.map { "Model: \($0)" } ?? "Model: not reported").font(.caption).foregroundColor(Theme.textSecondary)
                    }
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 4) {
                    if let kind = row.kind { KindPill(kind: kind) }
                    if let n = row.botCount, n > 0 {
                        Text(MachinesDirectory.botsLabel(n)).font(.caption2.weight(.semibold)).foregroundColor(Theme.accent)
                    }
                }
            }
            .accessibilityElement(children: .combine)
            if MachinesDirectory.thisDeviceNote(row) != nil {
                Button(linking ? "Adding…" : "Add to this account", action: onAdd)
                    .font(.caption.weight(.medium))
                    .foregroundColor(Theme.accent)
                    .disabled(linking)
                    .buttonStyle(.borderless)
                    .padding(.leading, 19)
                    .accessibilityIdentifier("machinesAddThisDevice")
            }
        }
    }
}

/// The hardware kind as a small labelled pill with its map shape (the Network tab's colours).
private struct KindPill: View {
    let kind: HardwareKind
    var body: some View {
        HStack(spacing: 4) {
            MachineShapeView(kind: kind).frame(width: 8, height: 8)
            Text(kind.label).font(.caption2.weight(.semibold)).foregroundColor(Theme.textPrimary)
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 2)
        .background(Capsule().stroke(kind.color, lineWidth: 1))
    }
}

private struct MachineShapeView: View {
    let kind: HardwareKind
    var body: some View {
        Canvas { ctx, size in
            ctx.fill(MachineShape.path(kind.shape, in: CGRect(origin: .zero, size: size)), with: .color(kind.color))
        }
        .accessibilityHidden(true)
    }
}

private struct Pill: View {
    let text: String
    let color: Color
    var body: some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundColor(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
            .background(Capsule().stroke(color, lineWidth: 1))
    }
}
