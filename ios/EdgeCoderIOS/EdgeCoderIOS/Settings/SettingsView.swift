import SwiftUI

struct SettingsView: View {
    @EnvironmentObject private var sessionStore: SessionStore
    @Environment(\.dismiss) private var dismiss

    @StateObject private var authViewModel = AuthViewModel()
    @ObservedObject private var swarmRuntime = SwarmRuntimeController.shared
    @ObservedObject private var bleMesh = BLEMeshManager.shared
    private let config = AppConfig.current
    @AppStorage(AppearancePreference.storageKey) private var appearance = AppearancePreference.defaultValue.rawValue
    @Environment(\.openURL) private var openURL
    @State private var confirmDelete = false
    /// "Search the web automatically" (on by default), as on the web and desktop (docs/web-tool.md).
    @AppStorage(WebSearchPreference.storageKey) private var webAuto = true
    /// TestFlight preview of end-to-end encryption (the same flag the launch argument sets).
    @AppStorage(ChatE2EFeature.devFlag) private var e2ePreview = false
    @State private var isBetaBuild = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    accountCard
                    chatCard
                    if e2ePreview || ChatE2EFeature.isAvailable, let userId = sessionStore.user?.userId {
                        SettingsCard {
                            SettingsCardHeader(icon: "lock.fill", title: "End-to-end encryption (preview)", color: Theme.accent)
                            ChatE2ESection(userId: userId)
                        }
                    }
                    hostingCard
                    BluetoothOfflineCard(swarmRuntime: swarmRuntime, bleMesh: bleMesh)
                    modelCard
                    networkCard
                    nodeCard
                    appearanceCard
                    if isBetaBuild { betaCard }
                    aboutCard
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .background(Theme.bgDeep)
            .task { isBetaBuild = await BetaBuild.isBeta() }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(Theme.bgBase, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .foregroundColor(Theme.accent)
                }
            }
            .task {
                if !sessionStore.isAuthenticated {
                    await sessionStore.refreshSession()
                }
                await authViewModel.refreshAuthCapabilities()
            }
        }
    }

    // MARK: - Account Card

    private var accountCard: some View {
        SettingsCard {
            if sessionStore.isAuthenticated {
                HStack(spacing: 14) {
                    ZStack {
                        Circle()
                            .fill(Theme.accent.opacity(0.2))
                            .frame(width: 44, height: 44)
                        Text(String((sessionStore.user?.email ?? "U").prefix(1)).uppercased())
                            .font(.headline.weight(.semibold))
                            .foregroundColor(Theme.accent)
                    }

                    VStack(alignment: .leading, spacing: 3) {
                        Text(sessionStore.user?.email ?? "Account")
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .minimumScaleFactor(0.8)
                            .font(.subheadline.weight(.medium))
                            .foregroundColor(Theme.textPrimary)
                        HStack(spacing: 5) {
                            Circle().fill(Theme.green).frame(width: 6, height: 6)
                            Text("Signed in")
                                .font(.caption)
                                .foregroundColor(Theme.textMuted)
                        }
                    }
                    Spacer()
                    Button("Sign Out") {
                        Task { await authViewModel.logout(sessionStore: sessionStore) }
                    }
                    .font(.caption.weight(.medium))
                    .foregroundColor(Theme.red)
                }

                Divider().overlay(Theme.border)

                Button(role: .destructive) {
                    confirmDelete = true
                } label: {
                    Label("Delete account…", systemImage: "person.crop.circle.badge.xmark")
                        .font(.subheadline)
                        .foregroundColor(Theme.red)
                }
                .confirmationDialog("Delete your EdgeCoder account?", isPresented: $confirmDelete, titleVisibility: .visible) {
                    Button("Request deletion", role: .destructive) {
                        if let url = Self.deletionRequestURL(email: sessionStore.user?.email) { openURL(url) }
                    }
                    Button("Cancel", role: .cancel) {}
                } message: {
                    Text("This sends a deletion request for your account, its machines, conversations and bits to support@edgecoder.io. Withdraw any earnings first: unspent cSats cannot be refunded after deletion.")
                }
            } else {
                HStack(spacing: 14) {
                    ZStack {
                        Circle()
                            .fill(Theme.bgElevated)
                            .frame(width: 44, height: 44)
                        Image(systemName: "person.fill")
                            .foregroundColor(Theme.textMuted)
                    }
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Not signed in")
                            .font(.subheadline.weight(.medium))
                            .foregroundColor(Theme.textPrimary)
                        Text("Sign in for network & wallet")
                            .font(.caption)
                            .foregroundColor(Theme.textMuted)
                    }
                    Spacer()
                }

                Divider().overlay(Theme.border)

                Button {
                    Task { await authViewModel.loginWithPasskey(sessionStore: sessionStore) }
                } label: {
                    HStack {
                        Image(systemName: "faceid")
                        Text("Sign in with Passkey")
                    }
                    .font(.subheadline.weight(.medium))
                    .foregroundColor(Theme.textPrimary)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 10)
                    .background(Theme.bgElevated)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .disabled(authViewModel.isLoading)

                VStack(spacing: 10) {
                    TextField("Email", text: $authViewModel.email)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.emailAddress)
                        .font(.subheadline)
                        .foregroundColor(Theme.textPrimary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(Theme.bgInput)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

                    SecureField("Password", text: $authViewModel.password)
                        .font(.subheadline)
                        .foregroundColor(Theme.textPrimary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(Theme.bgInput)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

                    Button {
                        Task { await authViewModel.login(sessionStore: sessionStore) }
                    } label: {
                        Text("Log In")
                            .font(.subheadline.weight(.medium))
                            .foregroundColor(Theme.onAccent)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 10)
                            .background(Theme.accent)
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .disabled(authViewModel.email.isEmpty || authViewModel.password.isEmpty || authViewModel.isLoading)

                    // No account creation in the iOS app until the portal has in-app account deletion
                    // (App Store Review Guideline 5.1.1(v)); see docs/ios-app-store-release.md.
                    Text("New to EdgeCoder? Create your account on edgecoder.io, then sign in here.")
                        .font(.caption)
                        .foregroundColor(Theme.textSecondary)
                }

                if !authViewModel.statusMessage.isEmpty {
                    Text(authViewModel.statusMessage)
                        .font(.caption)
                        .foregroundColor(Theme.textSecondary)
                }
            }
        }
    }

    /// A prefilled deletion request (the portal has no self-service deletion API yet; see
    /// docs/ios-app-store-release.md, "Account deletion").
    static func deletionRequestURL(email: String?) -> URL? {
        var c = URLComponents()
        c.scheme = "mailto"
        c.path = "support@edgecoder.io"
        c.queryItems = [
            URLQueryItem(name: "subject", value: "Delete my EdgeCoder account"),
            URLQueryItem(name: "body", value: "Please delete my EdgeCoder account\(email.map { " (\($0))" } ?? "") and its data.\n\nSent from the EdgeCoder iOS app."),
        ]
        return c.url
    }

    // MARK: - Chat Card

    private var chatCard: some View {
        SettingsCard {
            SettingsCardHeader(icon: "globe", title: "Chat", color: Theme.accent)

            SettingsToggle(title: "Search the web automatically", isOn: $webAuto)

            Text("In chat, the model searches the web when a question needs fresh information (news, prices, versions, a specific page) and cites its sources. Each search costs a little cSats. Turn it off for one chat from the Web menu under the message box. Saved on this iPhone.")
                .font(.caption)
                .foregroundColor(Theme.textMuted)
        }
    }

    // MARK: - Hosting Card

    /// Network jobs (from the coordinator) and Bluetooth requests from nearby machines both run only
    /// while the iPhone is charging (HostingPowerPolicy).
    private var hostingCard: some View {
        SettingsCard {
            SettingsCardHeader(icon: "bolt.fill", title: "Hosting", color: Theme.green)

            HStack(spacing: 8) {
                StatusPill(label: swarmRuntime.state.rawValue.capitalized, color: stateColor)
                StatusPill(label: swarmRuntime.isCharging ? "Charging" : "Not charging",
                           color: swarmRuntime.isCharging ? Theme.green : Theme.yellow)
                Spacer()
                runtimeButtons
            }

            Divider().overlay(Theme.border)

            Text("Network jobs (only while charging)")
                .font(.caption.weight(.medium))
                .foregroundColor(Theme.textSecondary)
            HStack(spacing: 0) {
                StatCell(label: "Done", value: "\(swarmRuntime.tasksCompleted)")
                StatCell(label: "Failed", value: "\(swarmRuntime.tasksFailed)")
                if HostEarningsPolicy.inApp {
                    StatCell(label: "Credits", value: "\(swarmRuntime.creditsEarned)")
                }
            }

            Text("Bluetooth requests from nearby machines (only while charging; this session)")
                .font(.caption.weight(.medium))
                .foregroundColor(Theme.textSecondary)
            HStack(spacing: 0) {
                StatCell(label: "Served", value: "\(bleMesh.bleTasksCompleted)")
                StatCell(label: "Failed", value: "\(max(0, bleMesh.bleTasksReceived - bleMesh.bleTasksCompleted))")
                if HostEarningsPolicy.inApp {
                    StatCell(label: "Credits", value: String(format: "%.3f", Double(bleMesh.bleCreditMillisCosigned) / 1000))
                }
            }

            Text(swarmRuntime.isCharging
                 ? "Charging: this iPhone takes network jobs and serves nearby machines over Bluetooth."
                 : "Not charging: network jobs and Bluetooth requests from nearby machines run only while charging. Plug in to host.")
                .font(.caption)
                .foregroundColor(Theme.textMuted)

            Divider().overlay(Theme.border)

            SettingsToggle(title: "Auto-start on launch", isOn: $swarmRuntime.autoStartEnabled) {
                swarmRuntime.persistRuntimeSettings()
            }
        }
    }

    private var stateColor: Color {
        switch swarmRuntime.state {
        case .running: return Theme.green
        case .paused: return Theme.yellow
        case .stopped: return Theme.textMuted
        }
    }

    private var runtimeButtons: some View {
        HStack(spacing: 8) {
            if swarmRuntime.state != .running {
                Button { Task { await swarmRuntime.start() } } label: {
                    Image(systemName: "play.fill")
                        .font(.caption)
                        .foregroundColor(Theme.bgDeep)
                        .padding(8)
                        .background(Theme.green)
                        .clipShape(Circle())
                }
            }
            if swarmRuntime.state == .running {
                Button { swarmRuntime.pause() } label: {
                    Image(systemName: "pause.fill")
                        .font(.caption)
                        .foregroundColor(Theme.textPrimary)
                        .padding(8)
                        .background(Theme.bgElevated)
                        .clipShape(Circle())
                }
            }
            if swarmRuntime.state != .stopped {
                Button { swarmRuntime.stop() } label: {
                    Image(systemName: "stop.fill")
                        .font(.caption)
                        .foregroundColor(Theme.red)
                        .padding(8)
                        .background(Theme.bgElevated)
                        .clipShape(Circle())
                }
            }
        }
    }

    // MARK: - Model Card

    private var modelCard: some View {
        SettingsCard {
            SettingsCardHeader(icon: "cpu", title: "Local Model", color: Theme.accentSecondary)
            ModelPickerView(modelManager: swarmRuntime.modelManager)
            ModelStatusBanner(modelManager: swarmRuntime.modelManager)
        }
    }

    // MARK: - Network Card

    private var networkCard: some View {
        SettingsCard {
            SettingsCardHeader(icon: "antenna.radiowaves.left.and.right", title: "Network", color: Theme.accent)

            HStack(spacing: 0) {
                StatCell(label: "Peers", value: "\(swarmRuntime.bleMeshManager.discoveredPeers.count)")
                StatCell(label: "Battery", value: "\(swarmRuntime.batteryPct)%")
                StatCell(label: "Power", value: swarmRuntime.isOnExternalPower ? "AC" : "Bat")
            }

            if !swarmRuntime.discoveredCoordinators.isEmpty {
                Divider().overlay(Theme.border)
                ForEach(swarmRuntime.discoveredCoordinators, id: \.self) { coordinator in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(coordinator.coordinatorUrl)
                                .font(.caption.monospaced())
                                .foregroundColor(Theme.textSecondary)
                            Text(coordinator.source)
                                .font(.caption2)
                                .foregroundColor(Theme.textMuted)
                        }
                        Spacer()
                    }
                }
            }

            Button {
                Task { await swarmRuntime.discoverCoordinators() }
            } label: {
                Text("Find my coordinator")
                    .font(.caption.weight(.medium))
                    .foregroundColor(Theme.accent)
            }

            if sessionStore.isAuthenticated {
                WalletLinkRow()
            }
        }
    }

    // MARK: - Node Card

    private var nodeCard: some View {
        SettingsCard {
            SettingsCardHeader(icon: "server.rack", title: "Node Identity", color: Theme.textSecondary)

            VStack(spacing: 10) {
                SettingsTextField(label: "Node ID", text: $swarmRuntime.agentId)
                SettingsTextField(label: "Coordinator", text: $swarmRuntime.selectedCoordinatorURL)
            }

            HStack {
                SettingsLabel(
                    label: "Registration",
                    value: swarmRuntime.registrationToken.isEmpty ? "Not enrolled" : "Enrolled"
                )
                Spacer()
                if swarmRuntime.registrationToken.isEmpty && sessionStore.isAuthenticated {
                    Button("Enroll") {
                        Task { await swarmRuntime.ensureEnrollment(force: true) }
                    }
                    .font(.caption.weight(.medium))
                    .foregroundColor(Theme.accent)
                }
                Button("Reset ID") {
                    swarmRuntime.agentId = SwarmRuntimeController.defaultIosAgentId()
                    swarmRuntime.registrationToken = ""
                    swarmRuntime.persistRuntimeSettings()
                    if sessionStore.isAuthenticated {
                        Task { await swarmRuntime.ensureEnrollment(force: true) }
                    }
                }
                .font(.caption.weight(.medium))
                .foregroundColor(Theme.accent)
            }
            if let why = swarmRuntime.enrollmentError, swarmRuntime.registrationToken.isEmpty {
                Text(why)
                    .font(.caption)
                    .foregroundColor(Theme.textMuted)
            }
        }
    }

    // MARK: - About Card

    /// TestFlight only: preview switches that App Store builds never show.
    private var betaCard: some View {
        SettingsCard {
            SettingsCardHeader(icon: "testtube.2", title: "Beta", color: Theme.textSecondary)
            Toggle("Try end-to-end encryption", isOn: $e2ePreview)
                .tint(Theme.accent)
            Text("Shows End-to-end encryption above. Your chats stay as they are until you turn it on there.")
                .font(.caption)
                .foregroundColor(Theme.textMuted)
        }
    }

    private var appearanceCard: some View {
        SettingsCard {
            SettingsCardHeader(icon: "circle.lefthalf.filled", title: "Appearance", color: Theme.textSecondary)

            Picker("Appearance", selection: Binding(
                get: { AppearancePreference.from(appearance) },
                set: { appearance = $0.rawValue }
            )) {
                ForEach(AppearancePreference.allCases) { option in
                    Text(option.label).tag(option)
                }
            }
            .pickerStyle(.segmented)
            .accessibilityLabel("Appearance")

            Text("Dark is the default while light mode is being reviewed.")
                .font(.caption)
                .foregroundColor(Theme.textMuted)
        }
    }

    private var aboutCard: some View {
        SettingsCard {
            SettingsCardHeader(icon: "info.circle", title: "About", color: Theme.textMuted)

            SettingsLabel(label: "Environment", value: config.environment.rawValue)
            SettingsLabel(label: "Portal", value: config.portalBaseURL.host ?? config.portalBaseURL.absoluteString)

            SettingsToggle(title: "Upload diagnostics", isOn: $swarmRuntime.diagnosticsUploadEnabled) {
                swarmRuntime.persistRuntimeSettings()
            }

            if !swarmRuntime.runtimeEvents.isEmpty {
                Divider().overlay(Theme.border)
                DisclosureGroup {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(Array(swarmRuntime.runtimeEvents.prefix(10).enumerated()), id: \.offset) { _, event in
                            Text(event)
                                .font(.caption2.monospaced())
                                .foregroundColor(Theme.textMuted)
                        }
                    }
                } label: {
                    Text("Runtime Events")
                        .font(.caption.weight(.medium))
                        .foregroundColor(Theme.textSecondary)
                }
                .tint(Theme.textMuted)
            }
        }
    }
}

