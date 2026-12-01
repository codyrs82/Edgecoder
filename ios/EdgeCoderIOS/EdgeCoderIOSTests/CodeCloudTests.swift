import XCTest

/// Starting a Code session in the cloud from the phone (CodeCloud.swift): the request the portal
/// gets, its answers, and its refusals as friendly lines.
final class CodeCloudTests: XCTestCase {
    private func json(_ value: Encodable) throws -> [String: Any] {
        let data = try JSONEncoder().encode(AnyEncodableBox(value))
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    func testNormalizesRepositories() {
        XCTAssertEqual(CodeCloud.normalizeRepo("acme/app"), "acme/app")
        XCTAssertEqual(CodeCloud.normalizeRepo(" https://github.com/acme/app.git/ "), "acme/app")
        XCTAssertEqual(CodeCloud.normalizeRepo("git@github.com:acme/app.git"), "acme/app")
        XCTAssertNil(CodeCloud.normalizeRepo("acme"))
        XCTAssertNil(CodeCloud.normalizeRepo("https://gitlab.com/acme/app"))
        XCTAssertNil(CodeCloud.normalizeRepo("-bad/app"))
    }

    func testStartRequestSendsOnlyWhatIsSet() throws {
        let r = try XCTUnwrap(CodeCloud.startRequest(repo: "https://github.com/acme/app", branch: "main", defaultBranch: "main", text: "  Fix the tests  ", mode: "ask"))
        XCTAssertEqual(try json(r) as NSDictionary, ["repo": "acme/app", "mode": "ask", "text": "Fix the tests"] as NSDictionary)

        let withBranch = try XCTUnwrap(CodeCloud.startRequest(repo: "acme/app", branch: " dev ", defaultBranch: "main", text: "", title: " My title "))
        XCTAssertEqual(try json(withBranch) as NSDictionary, ["repo": "acme/app", "branch": "dev", "title": "My title"] as NSDictionary)

        XCTAssertNil(CodeCloud.startRequest(repo: "not a repo", branch: nil, defaultBranch: nil, text: "x"))
        let long = try XCTUnwrap(CodeCloud.startRequest(repo: "a/b", branch: nil, defaultBranch: nil, text: "x", title: String(repeating: "t", count: 300)))
        XCTAssertEqual(long.title?.count, 120)
    }

    func testPaths() {
        XCTAssertEqual(CodeCloud.startPath, "/portal/api/code/cloud/sessions")
        XCTAssertEqual(CodeCloud.branchesPath("acme/app"), "/portal/api/code/cloud/repos/acme/app/branches")
        XCTAssertNil(CodeCloud.branchesPath("nope"))
        XCTAssertEqual(CodeCloud.workBranch(sessionId: "3F2A9C10-1111-4111-8111-111111111111"), "edgecoder/cloud/3f2a9c10-111")
    }

    func testDecodesRepositoriesLeniently() throws {
        let data = Data(#"{"repos":[{"fullName":"acme/app","defaultBranch":"main","private":true,"pushedAtMs":5},{"nope":1},{"fullName":"acme/site","defaultBranch":null,"private":false,"pushedAtMs":null}]}"#.utf8)
        let repos = try JSONDecoder().decode(CodeCloud.ReposResponse.self, from: data).repos
        XCTAssertEqual(repos, [CodeCloud.Repo(fullName: "acme/app", defaultBranch: "main", isPrivate: true, pushedAtMs: 5), CodeCloud.Repo(fullName: "acme/site")])
        let started = try JSONDecoder().decode(CodeCloud.Started.self, from: Data(#"{"sessionId":"s1","agentId":"cloud-workspaces"}"#.utf8))
        XCTAssertEqual(started.agentId, CodeCloud.agentId)
        let branches = try JSONDecoder().decode(CodeCloud.BranchesResponse.self, from: Data(#"{"defaultBranch":"main","branches":["main","dev"]}"#.utf8))
        XCTAssertEqual(branches.branches, ["main", "dev"])
    }

    func testRefusalsAreFriendlyLines() {
        func line(_ status: Int, _ body: String) -> CodeCloudError { CodeCloudError.from(status: status, data: Data(body.utf8)) }
        XCTAssertEqual(line(409, #"{"error":"unfunded","message":"Can't start it in the cloud: add cSats to continue in the cloud."}"#).text, "Add cSats to your wallet to run sessions in the cloud.")
        let gh = line(409, #"{"error":"no_token","message":"Connect GitHub to start a session in the cloud."}"#)
        XCTAssertTrue(gh.needsGitHub)
        XCTAssertTrue(gh.text.contains("Connect GitHub"))
        XCTAssertTrue(line(409, #"{"error":"no_token","message":"Your GitHub connection has expired. Connect GitHub again."}"#).text.contains("expired"))
        XCTAssertTrue(line(409, #"{"error":"budget"}"#).text.contains("budget is spent"))
        XCTAssertTrue(line(409, #"{"error":"e2e"}"#).text.contains("end-to-end encrypted"))
        XCTAssertTrue(line(409, #"{"error":"unverified"}"#).text.contains("Verify your email"))
        XCTAssertEqual(line(409, #"{"error":"too_many","message":"You have 20 cloud sessions; delete one first."}"#).text, "You have 20 cloud sessions; delete one first.")
        XCTAssertEqual(line(400, #"{"error":"bad_branch","message":"That isn't a branch name."}"#).text, "That isn't a branch name.")
        XCTAssertTrue(line(401, "").text.contains("signed out"))
        for code in ["unfunded", "no_token", "budget", "e2e", "service_full", "account_full", "cloud_sessions_off"] {
            XCTAssertFalse(line(409, #"{"error":"\#(code)"}"#).text.lowercased().contains("offline"), code)
        }
    }
}

/// Encodes any Encodable (the request types are structs, not existentials).
private struct AnyEncodableBox: Encodable {
    let value: Encodable
    init(_ value: Encodable) { self.value = value }
    func encode(to encoder: Encoder) throws { try value.encode(to: encoder) }
}
