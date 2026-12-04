import SwiftUI

/// Settings → End-to-end encryption (docs/chat-e2e.md), behind ChatE2EFeature (off by default).
/// The desktop's settings (ChatE2ESettings.svelte) on the iPhone: turn it on (the recovery code is
/// shown once) or off (with a key holder's proof); approve this iPhone (matching codes) or recover
/// it (recovery code, or a passkey on iOS 18+); approve other devices; remove one (a new key and
/// recovery code); make a new recovery code; set up passkey recovery with one of this account's passkeys.
/// The recovery code shown is the client's pendingRecoveryCode: published as soon as the portal has
/// it, so it stays up (until "I saved it") even when a later step of turning on fails.
struct ChatE2ESection: View {
    let userId: String
    @ObservedObject private var e2e = ChatE2EClient.shared
    @State private var myCode: String?
    @State private var pending: [ChatE2EClient.PendingDevice] = []
    @State private var typedCode = ""
    @State private var busy = false
    @State private var note: String?
    /// Information, not an error (e.g. turned on with a key that already existed).
    @State private var info: String?
    @State private var confirmOff = false
    @State private var confirmNewCode = false
    @State private var confirmPQ = false
    @State private var removing: (deviceId: String, label: String)?
    /// The passkey picked gave no PRF output: offer to make a new one that asks for it.
    @State private var offerNewPasskey = false

