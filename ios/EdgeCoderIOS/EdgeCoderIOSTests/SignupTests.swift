import XCTest

/// Create account in the login sheet: the form checks, the request sent, and the portal's answers
/// worded as the desktop app words them (desktop/src/lib/api.ts SIGNUP_MESSAGES).
final class SignupTests: XCTestCase {
    var client: APIClient!

    override func setUp() {
        super.setUp()
        StepUpPortalProtocol.reset()
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StepUpPortalProtocol.self]
        let session = URLSession(configuration: config)
        client = APIClient(config: .current, session: session, rawSession: session)
    }

    private func answer(_ status: Int, _ body: String) {
        StepUpPortalProtocol.answers["/auth/signup"] = [.init(status: status, body: body)]
    }

    func testFormChecks() {
        XCTAssertEqual(
            Signup.validationMessage(email: "a@b.co", password: "12345678", acceptedTerms: false),
            "To create an account, agree to the Terms, Privacy Policy and Acceptable Use Policy."
        )
        XCTAssertEqual(
            Signup.validationMessage(email: "a@b.co", password: "1234567", acceptedTerms: true),
            "Check the email address, and use a password of at least 8 characters."
        )
        XCTAssertNotNil(Signup.validationMessage(email: "not-an-email", password: "12345678", acceptedTerms: true))
        XCTAssertNotNil(Signup.validationMessage(email: "a@b", password: "12345678", acceptedTerms: true))
        XCTAssertNil(Signup.validationMessage(email: " a@b.co ", password: "12345678", acceptedTerms: true))
    }

    func testMessagesMatchDesktop() {
        XCTAssertEqual(Signup.message(forCode: "email_already_registered", status: 409), "An account with this email already exists.")
        XCTAssertEqual(Signup.message(forCode: "email_not_allowed", status: 400), "That email address can't be used for an account.")
        XCTAssertEqual(Signup.message(forCode: "rate_limited", status: 429), "Too many attempts. Wait a minute and try again.")
        XCTAssertEqual(Signup.message(forCode: "Too Many Requests", status: 429), "Too many attempts. Wait a minute and try again.")
        XCTAssertEqual(Signup.message(forCode: nil, status: 400), "Check the email address, and use a password of at least 8 characters.")
        XCTAssertEqual(Signup.message(forCode: nil, status: 500), "Couldn't create the account. Try again.")
        XCTAssertEqual(Signup.successMessage, "Check your email to get 500 free cSats.")
    }

    func testCreatedSendsTrimmedEmailAndAcceptTerms() async throws {
        answer(200, #"{"ok":true,"userId":"u1","sessionToken":"t","user":{"userId":"u1","email":"a@b.co","displayName":null,"emailVerified":false},"emailVerification":"sent","termsVersion":"1"}"#)
        let outcome = await Signup.submit(email: "  a@b.co ", password: "correct horse", acceptedTerms: true, api: client)
        XCTAssertEqual(outcome, .created)
        let sent = try XCTUnwrap(StepUpPortalProtocol.requests.last)
        XCTAssertEqual(sent.path, "/auth/signup")
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: sent.body) as? [String: Any])
        XCTAssertEqual(json["email"] as? String, "a@b.co")
        XCTAssertEqual(json["password"] as? String, "correct horse")
        XCTAssertEqual(json["acceptTerms"] as? Bool, true)
    }

    func testAlreadySignedIn() async {
        answer(200, #"{"ok":true,"alreadySignedIn":true,"userId":"u1","user":{"userId":"u1","email":"a@b.co","displayName":null,"emailVerified":true}}"#)
        let outcome = await Signup.submit(email: "a@b.co", password: "12345678", acceptedTerms: true, api: client)
        XCTAssertEqual(outcome, .alreadySignedIn)
    }

    func testPortalRefusalsAreWorded() async {
        answer(409, #"{"error":"email_already_registered"}"#)
        var outcome = await Signup.submit(email: "a@b.co", password: "12345678", acceptedTerms: true, api: client)
        XCTAssertEqual(outcome, .failed("An account with this email already exists."))

        answer(429, #"{"statusCode":429,"error":"rate_limited","retryAfter":"1 minute"}"#)
        outcome = await Signup.submit(email: "a@b.co", password: "12345678", acceptedTerms: true, api: client)
        XCTAssertEqual(outcome, .failed("Too many attempts. Wait a minute and try again."))

        answer(400, #"{"error":"invalid_request","issues":[{"path":["email"],"code":"invalid_string"}]}"#)
        outcome = await Signup.submit(email: "a@b.co", password: "12345678", acceptedTerms: true, api: client)
        XCTAssertEqual(outcome, .failed("Check the email address, and use a password of at least 8 characters."))
    }

    func testSuccessStatusWithoutOkFails() async {
        answer(200, #"{"userId":"u1"}"#)
        var outcome = await Signup.submit(email: "a@b.co", password: "12345678", acceptedTerms: true, api: client)
        XCTAssertEqual(outcome, .failed("Couldn't create the account. Try again."))

        answer(200, "not json")
        outcome = await Signup.submit(email: "a@b.co", password: "12345678", acceptedTerms: true, api: client)
        XCTAssertEqual(outcome, .failed("Couldn't create the account. Try again."))
    }

    func testTermsNotCheckedSendsNothing() async {
        let outcome = await Signup.submit(email: "a@b.co", password: "12345678", acceptedTerms: false, api: client)
        XCTAssertEqual(outcome, .failed("To create an account, agree to the Terms, Privacy Policy and Acceptable Use Policy."))
        XCTAssertTrue(StepUpPortalProtocol.requests.isEmpty)
    }
}
