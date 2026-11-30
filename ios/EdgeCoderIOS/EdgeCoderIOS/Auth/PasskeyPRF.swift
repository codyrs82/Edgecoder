import AuthenticationServices
import CryptoKit
import Foundation
import UIKit

/// Asks a passkey for its PRF output (the WebAuthn `prf` extension; iOS 18+) for end-to-end
/// encrypted chat recovery (docs/chat-e2e.md, ChatE2EClient). Nothing is sent to the portal from
/// here: the assertion isn't a sign-in, its challenge is random and only the PRF output is used,
/// as a key-encryption key that never leaves this iPhone.
@available(iOS 18.0, *)
@MainActor
final class PasskeyPRF: NSObject {
    static let shared = PasskeyPRF()

    enum Failure: Error, Equatable {
        /// The passkey answered without a PRF output (a provider or passkey that doesn't support it).
        case unsupported
        case alreadyInProgress
        case cancelled
        case failed
    }

    struct Output {
        let credentialID: Data
        let prf: Data
    }

    private var pending: CheckedContinuation<Output, Error>?
    private var controller: ASAuthorizationController?

    /// One of the signed-in account's passkeys (`allowed`, from the portal), with one salt (setting
    /// up passkey recovery). Never empty: an empty list would offer every passkey for this site,
    /// another account's included.
    func evaluate(salt: Data, allowed: [Data]) async throws -> Output {
        guard !allowed.isEmpty else { throw Failure.failed }
        return try await run(allowed: allowed, input: .inputValues(.init(saltInput1: salt)))
    }

    /// One of these passkeys, each with its own salt (recovering).
    func evaluate(saltsByCredential: [Data: Data]) async throws -> Output {
        let per = saltsByCredential.mapValues { ASAuthorizationPublicKeyCredentialPRFAssertionInput.InputValues(saltInput1: $0) }
        return try await run(allowed: Array(saltsByCredential.keys), input: .perCredentialInputValues(per))
    }

    private func run(allowed: [Data], input: ASAuthorizationPublicKeyCredentialPRFAssertionInput) async throws -> Output {
        guard pending == nil else { throw Failure.alreadyInProgress }
        let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: APIClient.shared.config.relyingPartyId)
        let request = provider.createCredentialAssertionRequest(challenge: ChatE2ECrypto.randomBytes(32))
        request.userVerificationPreference = .required
        request.allowedCredentials = allowed.map { ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: $0) }
        request.prf = input
        return try await withCheckedThrowingContinuation { continuation in
            pending = continuation
            let c = ASAuthorizationController(authorizationRequests: [request])
            c.delegate = self
            c.presentationContextProvider = self
            controller = c
            c.performRequests()
        }
    }

    private func finish(_ result: Result<Output, Error>) {
        let p = pending
        pending = nil
        controller = nil
        p?.resume(with: result)
    }
}

@available(iOS 18.0, *)
extension PasskeyPRF: ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    nonisolated func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        MainActor.assumeIsolated {
            let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
            return windows.first { $0.isKeyWindow } ?? windows.first ?? ASPresentationAnchor()
        }
    }

    nonisolated func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        MainActor.assumeIsolated {
            guard let credential = authorization.credential as? ASAuthorizationPlatformPublicKeyCredentialAssertion else {
                return finish(.failure(Failure.failed))
            }
            guard let prf = credential.prf else { return finish(.failure(Failure.unsupported)) }
            let bytes = prf.first.withUnsafeBytes { Data($0) }
            guard bytes.count == ChatE2ECrypto.prfBytes else { return finish(.failure(Failure.unsupported)) }
            finish(.success(Output(credentialID: credential.credentialID, prf: bytes)))
        }
    }

    nonisolated func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        MainActor.assumeIsolated {
            let cancelled = (error as? ASAuthorizationError)?.code == .canceled
            finish(.failure(cancelled ? Failure.cancelled : Failure.failed))
        }
    }
}