// MARK: - Reusable Components

// MARK: - Bluetooth when offline

/// "Use my nearby devices over Bluetooth when offline", as in the desktop app's Settings (the same
/// list and rules, BLEOfflineConsent): which nearby devices may run this iPhone's chats over
/// Bluetooth while the network can't be reached, and which may send this iPhone their own sealed
/// requests. Saved on this iPhone. Serving them still happens only while charging (HostingPowerPolicy).
private struct BluetoothOfflineCard: View {
    @ObservedObject var swarmRuntime: SwarmRuntimeController
    @ObservedObject var bleMesh: BLEMeshManager
    @State private var consent = BLEOfflineConsentStore.shared.load()
    /// The name typed for each nearby device before allowing it (shown as "Over Bluetooth: <name>").
    @State private var nameDraft: [String: String] = [:]
    /// Scanning started from here ("Look for nearby devices"); stopped when Settings closes unless
    /// hosting or being offline keeps it on.
    @State private var startedScanning = false
    /// Allow's pairing step for one nearby device (BLEPair): getting a code, the code, or why none.
    private enum PairStep: Equatable {
        case pairing
        case code(BLEPairSession)
        case noCode
        case error(String)
    }
    @State private var pairStep: (agentId: String, step: PairStep)?

    private func startPair(_ p: BLEPeer) {
        guard p.pair == BLEPair.version else {
            pairStep = (p.agentId, .noCode)
            return
        }
        pairStep = (p.agentId, .pairing)
        Task {
            let outcome = await bleMesh.pair(withAgentId: p.agentId, myName: UIDevice.current.name)
            switch outcome {
            case let .code(session): pairStep = (p.agentId, .code(session))
            case .unsupported: pairStep = (p.agentId, .noCode)
            case .mismatch: pairStep = (p.agentId, .error("The code didn't check out, so it wasn't allowed. Try again."))
            case .failed: pairStep = (p.agentId, .error("Couldn't get a code from it. Try again."))
            }
        }
    }