    private var on: Bool { e2e.status?.chatE2E == true }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if e2e.phase != .needsApproval {
                Toggle(isOn: Binding(get: { on }, set: { want in want ? turnOn() : (confirmOff = true) })) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Encrypt synced chats end to end").font(.subheadline).foregroundColor(Theme.textPrimary)
                        muted("Only your devices can read synced chats; the web app can't.")
                    }
                }
                .disabled(busy || e2e.status == nil)
                .accessibilityIdentifier("e2eSwitch")
            }
            if let code = e2e.pendingRecoveryCode { recoveryCodeView(code) }
            switch e2e.phase {
            case .off:
                EmptyView()
            case .needsApproval:
                muted("Approve this iPhone from another device, or use your recovery code.")
                if let myCode {
                    muted("This iPhone's code. Approve it on another device only if that shows the same code.")
                    Text(myCode).font(.system(.body, design: .monospaced)).textSelection(.enabled).foregroundColor(Theme.textPrimary)
                }
                HStack {
                    TextField("Recovery code", text: $typedCode)
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                        .font(.system(.callout, design: .monospaced))
                    Button("Use") { run { try await e2e.recover(code: typedCode); typedCode = "" } }
                        .disabled(busy || typedCode.trimmingCharacters(in: .whitespaces).isEmpty)
                }
                if ChatE2EFeature.passkeyRecoverySupported, !(e2e.status?.passkeys ?? []).isEmpty {
                    Button("Recover with passkey") { recoverWithPasskey() }.disabled(busy)
                }
            case .ready:
                ForEach(pending) { d in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("\(d.label) wants access").font(.subheadline).foregroundColor(Theme.textPrimary)
                            Text("Approve only if it shows \(d.code)").font(.caption.monospaced()).foregroundColor(Theme.textMuted)
                        }
                        Spacer()
                        Button("Approve") { run { try await e2e.approve(deviceId: d.deviceId) } }.disabled(busy)
                    }
                }
                devicesRows
                if on, e2e.canFinishPostQuantumUpgrade {
                    Button("Finish post-quantum upgrade") { confirmPQ = true }
                        .font(.caption).disabled(busy)
                        .accessibilityIdentifier("e2eFinishPostQuantum")
                }
                if on {
                    Button("Make a new recovery code") { confirmNewCode = true }
                        .font(.caption).disabled(busy)
                        .accessibilityIdentifier("e2eNewRecoveryCode")
                }
                if ChatE2EFeature.passkeyRecoverySupported { passkeyRows }
            }
            if let info { muted(info) }
            if let note { Text(note).font(.caption).foregroundColor(Theme.red) }
        }
        .task(id: userId) { await load() }
        .confirmationDialog("Turn off end-to-end encryption? Your chats are uploaded again, encrypted only at rest.", isPresented: $confirmOff, titleVisibility: .visible) {
            Button("Turn off", role: .destructive) { run { try await e2e.disable() } }
        }
        .confirmationDialog("Remove this device? A new key and recovery code are made.", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible, presenting: removing) { d in
            Button("Remove \(d.label)", role: .destructive) { run { try await e2e.rotate(revoke: d.deviceId); passkeyInfo() } }
        }
        .confirmationDialog("Every device is post-quantum. Make a new chat key and recovery code? The old code stops working.", isPresented: $confirmPQ, titleVisibility: .visible) {
            Button("Make new key") { run { try await e2e.rotate(); passkeyInfo() } }
        }
        .confirmationDialog("Make a new recovery code? The old one stops working.", isPresented: $confirmNewCode, titleVisibility: .visible) {
            Button("Make new code") { run { try await e2e.rotate(); passkeyInfo() } }
        }
    }

    private func recoveryCodeView(_ code: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Your recovery code").font(.subheadline.weight(.medium)).foregroundColor(Theme.textPrimary)
            muted("Write it down. It's shown once and opens your chats if you lose every device.")
            Text(code).font(.system(.body, design: .monospaced)).textSelection(.enabled).foregroundColor(Theme.textPrimary)
                .accessibilityIdentifier("e2eRecoveryCode")
            Button("I saved it") { e2e.recoveryCodeSaved() }
        }
    }

    @ViewBuilder private var devicesRows: some View {
        ForEach(e2e.activeDevices, id: \.deviceId) { d in
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(d.me ? "\(d.label) (this device)" : d.label).font(.caption).foregroundColor(Theme.textPrimary)
                    Text(ChatE2EClient.cryptoLabel(postQuantum: d.postQuantum, label: d.label)).font(.caption2).foregroundColor(Theme.textMuted)
                        .accessibilityIdentifier("e2eDeviceCrypto")
                }
                Spacer()
                if !d.me {
                    Button("Remove", role: .destructive) { removing = (d.deviceId, d.label) }.font(.caption).disabled(busy)
                }
            }
        }
    }

    @ViewBuilder private var passkeyRows: some View {
        let summaries = e2e.passkeySummaries
        Divider().overlay(Theme.border)
        Text("Recovery passkeys").font(.subheadline.weight(.medium)).foregroundColor(Theme.textPrimary)
        ForEach(summaries, id: \.credentialId) { p in
            HStack {
                Text(ChatE2EClient.passkeyLabel(p.credentialId) + (p.coversCurrentKey ? "" : " (older chats only)")).font(.caption).foregroundColor(Theme.textMuted)
                Spacer()
                Button("Remove", role: .destructive) { run { try await e2e.removePasskey(credentialId: p.credentialId) } }
                    .font(.caption).disabled(busy)
            }
        }
        Button(summaries.contains { !$0.coversCurrentKey } ? "Update passkey recovery" : "Set up passkey recovery") { setUpPasskey() }
            .disabled(busy)
        if offerNewPasskey {
            Button("Add a recovery passkey") { addPasskeyThenSetUp() }
                .disabled(busy)
                .accessibilityIdentifier("e2eAddRecoveryPasskey")
        }
    }

    private func muted(_ s: String) -> some View {
        Text(s).font(.caption).foregroundColor(Theme.textMuted)
    }

    private func load() async {
        do {
            try e2e.load(userId: userId)
            try await e2e.refresh()
            myCode = e2e.phase == .needsApproval ? try e2e.mySafetyCode() : nil
            pending = e2e.pendingDevices()
        } catch {
            note = "Couldn't reach your account."
        }
    }

    private func run(_ op: @escaping @MainActor () async throws -> Void) {
        busy = true
        note = nil
        info = nil
        Task { @MainActor in
            defer { busy = false }
            do {
                try await op()
                await load()
            } catch {
                let m = Self.message(error)
                note = m.isEmpty ? nil : m
            }
        }
    }

    private func turnOn() {
        run {
            // No new code: the account's key already existed (made earlier here or on another device).
            if try await e2e.enable() == nil, e2e.pendingRecoveryCode == nil {
                info = "Turned on with your existing key. Lost its recovery code? Make a new one below."
            }
        }
    }

    /// After a rotation: recovery passkeys don't get the new key until they're asked again.
    private func passkeyInfo() {
        if ChatE2EFeature.passkeyRecoverySupported, !(e2e.status?.passkeys ?? []).isEmpty {
            info = "Recovery passkeys now open older chats only. Tap Update passkey recovery."
        }
    }

    private func setUpPasskey() {
        guard #available(iOS 18.0, *) else { return }
        run {
            // Only this account's own passkeys are offered (another account's on this iPhone isn't).
            let allowed = try await e2e.accountPasskeyIds()
            let salt = ChatE2ECrypto.randomBytes(ChatE2ECrypto.prfBytes)
            do {
                let out = try await PasskeyPRF.shared.evaluate(salt: salt, allowed: allowed)
                try await e2e.setUpPasskey(credentialId: out.credentialID, prf: out.prf, salt: salt)
                offerNewPasskey = false
            } catch PasskeyPRF.Failure.unsupported {
                offerNewPasskey = true
                throw PasskeyPRF.Failure.unsupported
            }
        }
    }

    /// Make a passkey that asks for PRF at creation (iCloud Keychain, or a provider such as Dashlane
    /// that supports it for new passkeys), then set up recovery: pick the new passkey in the sheet.
    private func addPasskeyThenSetUp() {
        guard #available(iOS 18.0, *) else { return }
        note = nil
        run {
            try await PasskeyManager.shared.enroll()
            offerNewPasskey = false
            info = "Passkey added. Tap Set up passkey recovery and pick the new one."
        }
    }

    private func recoverWithPasskey() {
        guard #available(iOS 18.0, *) else { return }
        run {
            let salts = try await e2e.passkeyRecoveryRequest()
            let out = try await PasskeyPRF.shared.evaluate(saltsByCredential: salts)
            try await e2e.recover(credentialId: out.credentialID, prf: out.prf)
        }
    }

    static func message(_ error: Error) -> String {
        switch error {
        case ChatE2EError.badRecoveryCode: return "That recovery code didn't work."
        case ChatE2EError.badPasskey, ChatE2EClientError.passkeyNotSetUp: return "That passkey isn't set up for recovery."
        case ChatE2EClientError.passkeyCoversOlderKeysOnly: return "That opened older chats only. Approve this iPhone from another device."
        case ChatE2EClientError.noAccountPasskey: return "This account has no passkey yet. Add one, then set up passkey recovery."
        case ChatE2EClientError.needsApproval: return "Approve this iPhone from another device, or use your recovery code."
        default:
            if #available(iOS 18.0, *), let f = error as? PasskeyPRF.Failure {
                switch f {
                case .unsupported: return "That passkey can't unlock chats: it was made without the encryption option. Add a recovery passkey below, then pick it."
                case .cancelled: return ""
                default: break
                }
            }
            return "That didn't work. Try again."
        }
    }
}
