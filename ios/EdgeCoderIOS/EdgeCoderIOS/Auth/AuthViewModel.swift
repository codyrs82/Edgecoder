import Foundation
import os

/// Sign-in for the Settings account card and the login sheet: passkey, email and password, sign-out.
/// No account creation here (App Store Review Guideline 5.1.1(v)); accounts are made on edgecoder.io.
@MainActor
final class AuthViewModel: ObservableObject {
    @Published var email = ""
    @Published var password = ""
    @Published var statusMessage = ""
    @Published var isLoading = false

    private func displayMessage(for error: Error) -> String {
        if let passkey = error as? PasskeyError {
            return passkey.errorDescription ?? "Passkey request failed."
        }
        let raw = error.localizedDescription
        if raw.contains("passkey_not_registered") { return "No passkey is enrolled for this email yet." }
        if raw.contains("user_not_found") { return "No account found for that email." }
        if raw.contains("expected string, received undefined") && raw.contains("\"email\"") {
            return "Passkey login currently needs an email on the deployed server. Enter email first, or deploy the latest backend update."
        }
        if raw.contains("passkey_login_failed") { return "Passkey sign-in failed. Add a new passkey on edgecoder.io." }
        return raw
    }

    private let api = APIClient.shared

    func login(sessionStore: SessionStore) async {
        isLoading = true
        defer { isLoading = false }
        struct LoginBody: Encodable {
            let email: String
            let password: String
        }
        do {
            _ = try await api.request(
                baseURL: api.config.portalBaseURL,
                path: "/auth/login",
                method: "POST",
                body: LoginBody(email: email.trimmingCharacters(in: .whitespacesAndNewlines), password: password)
            ) as AuthResponse
            await sessionStore.refreshSession()
            statusMessage = sessionStore.isAuthenticated
                ? "Login successful."
                : "Login response received, but session was not established. Try again."
        } catch {
            statusMessage = displayMessage(for: error)
        }
    }

    func logout(sessionStore: SessionStore) async {
        isLoading = true
        defer { isLoading = false }
        do {
            _ = try await api.request(
                baseURL: api.config.portalBaseURL,
                path: "/auth/logout",
                method: "POST",
                body: ["ok": true]
            ) as EmptyResponse
            sessionStore.clear()
            statusMessage = "Logged out."
        } catch {
            statusMessage = displayMessage(for: error)
        }
    }

    func loginWithPasskey(sessionStore: SessionStore) async {
        isLoading = true
        defer { isLoading = false }
        statusMessage = ""
        do {
            let trimmedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
            let knownEmail = sessionStore.user?.email.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let effectiveEmail = trimmedEmail.isEmpty ? knownEmail : trimmedEmail
            try await PasskeyManager.shared.signIn(email: effectiveEmail.isEmpty ? nil : effectiveEmail)
            await sessionStore.refreshSession()
            statusMessage = sessionStore.isAuthenticated
                ? "Logged in with passkey."
                : "Passkey accepted, but app session was not established. Try again."
        } catch {
            PasskeyLog.logger.error("passkey sign-in failed: \(String(describing: error), privacy: .public)")
            statusMessage = displayMessage(for: error)
        }
        if statusMessage.isEmpty {
            statusMessage = "Passkey sign-in did not complete. Try again."
        }
    }
}
