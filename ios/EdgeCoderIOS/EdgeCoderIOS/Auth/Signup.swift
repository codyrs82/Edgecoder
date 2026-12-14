import Foundation

/// Creating an account from the app: POST /auth/signup on the portal (src/portal/routes/auth.ts).
/// A successful sign-up also signs in (the portal sets the session cookie). Error wording matches
/// the desktop app's SIGNUP_MESSAGES (desktop/src/lib/api.ts).
enum Signup {
    static let minPasswordLength = 8
    static let successMessage = "Check your email to get 500 free cSats."

    /// Shown on the sign-in form when the account was made but its session could not be picked up.
    static let signInAfterCreateMessage = "Account created. Sign in with your email and password."

    static let alreadyRegisteredMessage = "An account with this email already exists."

    static let messages: [String: String] = [
        "email_already_registered": alreadyRegisteredMessage,
        "terms_not_accepted": "To create an account, agree to the Terms, Privacy Policy and Acceptable Use Policy.",
        "rate_limited": "Too many attempts. Wait a minute and try again.",
        "email_not_allowed": "That email address can't be used for an account.",
        "invalid_request": "Check the email address, and use a password of at least 8 characters.",
    ]

    /// The friendly line for a portal answer: its error code, else the HTTP status.
    static func message(forCode code: String?, status: Int) -> String {
        if let code, let text = messages[code] { return text }
        if status == 429 { return messages["rate_limited"]! }
        if status == 400 { return messages["invalid_request"]! }
        return "Couldn't create the account. Try again."
    }

    /// Checked before sending; nil when the form can go.
    static func validationMessage(email: String, password: String, acceptedTerms: Bool) -> String? {
        if !acceptedTerms { return messages["terms_not_accepted"] }
        if !looksLikeEmail(email) || password.count < minPasswordLength { return messages["invalid_request"] }
        return nil
    }

    static func looksLikeEmail(_ raw: String) -> Bool {
        let email = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = email.split(separator: "@", omittingEmptySubsequences: false)
        guard parts.count == 2, !parts[0].isEmpty, !email.contains(" ") else { return false }
        let domain = parts[1]
        return domain.contains(".") && !domain.hasPrefix(".") && !domain.hasSuffix(".")
    }

    struct Body: Encodable, Equatable {
        let email: String
        let password: String
        let acceptTerms: Bool
    }

    private struct Answer: Decodable {
        let ok: Bool?
        let error: String?
        let alreadySignedIn: Bool?
    }

    enum Outcome: Equatable {
        case created
        /// This app was already signed in to that very account.
        case alreadySignedIn
        case failed(String)
    }

    static func submit(email: String, password: String, acceptedTerms: Bool, api: APIClient) async -> Outcome {
        if let problem = validationMessage(email: email, password: password, acceptedTerms: acceptedTerms) {
            return .failed(problem)
        }
        let body = Body(email: email.trimmingCharacters(in: .whitespacesAndNewlines), password: password, acceptTerms: true)
        do {
            let (status, data) = try await api.requestRaw(
                baseURL: api.config.portalBaseURL, path: "/auth/signup", method: "POST", body: body, stepUp: false
            )
            let answer = try? JSONDecoder().decode(Answer.self, from: data)
            guard (200...299).contains(status), answer?.ok == true else {
                return .failed(message(forCode: answer?.error, status: status))
            }
            return answer?.alreadySignedIn == true ? .alreadySignedIn : .created
        } catch let error as APIClientError {
            return .failed(error.errorDescription ?? "Couldn't create the account. Try again.")
        } catch {
            return .failed("Couldn't reach EdgeCoder. Check your connection and try again.")
        }
    }
}
