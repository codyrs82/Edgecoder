import XCTest

/// A fake portal that answers each path from a queue (the last answer repeats), recording requests.
final class StepUpPortalProtocol: URLProtocol {
    struct Answer { let status: Int; let body: String }
    static var answers: [String: [Answer]] = [:]
    static var requests: [(path: String, headers: [String: String], body: Data)] = []

    static func reset() { answers = [:]; requests = [] }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let path = request.url?.path ?? ""
        var body = request.httpBody ?? Data()
        if body.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let n = stream.read(&buffer, maxLength: buffer.count)
                if n <= 0 { break }
                body.append(buffer, count: n)
            }
            stream.close()
        }
        Self.requests.append((path, request.allHTTPHeaderFields ?? [:], body))
        var queue = Self.answers[path] ?? []
        let answer = queue.first ?? Answer(status: 404, body: #"{"error":"not_found"}"#)
        if queue.count > 1 { queue.removeFirst(); Self.answers[path] = queue }
        let response = HTTPURLResponse(url: request.url!, statusCode: answer.status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(answer.body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class StepUpTests: XCTestCase {
    static let stepUpBody = #"{"error":"step_up_required","scope":"mac_command","methods":["totp","recovery_code","passkey"],"stepUpSeconds":300,"message":"Confirm it's you (passkey or authenticator code) to send commands to your Mac. It lasts 5 minutes."}"#
    let portal = URL(string: "https://edgecoder.io")!
    let commandPath = "/portal/api/code/mac-1/commands"
    var client: APIClient!

    override func setUp() {
        super.setUp()
        StepUpPortalProtocol.reset()
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StepUpPortalProtocol.self]
        let session = URLSession(configuration: config)
        client = APIClient(config: .current, session: session, rawSession: session)
    }

    // MARK: Parsing

    func testParsesStepUpRequired() throws {
        let c = try XCTUnwrap(StepUpChallenge.parse(status: 403, data: Data(Self.stepUpBody.utf8)))
        XCTAssertEqual(c.scope, "mac_command")
        XCTAssertEqual(c.methods, ["totp", "recovery_code", "passkey"])
        XCTAssertEqual(c.stepUpSeconds, 300)
        XCTAssertEqual(c.minutes, 5)
        XCTAssertTrue(c.hasPasskey && c.hasAuthenticator && c.hasRecoveryCode && c.hasFactor)
        XCTAssertTrue(c.message.hasPrefix("Confirm it's you"))
    }

    func testNoFactorAccountHasEmptyMethods() throws {
        let body = #"{"error":"step_up_required","scope":"full_access","methods":[],"stepUpSeconds":300,"message":"To switch a session to Full access from here, add a passkey or an authenticator app in Settings > Profile first."}"#
        let c = try XCTUnwrap(StepUpChallenge.parse(status: 403, data: Data(body.utf8)))
        XCTAssertEqual(c.scope, "full_access")
        XCTAssertFalse(c.hasFactor)
        XCTAssertTrue(c.message.contains("add a passkey"))
    }

    func testLooseFieldsGetDefaults() throws {
        let c = try XCTUnwrap(StepUpChallenge.parse(status: 403, data: Data(#"{"error":"step_up_required"}"#.utf8)))
        XCTAssertEqual(c.methods, [])
        XCTAssertEqual(c.stepUpSeconds, 300)
        XCTAssertFalse(c.message.isEmpty)
    }

    func testOtherAnswersAreNotStepUps() {
        XCTAssertNil(StepUpChallenge.parse(status: 403, data: Data(#"{"error":"not_your_machine"}"#.utf8)))
        XCTAssertNil(StepUpChallenge.parse(status: 401, data: Data(Self.stepUpBody.utf8)))
        XCTAssertNil(StepUpChallenge.parse(status: 200, data: Data(Self.stepUpBody.utf8)))
        XCTAssertNil(StepUpChallenge.parse(status: 403, data: Data("not json".utf8)))
    }

    func testCodeNormalization() {
        XCTAssertEqual(StepUpVerifier.normalized(" 123 456 ", recovery: false), "123456")
        XCTAssertEqual(StepUpVerifier.normalized(" k3m9-x2p7-q8wd ", recovery: true), "k3m9-x2p7-q8wd")
    }

    func testErrorWording() {
        XCTAssertEqual(StepUpError.from(status: 401, data: Data(#"{"error":"two_factor_code_invalid"}"#.utf8)), .server(code: "two_factor_code_invalid", status: 401))
        XCTAssertTrue(StepUpError.server(code: "two_factor_rate_limited", status: 429).localizedDescription.contains("15 minutes"))
        XCTAssertTrue(StepUpError.server(code: "", status: 500).localizedDescription.contains("500"))
    }

    // MARK: Retry (StepUp.perform)

    func testRetriesOnceAfterAStepUp() async throws {
        var sends = 0
        var asked: [StepUpChallenge] = []
        let r = try await StepUp.perform(confirm: { asked.append($0); return true }) {
            sends += 1
            return sends == 1 ? (403, Data(Self.stepUpBody.utf8)) : (202, Data(#"{"commandId":"cmd-1"}"#.utf8))
        }
        XCTAssertEqual(r.status, 202)
        XCTAssertEqual(sends, 2)
        XCTAssertEqual(asked.map(\.scope), ["mac_command"])
    }

    func testCancelledStepUpReturnsTheRefusalWithoutRetrying() async throws {
        var sends = 0
        let r = try await StepUp.perform(confirm: { _ in false }) {
            sends += 1
            return (403, Data(Self.stepUpBody.utf8))
        }
        XCTAssertEqual(r.status, 403)
        XCTAssertEqual(sends, 1)
    }

    func testRetriesOnlyOnce() async throws {
        var sends = 0
        var asks = 0
        let r = try await StepUp.perform(confirm: { _ in asks += 1; return true }) {
            sends += 1
            return (403, Data(Self.stepUpBody.utf8))
        }
        XCTAssertEqual(r.status, 403)
        XCTAssertEqual(sends, 2)
        XCTAssertEqual(asks, 1)
    }

    func testOtherRefusalsDontAsk() async throws {
        var asks = 0
        let r = try await StepUp.perform(confirm: { _ in asks += 1; return true }) { (403, Data(#"{"error":"not_your_machine"}"#.utf8)) }
        XCTAssertEqual(r.status, 403)
        XCTAssertEqual(asks, 0)
    }

    func testWithoutASheetTheRefusalPassesThrough() async throws {
        var sends = 0
        let r = try await StepUp.perform(confirm: nil) { sends += 1; return (403, Data(Self.stepUpBody.utf8)) }
        XCTAssertEqual(r.status, 403)
        XCTAssertEqual(sends, 1)
    }

    // MARK: APIClient end to end (mock portal)

    func testRequestRawStepsUpWithACodeAndResendsTheSameCommand() async throws {
        StepUpPortalProtocol.answers = [
            commandPath: [.init(status: 403, body: Self.stepUpBody), .init(status: 202, body: #"{"commandId":"cmd-12345678"}"#)],
            StepUpVerifier.codePath: [.init(status: 200, body: #"{"ok":true,"via":"totp"}"#)],
        ]
        let rawSessionClient = client!
        let verifier = StepUpVerifier { path, body in
            try await rawSessionClient.requestRaw(baseURL: self.portal, path: path, method: "POST", body: body, stepUp: false)
        }
        client.stepUpConfirm = { challenge in
            XCTAssertTrue(challenge.hasAuthenticator)
            do { try await verifier.verify(code: "123456"); return true } catch { return false }
        }
        let r = try await client.requestRaw(baseURL: portal, path: commandPath, method: "POST", body: ["action": "message", "sessionId": "s1", "text": "hi"])
        XCTAssertEqual(r.status, 202)
        let reqs = StepUpPortalProtocol.requests
        XCTAssertEqual(reqs.map(\.path), [commandPath, StepUpVerifier.codePath, commandPath])
        // The command is sent again unchanged, and the portal is told this client shows a step-up.
        XCTAssertEqual(reqs[0].body, reqs[2].body)
        XCTAssertEqual(reqs[0].headers[StepUp.clientHeader], "1")
        XCTAssertNil(reqs[1].headers[StepUp.clientHeader])
        XCTAssertEqual(try JSONSerialization.jsonObject(with: reqs[1].body) as? [String: String], ["code": "123456"])
    }

    func testWrongCodeLeavesTheRefusal() async throws {
        StepUpPortalProtocol.answers = [
            commandPath: [.init(status: 403, body: Self.stepUpBody)],
            StepUpVerifier.codePath: [.init(status: 401, body: #"{"error":"two_factor_code_invalid"}"#)],
        ]
        let c = client!
        let verifier = StepUpVerifier { path, body in try await c.requestRaw(baseURL: self.portal, path: path, method: "POST", body: body, stepUp: false) }
        var shown: String?
        client.stepUpConfirm = { _ in
            do { try await verifier.verify(code: "000000"); return true } catch { shown = error.localizedDescription; return false }
        }
        let r = try await client.requestRaw(baseURL: portal, path: commandPath, method: "POST", body: ["action": "message"])
        XCTAssertEqual(r.status, 403)
        XCTAssertEqual(StepUpPortalProtocol.requests.map(\.path), [commandPath, StepUpVerifier.codePath])
        XCTAssertEqual(shown, StepUpError.server(code: "two_factor_code_invalid", status: 401).localizedDescription)
    }

    func testTypedRequestRetriesAndShowsThePortalMessageWhenCancelled() async throws {
        struct Accepted: Decodable { let commandId: String }
        StepUpPortalProtocol.answers = [commandPath: [.init(status: 403, body: Self.stepUpBody), .init(status: 200, body: #"{"commandId":"cmd-1"}"#)]]
        client.stepUpConfirm = { _ in true }
        let ok: Accepted = try await client.request(baseURL: portal, path: commandPath, method: "POST", body: ["action": "message"])
        XCTAssertEqual(ok.commandId, "cmd-1")

        StepUpPortalProtocol.reset()
        StepUpPortalProtocol.answers = [commandPath: [.init(status: 403, body: Self.stepUpBody)]]
        client.stepUpConfirm = { _ in false }
        do {
            let _: Accepted = try await client.request(baseURL: portal, path: commandPath, method: "POST", body: ["action": "message"])
            XCTFail("expected the refusal")
        } catch {
            XCTAssertTrue(error.localizedDescription.hasPrefix("Confirm it's you"))
        }
    }

    func testPasskeyVerifyPostsTheAssertion() async throws {
        StepUpPortalProtocol.answers = [StepUpVerifier.passkeyVerifyPath: [.init(status: 200, body: #"{"ok":true,"via":"passkey"}"#)]]
        let c = client!
        let verifier = StepUpVerifier { path, body in try await c.requestRaw(baseURL: self.portal, path: path, method: "POST", body: body, stepUp: false) }
        let assertion = PasskeyAssertion(credentialID: Data([1, 2, 3]), clientDataJSON: Data("{}".utf8), authenticatorData: Data([4]), signature: Data([5]), userID: nil)
        try await verifier.verifyPasskey(PasskeyRequests.assertionBody(challengeId: "challenge-123", assertion: assertion))
        let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: StepUpPortalProtocol.requests[0].body) as? [String: Any])
        XCTAssertEqual(sent["challengeId"] as? String, "challenge-123")
        XCTAssertEqual(sent["credentialId"] as? String, "AQID")
    }
}