    private func confirm(_ pairId: String, accept: Bool, name: String? = nil) {
        if let saved = bleMesh.confirmPair(pairId, accept: accept, name: name) { consent = saved } else { consent = BLEOfflineConsentStore.shared.load() }
        pairStep = nil
    }

    private var nearby: [BLEPeer] {
        bleMesh.discoveredPeers.filter { p in !consent.devices.contains(where: { $0.agentId == p.agentId }) }
    }

    var body: some View {
        SettingsCard {
            SettingsCardHeader(icon: "antenna.radiowaves.left.and.right", title: "Bluetooth", color: Theme.accent)

            Toggle(isOn: Binding(get: { consent.enabled }, set: { on in
                var next = consent
                next.enabled = on
                save(next)
            })) {
                Text("Use my nearby devices over Bluetooth when offline")
                    .font(.subheadline)
                    .foregroundColor(Theme.textSecondary)
            }
            .tint(Theme.accent)
            .accessibilityLabel("Use my nearby devices over Bluetooth when offline")

            Text("When this iPhone can't reach the network and can't run a chat itself, one of the devices you allow below runs it over Bluetooth, free, and the chat goes back to the network once it's reachable. Allowing a device saves its key: prompts are encrypted to that key, so only that device can read them, and a device showing a different key is skipped. Prompts go as text (no tools), and an iPhone answers only while it's charging. Devices you allow here can also send this iPhone their own sealed requests.")
                .font(.caption)
                .foregroundColor(Theme.textMuted)

            Divider().overlay(Theme.border)

            Text("Allowed")
                .font(.caption.weight(.medium))
                .foregroundColor(Theme.textSecondary)
            if consent.devices.isEmpty {
                Text("No device allowed yet, so nothing is sent over Bluetooth.")
                    .font(.caption)
                    .foregroundColor(Theme.textMuted)
            } else {
                ForEach(consent.devices, id: \.agentId) { d in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(d.name).font(.caption).foregroundColor(Theme.textPrimary)
                            Text(d.agentId).font(.caption2.monospaced()).foregroundColor(Theme.textMuted)
                        }
                        Spacer()
                        Button("Remove") {
                            var next = consent
                            next.devices.removeAll { $0.agentId == d.agentId }
                            save(next)
                        }
                        .font(.caption.weight(.medium))
                        .foregroundColor(Theme.red)
                    }
                }
            }

