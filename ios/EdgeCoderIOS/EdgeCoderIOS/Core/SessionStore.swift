import Foundation

@MainActor
final class SessionStore: ObservableObject {
    @Published var user: PortalUser?
    @Published var loading = false
    @Published var lastError: String?

    var isAuthenticated: Bool {
        user != nil
    }

    func refreshSession() async {
        loading = true
        defer { loading = false }
        do {
            struct MePayload: Codable {
                let user: PortalUser
            }
            let me: MePayload = try await APIClient.shared.request(
                baseURL: APIClient.shared.config.portalBaseURL,
                path: "/me",
                method: "GET"
            )
            user = me.user
            lastError = nil
            shareSessionWithExtension(userId: me.user.userId)
        } catch is CancellationError {
            // Ignore task cancellations to preserve current auth state.
            return
        } catch {
            user = nil
            lastError = error.localizedDescription
        }
    }

    func clear() {
        user = nil
        ShareSession.clear()
    }

    /// The share extension sends files to your chats with this account's portal session, kept in
    /// the keychain group the two share (ShareHandoff). Written on every sign-in and launch (so a
    /// sign-in from before this version is shared too); removed on sign-out.
    private func shareSessionWithExtension(userId: String) {
        let base = APIClient.shared.config.portalBaseURL
        guard let token = ShareHandoff.sessionToken(in: HTTPCookieStorage.shared.cookies(for: base) ?? []) else {
            ShareSession.clear()
            return
        }
        ShareSession.save(ShareSession(token: token, userId: userId, portal: base.absoluteString))
    }
}
