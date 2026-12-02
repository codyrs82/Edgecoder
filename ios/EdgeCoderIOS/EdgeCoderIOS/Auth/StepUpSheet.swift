import SwiftUI
import UIKit

/// Shows the step-up sheet over whatever is on screen (a Code session, a bit's sheet) when a portal
/// call answers 403 step_up_required (Core/StepUp.swift). Calls that ask at the same time share one
/// sheet and its answer.
@MainActor
final class StepUpCoordinator {
    static let shared = StepUpCoordinator()

    private var inflight: Task<Bool, Never>?

    /// Hooks the sheet into every APIClient call.
    static func install() {
        StepUp.confirm = { challenge in await StepUpCoordinator.shared.confirm(challenge) }
    }

    func confirm(_ challenge: StepUpChallenge) async -> Bool {
        if let inflight { return await inflight.value }
        let task = Task { await self.show(challenge) }
        inflight = task
        let ok = await task.value
        inflight = nil
        return ok
    }

    private func show(_ challenge: StepUpChallenge) async -> Bool {
        guard let top = Self.topViewController() else { return false }
        return await withCheckedContinuation { continuation in
            let once = Once()
            weak var hostRef: UIViewController?
            let finish: (Bool) -> Void = { ok in
                guard once.claim() else { return }
                if let host = hostRef, host.presentingViewController != nil, !host.isBeingDismissed {
                    host.dismiss(animated: true)
                }
                continuation.resume(returning: ok)
            }
            let host = UIHostingController(rootView: StepUpSheetView(challenge: challenge, verifier: .app, done: finish))
            hostRef = host
            host.view.backgroundColor = UIColor(Theme.bgSurface)
            if let sheet = host.sheetPresentationController {
                sheet.detents = [.medium(), .large()]
                sheet.prefersGrabberVisible = true
            }
            top.present(host, animated: true)
        }
    }

    private static func topViewController() -> UIViewController? {
        let windows = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
        var top = (windows.first { $0.isKeyWindow } ?? windows.first)?.rootViewController
        while let next = top?.presentedViewController, !next.isBeingDismissed { top = next }
        return top
    }

    private final class Once {
        private var done = false
        func claim() -> Bool {
            if done { return false }
            done = true
            return true
        }
    }
}

/// Passkey, or a 6-digit authenticator code (autofilled from Passwords), or a recovery code.
struct StepUpSheetView: View {
    let challenge: StepUpChallenge
    let verifier: StepUpVerifier
    let done: (Bool) -> Void

    @Environment(\.openURL) private var openURL
    @State private var code = ""
    @State private var useRecovery = false
    @State private var busy = false
    @State private var error: String?
    @FocusState private var codeFocused: Bool

    private var canUseCode: Bool { challenge.hasAuthenticator || challenge.hasRecoveryCode }
    /// Recovery codes only: the field starts as one.
    private var recoveryMode: Bool { useRecovery || !challenge.hasAuthenticator }
    private var codeReady: Bool {
        let c = StepUpVerifier.normalized(code, recovery: recoveryMode)
        return recoveryMode ? c.count >= 8 : (c.count == 6 && c.allSatisfy(\.isNumber))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 10) {
                Image(systemName: "lock.shield.fill").foregroundColor(Theme.accent)
                Text("Confirm it's you").font(.headline).foregroundColor(Theme.textPrimary)
                Spacer()
                Button("Cancel") { done(false) }
                    .font(.subheadline)
                    .foregroundColor(Theme.textSecondary)
            }
            Text(challenge.message)
                .font(.subheadline)
                .foregroundColor(Theme.textSecondary)
                .fixedSize(horizontal: false, vertical: true)