            // Another device's user tapped Allow for this iPhone (BLEPair): confirm with the same code.
            ForEach(bleMesh.incomingPairs.filter { $0.expiresAt > Date() }) { s in
                VStack(alignment: .leading, spacing: 4) {
                    Text("Allow \(s.name ?? BLEOfflineConsent.defaultDeviceName(s.agentId))? Code \(s.code)")
                        .font(.caption.monospacedDigit())
                        .foregroundColor(Theme.textPrimary)
                    HStack(spacing: 16) {
                        Button("Allow") { confirm(s.pairId, accept: true) }
                            .font(.caption.weight(.medium))
                            .foregroundColor(Theme.accent)
                        Button("Cancel") { confirm(s.pairId, accept: false) }
                            .font(.caption.weight(.medium))
                            .foregroundColor(Theme.textSecondary)
                    }
                }
                .accessibilityElement(children: .contain)
            }

            Text("Nearby")
                .font(.caption.weight(.medium))
                .foregroundColor(Theme.textSecondary)
            if !bleMesh.isScanning {
                Button("Look for nearby devices") {
                    swarmRuntime.startBluetoothScanning()
                    startedScanning = true
                }
                .font(.caption.weight(.medium))
                .foregroundColor(Theme.accent)
            }
            if nearby.isEmpty {
                Text(bleMesh.isScanning ? "Looking for nearby EdgeCoder devices…" : "Nearby devices show here while Bluetooth is on.")
                    .font(.caption)
                    .foregroundColor(Theme.textMuted)
            } else {
                ForEach(nearby, id: \.agentId) { p in
                    VStack(alignment: .leading, spacing: 6) {
                        Text("\(BLEOfflineConsent.defaultDeviceName(p.agentId)) \u{00B7} \(p.model.isEmpty ? "no model" : p.model)")
                            .font(.caption)
                            .foregroundColor(Theme.textPrimary)
                        if let key = p.sealKey {
                            HStack {
                                TextField("Name (e.g. My Mac)", text: Binding(get: { nameDraft[p.agentId] ?? "" }, set: { nameDraft[p.agentId] = String($0.prefix(60)) }))
                                    .font(.caption)
                                    .textFieldStyle(.roundedBorder)
                                    .accessibilityLabel("Name for \(BLEOfflineConsent.defaultDeviceName(p.agentId))")
                                Button("Allow") { startPair(p) }
                                    .font(.caption.weight(.medium))
                                    .foregroundColor(Theme.accent)
                                    .disabled(pairStep?.step == .pairing)
                            }
                            if let ps = pairStep, ps.agentId == p.agentId {
                                pairStepView(ps.step, peer: p, key: key)
                            }
                        } else {
                            Text("(needs a newer EdgeCoder version to be allowed)")
                                .font(.caption2)
                                .foregroundColor(Theme.textMuted)
                        }
                    }
                }
            }
        }
        .onAppear {
            consent = BLEOfflineConsentStore.shared.load()
            bleMesh.refreshPairs()
        }
        .onDisappear {
            if startedScanning { swarmRuntime.stopBluetoothScanningIfIdle() }
            startedScanning = false
        }
    }

    private func save(_ next: BLEOfflineConsent) {
        consent = BLEOfflineConsentStore.shared.save(next)
    }

    @ViewBuilder
    private func pairStepView(_ step: PairStep, peer p: BLEPeer, key: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            switch step {
            case .pairing:
                Text("Getting a code\u{2026}").font(.caption).foregroundColor(Theme.textMuted)
            case let .code(session):
                Text("Code: \(session.code) \u{2014} check the other device shows the same code")
                    .font(.caption.monospacedDigit())
                    .foregroundColor(Theme.textPrimary)
                HStack(spacing: 16) {
                    Button("Allow") {
                        let typed = (nameDraft[p.agentId] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        confirm(session.pairId, accept: true, name: typed.isEmpty ? nil : typed)
                        nameDraft[p.agentId] = nil
                    }
                    .font(.caption.weight(.medium))
                    .foregroundColor(Theme.accent)
                    Button("Cancel") { confirm(session.pairId, accept: false) }
                        .font(.caption.weight(.medium))
                        .foregroundColor(Theme.textSecondary)
                }
            case .noCode:
                Text("Update EdgeCoder on that device to allow it: devices must show matching codes.")
                    .font(.caption)
                    .foregroundColor(Theme.textMuted)
                Button("OK") { pairStep = nil }
                    .font(.caption.weight(.medium))
                    .foregroundColor(Theme.textSecondary)
            case let .error(message):
                Text(message).font(.caption).foregroundColor(Theme.textMuted)
                Button("OK") { pairStep = nil }
                    .font(.caption.weight(.medium))
                    .foregroundColor(Theme.accent)
            }
        }
        .accessibilityElement(children: .contain)
    }
}

