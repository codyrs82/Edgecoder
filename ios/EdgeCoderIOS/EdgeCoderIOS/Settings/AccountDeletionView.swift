import SwiftUI

/// The portal's answer for GET /portal/api/account/deletion (routes/account-deletion.ts).
struct AccountDeletionStatus: Decodable, Equatable {
    struct Scheduled: Decodable, Equatable {
        let executeAfterMs: Double
        let started: Bool
    }
    struct Methods: Decodable, Equatable {
        let password: Bool
        let passkey: Bool
        let emailCode: Bool
    }
    let scheduled: Scheduled?
    let allowed: Bool
    let methods: Methods
}

/// Self-serve account deletion: re-auth (passkey, emailed code or password), confirm, then a
/// 7-day grace period the user can cancel. Replaces the support email request.
@MainActor
final class AccountDeletionModel: ObservableObject {
    enum Proof {
        case password(String)
        case emailCode(String)
        case passkey(PasskeyRequests.AssertionBody)
    }

    @Published var status: AccountDeletionStatus?
    @Published var message = ""
    @Published var busy = false
    @Published var codeSent = false

    private let api = APIClient.shared
    private var base: URL { api.config.portalBaseURL }

    /// `message` from the portal's JSON refusal, or a short fallback.
    static func text(from data: Data, fallback: String) -> String {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return fallback }
        return (object["message"] as? String) ?? (object["detail"] as? String) ?? fallback
    }

    func load() async {
        do {
            let (code, data) = try await api.requestRaw(baseURL: base, path: "/portal/api/account/deletion")
            if (200...299).contains(code) { status = try JSONDecoder().decode(AccountDeletionStatus.self, from: data) }
            else { message = Self.text(from: data, fallback: "Couldn't load. Try again.") }
        } catch {
            message = "Couldn't reach EdgeCoder. Try again."
        }
    }

    func sendCode() async {
        busy = true
        defer { busy = false }
        do {
            let (code, data) = try await api.requestRaw(baseURL: base, path: "/portal/api/account/deletion/email-code", method: "POST", body: [String: String]())
            if (200...299).contains(code) { codeSent = true; message = "Code sent to your email." }
            else { message = Self.text(from: data, fallback: "Couldn't send the code.") }
        } catch {
            message = "Couldn't reach EdgeCoder. Try again."
        }
    }

    func passkeyProof() async -> Proof? {
        do {
            return .passkey(try await PasskeyManager.shared.assertion(optionsPath: "/portal/api/account/deletion/passkey-options"))
        } catch {
            message = "Passkey confirmation didn't complete."
            return nil
        }
    }

    /// Schedules the deletion. True when the portal accepted it.
    func confirm(_ proof: Proof) async -> Bool {
        struct PasswordBody: Encodable { let method = "password"; let password: String; let confirm = true }
        struct CodeBody: Encodable { let method = "email_code"; let code: String; let confirm = true }
        struct PasskeyBody: Encodable { let method = "passkey"; let passkey: PasskeyRequests.AssertionBody; let confirm = true }
        busy = true
        defer { busy = false }
        let body: Encodable
        switch proof {
        case .password(let p): body = PasswordBody(password: p)
        case .emailCode(let c): body = CodeBody(code: c)
        case .passkey(let a): body = PasskeyBody(passkey: a)
        }
        do {
            let (code, data) = try await api.requestRaw(baseURL: base, path: "/portal/api/account/deletion", method: "POST", body: body)
            guard (200...299).contains(code) else {
                message = Self.text(from: data, fallback: "Couldn't delete the account.")
                return false
            }
            message = ""
            await load()
            return true
        } catch {
            message = "Couldn't reach EdgeCoder. Try again."
            return false
        }
    }

    func cancel() async {
        busy = true
        defer { busy = false }
        do {
            let (code, data) = try await api.requestRaw(baseURL: base, path: "/portal/api/account/deletion/cancel", method: "POST", body: [String: String]())
            if (200...299).contains(code) { message = "Deletion cancelled."; await load() }
            else { message = Self.text(from: data, fallback: "Couldn't cancel.") }
        } catch {
            message = "Couldn't reach EdgeCoder. Try again."
        }
    }
}

struct AccountDeletionView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @StateObject private var model = AccountDeletionModel()
    @State private var password = ""
    @State private var code = ""
    @State private var understood = false
    @State private var done = false

    private var portalURL: URL { APIClient.shared.config.portalBaseURL }

    var body: some View {
        NavigationStack {
            Form {
                if let status = model.status {
                    if let scheduled = status.scheduled {
                        scheduledSection(scheduled)
                    } else if !status.allowed {
                        Section { Text("Admin accounts can't be deleted here.") }
                    } else {
                        requestSections(status)
                    }
                } else {
                    Section { ProgressView() }
                }
                if !model.message.isEmpty {
                    Section { Text(model.message).font(.footnote).foregroundColor(Theme.textSecondary) }
                }
            }
            .navigationTitle(done ? "Deletion scheduled" : "Delete account")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(done ? "Done" : "Close") { dismiss() } }
            }
            .task { await model.load() }
        }
    }

    private func scheduledSection(_ s: AccountDeletionStatus.Scheduled) -> some View {
        Section {
            if s.started {
                Text("Your account is being deleted.")
            } else {
                Text("Your account will be deleted on \(Date(timeIntervalSince1970: s.executeAfterMs / 1000).formatted(date: .abbreviated, time: .shortened)). We emailed you a link to cancel.")
                Button("Cancel deletion") { Task { await model.cancel(); done = false } }
                    .disabled(model.busy)
            }
        }
    }

    @ViewBuilder
    private func requestSections(_ status: AccountDeletionStatus) -> some View {
        Section {
            Label("Unspent cSats are lost. Withdraw first.", systemImage: "bitcoinsign.circle")
            Label("Your machines are unenrolled and cloud workspaces destroyed.", systemImage: "desktopcomputer")
            Label("Chats, bits, keys and sign-ins are deleted.", systemImage: "trash")
            Button("Withdraw on the web") { openURL(portalURL.appending(path: "/portal/settings/plan")) }
        } footer: {
            Text("Deleted 7 days after you confirm. You can cancel until then.")
        }

        Section {
            Toggle("I understand this can't be undone after 7 days.", isOn: $understood)
        }

        Section("Confirm it's you") {
            if status.methods.passkey {
                Button {
                    Task {
                        if let proof = await model.passkeyProof(), await model.confirm(proof) { done = true }
                    }
                } label: { Label("Delete with passkey", systemImage: "faceid") }
                .disabled(!understood || model.busy)
            }
            if status.methods.emailCode {
                if model.codeSent {
                    TextField("6-digit code", text: $code)
                        .keyboardType(.numberPad)
                        .textContentType(.oneTimeCode)
                    Button("Delete with code", role: .destructive) {
                        Task { if await model.confirm(.emailCode(code.trimmingCharacters(in: .whitespaces))) { done = true } }
                    }
                    .disabled(!understood || code.trimmingCharacters(in: .whitespaces).count < 6 || model.busy)
                } else {
                    Button("Email me a code") { Task { await model.sendCode() } }
                        .disabled(model.busy)
                }
            }
            if status.methods.password {
                SecureField("Password", text: $password)
                    .textContentType(.password)
                Button("Delete with password", role: .destructive) {
                    Task {
                        let ok = await model.confirm(.password(password))
                        password = ""
                        if ok { done = true }
                    }
                }
                .disabled(!understood || password.isEmpty || model.busy)
            }
        }
    }
}