            if !challenge.hasFactor {
                Button {
                    // Settings > Profile on the web: passkeys and the authenticator app.
                    if let url = URL(string: "/portal/settings#profile", relativeTo: APIClient.shared.config.portalBaseURL) { openURL(url.absoluteURL) }
                    done(false)
                } label: {
                    Label("Add a passkey or authenticator", systemImage: "safari")
                }
                .buttonStyle(StepUpButtonStyle(primary: true))
            } else {
                if challenge.hasPasskey {
                    Button { Task { await usePasskey() } } label: {
                        Label("Use passkey", systemImage: "person.badge.key.fill")
                    }
                    .buttonStyle(StepUpButtonStyle(primary: true))
                    .disabled(busy)
                }
                if canUseCode { codeSection }
            }

            if let error {
                Text(error).font(.footnote).foregroundColor(Theme.red).fixedSize(horizontal: false, vertical: true)
            }
            if busy { ProgressView().frame(maxWidth: .infinity) }
            Spacer(minLength: 0)
        }
        .padding(20)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.bgSurface.ignoresSafeArea())
        .onDisappear { done(false) }
        .onAppear { if canUseCode && !challenge.hasPasskey { codeFocused = true } }
    }

    @ViewBuilder
    private var codeSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Group {
                    if recoveryMode {
                        TextField("Recovery code", text: $code)
                            .keyboardType(.asciiCapable)
                            .textContentType(nil)
                    } else {
                        TextField("6-digit code", text: $code)
                            .keyboardType(.numberPad)
                            .textContentType(.oneTimeCode)
                    }
                }
                .font(.body.monospacedDigit())
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .focused($codeFocused)
                .submitLabel(.go)
                .onSubmit { if codeReady { Task { await submitCode() } } }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(Theme.bgInput)
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.borderControl, lineWidth: 1))
                .clipShape(RoundedRectangle(cornerRadius: 10))
                .onChange(of: code) { _, _ in
                    error = nil
                    // A full authenticator code (typed or autofilled) goes at once.
                    if !recoveryMode && codeReady && !busy { Task { await submitCode() } }
                }

                Button("Verify") { Task { await submitCode() } }
                    .buttonStyle(StepUpButtonStyle(primary: !challenge.hasPasskey, fill: false))
                    .disabled(!codeReady || busy)
            }
            if challenge.hasAuthenticator && challenge.hasRecoveryCode {
                Button(useRecovery ? "Use the authenticator code" : "Use a recovery code") {
                    useRecovery.toggle()
                    code = ""
                    error = nil
                    codeFocused = true
                }
                .font(.footnote)
                .foregroundColor(Theme.accent)
            }
        }
    }

    private func submitCode() async {
        guard !busy, codeReady else { return }
        busy = true
        defer { busy = false }
        do {
            try await verifier.verify(code: StepUpVerifier.normalized(code, recovery: recoveryMode))
            done(true)
        } catch {
            code = ""
            self.error = error.localizedDescription
        }
    }

    private func usePasskey() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        error = nil
        do {
            let assertion = try await PasskeyManager.shared.assertion(optionsPath: StepUpVerifier.passkeyOptionsPath)
            try await verifier.verifyPasskey(assertion)
            done(true)
        } catch PasskeyError.cancelled {
            // Closed the passkey sheet: stay here so a code can be used instead.
        } catch {
            self.error = error.localizedDescription
        }
    }
}

private struct StepUpButtonStyle: ButtonStyle {
    var primary: Bool
    var fill: Bool = true

    func makeBody(configuration: Configuration) -> some View {
        Styled(configuration: configuration, primary: primary, fill: fill)
    }

    private struct Styled: View {
        let configuration: Configuration
        let primary: Bool
        let fill: Bool
        @Environment(\.isEnabled) private var isEnabled

        var body: some View {
            configuration.label
            .font(.subheadline.weight(.semibold))
            .frame(maxWidth: fill ? .infinity : nil)
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .foregroundColor(primary ? Theme.onAccent : Theme.textPrimary)
            .background(primary ? Theme.accent : Theme.bgElevated)
            .clipShape(RoundedRectangle(cornerRadius: 10))
            .opacity(!isEnabled ? 0.45 : configuration.isPressed ? 0.8 : 1)
        }
    }
}