private struct SettingsCard<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            content
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.bgSurface)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}

private struct SettingsCardHeader: View {
    let icon: String
    let title: String
    var color: Color = Theme.textSecondary

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .font(.subheadline)
                .foregroundColor(color)
            Text(title)
                .font(.subheadline.weight(.semibold))
                .foregroundColor(Theme.textPrimary)
        }
    }
}

private struct StatusPill: View {
    let label: String
    var color: Color = Theme.textMuted

    var body: some View {
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 7, height: 7)
            Text(label)
                .font(.caption.weight(.medium))
                .foregroundColor(Theme.textPrimary)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(color.opacity(0.15))
        .clipShape(Capsule())
    }
}

private struct StatCell: View {
    let label: String
    let value: String

    var body: some View {
        VStack(spacing: 3) {
            Text(value)
                .font(.subheadline.weight(.semibold).monospacedDigit())
                .foregroundColor(Theme.textPrimary)
            Text(label)
                .font(.caption2)
                .foregroundColor(Theme.textMuted)
        }
        .frame(maxWidth: .infinity)
    }
}

private struct SettingsToggle: View {
    let title: String
    @Binding var isOn: Bool
    var onChange: (() -> Void)?

    var body: some View {
        Toggle(isOn: $isOn) {
            Text(title)
                .font(.subheadline)
                .foregroundColor(Theme.textSecondary)
        }
        .tint(Theme.accent)
        .onChange(of: isOn) { _, _ in onChange?() }
    }
}

private struct SettingsTextField: View {
    let label: String
    @Binding var text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label)
                .font(.caption)
                .foregroundColor(Theme.textMuted)
            TextField(label, text: $text)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .font(.caption.monospaced())
                .foregroundColor(Theme.textPrimary)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(Theme.bgInput)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
    }
}

private struct SettingsLabel: View {
    let label: String
    let value: String

    var body: some View {
        HStack {
            Text(label)
                .font(.subheadline)
                .foregroundColor(Theme.textSecondary)
            Spacer()
            Text(value)
                .font(.subheadline)
                .foregroundColor(Theme.textMuted)
        }
    }
}

// MARK: - Wallet link

/// Opens Wallet & market: balance, Add funds over Lightning, prices, earnings and withdrawals.
private struct WalletLinkRow: View {
    var body: some View {
        Divider().overlay(Theme.border)
        NavigationLink {
            WalletView()
        } label: {
            HStack {
                SettingsCardHeader(icon: "bitcoinsign.circle", title: "Wallet & market", color: Theme.yellow)
                Spacer()
                Image(systemName: "chevron.right").font(.caption).foregroundColor(Theme.textMuted)
            }
        }
        .accessibilityHint(HostEarningsPolicy.inApp ? "Balance, add funds, prices, earnings and withdrawals" : "Balance, prices and activity")
    }
}
