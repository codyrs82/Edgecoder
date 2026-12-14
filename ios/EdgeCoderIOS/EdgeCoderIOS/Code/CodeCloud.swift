import Foundation

/// Code sessions that run in the cloud (docs/cloud-workspaces.md): a GitHub repository and branch,
/// run on EdgeCoder's servers, no Mac needed. The portal starts them
/// (POST /portal/api/code/cloud/sessions, src/portal/routes/code.ts) and lists them under the
/// virtual "Cloud" machine; once started they're driven like any other session.
enum CodeCloud {
    /// The virtual machine the portal lists cloud sessions under.
    static let agentId = "cloud-workspaces"

    /// A repository the account's GitHub connection can read (GET /portal/api/code/cloud/repos).
    struct Repo: Decodable, Identifiable, Equatable {
        let fullName: String
        let defaultBranch: String?
        let isPrivate: Bool
        let pushedAtMs: Double?

        var id: String { fullName }

        enum CodingKeys: String, CodingKey { case fullName, defaultBranch, isPrivate = "private", pushedAtMs }

        init(fullName: String, defaultBranch: String? = nil, isPrivate: Bool = false, pushedAtMs: Double? = nil) {
            self.fullName = fullName
            self.defaultBranch = defaultBranch
            self.isPrivate = isPrivate
            self.pushedAtMs = pushedAtMs
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            fullName = try c.decode(String.self, forKey: .fullName)
            defaultBranch = try? c.decodeIfPresent(String.self, forKey: .defaultBranch)
            isPrivate = (try? c.decodeIfPresent(Bool.self, forKey: .isPrivate)) ?? false
            pushedAtMs = try? c.decodeIfPresent(Double.self, forKey: .pushedAtMs)
        }
    }

    struct ReposResponse: Decodable {
        let repos: [Repo]
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            // One malformed entry doesn't hide the rest.
            let raw = (try? c.decode([FailableRepo].self, forKey: .repos)) ?? []
            repos = raw.compactMap(\.repo)
        }
        enum CodingKeys: String, CodingKey { case repos }
        private struct FailableRepo: Decodable {
            let repo: Repo?
            init(from decoder: Decoder) throws { repo = try? Repo(from: decoder) }
        }
    }

    struct BranchesResponse: Decodable, Equatable {
        let defaultBranch: String?
        let branches: [String]
    }

    /// The body of POST /portal/api/code/cloud/sessions. No repo: an empty project (choose a repo to push later).
    struct StartRequest: Encodable, Equatable {
        let repo: String?
        let branch: String?
        let title: String?
        let mode: String?
        let text: String?

        // Leave out what isn't set (the portal's schema is strict).
        func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encodeIfPresent(repo, forKey: .repo)
            try c.encodeIfPresent(branch, forKey: .branch)
            try c.encodeIfPresent(title, forKey: .title)
            try c.encodeIfPresent(mode, forKey: .mode)
            try c.encodeIfPresent(text, forKey: .text)
        }
        enum CodingKeys: String, CodingKey { case repo, branch, title, mode, text }

        /// The same start with no first message and no title (an end-to-end encrypted account: the
        /// message goes sealed once the session exists, and the portal keeps no plaintext title).
        var empty: StartRequest { StartRequest(repo: repo, branch: branch, title: nil, mode: mode, text: nil) }
    }

    struct Started: Decodable, Equatable {
        let sessionId: String
        let agentId: String?
    }

    /// owner/repo, from owner/repo or a GitHub URL; nil when it isn't one.
    static func normalizeRepo(_ input: String) -> String? {
        var s = input.trimmingCharacters(in: .whitespacesAndNewlines)
        for prefix in ["https://github.com/", "http://github.com/", "git@github.com:", "github.com/"] where s.lowercased().hasPrefix(prefix) {
            s = String(s.dropFirst(prefix.count))
        }
        while s.hasSuffix("/") { s.removeLast() }
        if s.hasSuffix(".git") { s.removeLast(4) }
        let pattern = #"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})/[A-Za-z0-9._-]{1,100}$"#
        return s.range(of: pattern, options: .regularExpression) != nil ? s : nil
    }

    /// The start request: the branch only when it isn't the default, the first message and title
    /// trimmed. An empty `repo` starts with no repository (no branch either). nil when the
    /// repository isn't owner/repo.
    static func startRequest(repo: String, branch: String?, defaultBranch: String?, text: String, title: String = "", mode: String? = nil) -> StartRequest? {
        let none = repo.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let normalized = none ? nil : normalizeRepo(repo)
        if !none && normalized == nil { return nil }
        let b = none ? "" : branch?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let tt = title.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        return StartRequest(
            repo: normalized,
            branch: b.isEmpty || b == defaultBranch ? nil : b,
            title: tt.isEmpty ? nil : String(tt.prefix(120)),
            mode: mode,
            text: t.isEmpty ? nil : String(t.prefix(32_000))
        )
    }

    static let reposPath = "/portal/api/code/cloud/repos"
    static let startPath = "/portal/api/code/cloud/sessions"

    /// POST …/sessions/{id}/repo: "Choose a repo to push" for a session started with none.
    static func chooseRepoPath(sessionId: String) -> String {
        "\(startPath)/\(sessionId.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-"))) ?? sessionId)/repo"
    }

    /// The answer to Choose a repo to push.
    struct RepoChosen: Decodable, Equatable {
        let repo: String
        let workBranch: String?
        let pushed: Bool?
    }

    /// What the session view says after a repo was chosen.
    static func repoChosenText(_ r: RepoChosen) -> String {
        let branch = r.workBranch ?? "its edgecoder/cloud branch"
        return r.pushed == true ? "Pushed to \(r.repo) on \(branch)." : "It pushes to \(r.repo) on \(branch) from now on."
    }

    /// GET …/repos/{owner}/{name}/branches for owner/repo.
    static func branchesPath(_ repo: String) -> String? {
        guard let r = normalizeRepo(repo) else { return nil }
        let parts = r.split(separator: "/", maxSplits: 1).map(String.init)
        return "\(reposPath)/\(parts[0])/\(parts[1])/branches"
    }

    /// The branch a cloud session pushes its commits to (src/portal/cloud-workspaces/logic.ts).
    static func workBranch(sessionId: String) -> String {
        let allowed = Set("abcdefghijklmnopqrstuvwxyz0123456789-")
        let id = String(sessionId.lowercased().filter { allowed.contains($0) }.prefix(12))
        return "edgecoder/cloud/\(id.isEmpty ? "session" : id)"
    }

    /// The portal's refusal as one friendly line (its reasons: cloud-workspaces/logic.ts CODE_BLOCK_TEXT).
    static func errorText(code: String?, message: String?, status: Int?) -> String {
        switch code {
        case "no_token":
            if let message, message.contains("again") { return "Your GitHub connection has expired. Connect GitHub again on the web or in the Mac app (Settings > Integrations)." }
            return "Connect GitHub on the web or in the Mac app (Settings > Integrations) to start a session in the cloud."
        case "unverified": return "Verify your email address to start a session in the cloud."
        case "unfunded": return "Add cSats to your wallet to run sessions in the cloud."
        case "wallet_spent": return "Your cSats balance is spent. Add cSats to keep working in the cloud."
        case "e2e": return "Your chats are end-to-end encrypted, so the cloud can't read them. Turn off end-to-end encryption to use the cloud."
        case "budget": return "Today's cloud budget is spent. It resets tomorrow."
        case "account_full": return "Your other sessions are using the cloud right now. Try again when one finishes."
        case "service_full": return "The cloud is full right now. Try again in a few minutes."
        case "too_many": return message ?? "You have too many cloud sessions; delete one first."
        case "cloud_sessions_off", "github_off", "server_off", "workspaces_off", "account_off":
            return "Sessions in the cloud aren't available on this server yet."
        case "github_unavailable": return "GitHub didn't answer. Try again in a moment."
        case "unknown_repo": return "GitHub doesn't show that repository to your account."
        case "no_push": return "Your GitHub account can't push to that repository."
        case "has_repo": return message ?? "This session already has a repository."
        case "rate_limited": return "Too many requests; try again in a minute."
        case "not_authenticated", "unauthorized", "not_signed_in": return "You're signed out. Sign in again to use the cloud."
        default: break
        }
        if status == 401 { return "You're signed out. Sign in again to use the cloud." }
        if status == 429 { return "Too many requests; try again in a minute." }
        if let message, !message.isEmpty { return message }
        return "Couldn't start the session in the cloud. Try again."
    }
}

/// A refusal from the cloud session API: its code (for Connect GitHub) and the line to show.
struct CodeCloudError: Error, Equatable, LocalizedError {
    let code: String?
    let text: String
    var errorDescription: String? { text }
    var needsGitHub: Bool { code == "no_token" }

    static func from(status: Int, data: Data) -> CodeCloudError {
        let body = try? JSONDecoder().decode(CodeCommandAccepted.self, from: data)
        return CodeCloudError(code: body?.error, text: CodeCloud.errorText(code: body?.error, message: body?.message, status: status))
    }
}

/// The portal calls for starting a cloud session (the session itself goes through CodeAPI).
struct CodeCloudClient {
    var portal: URL = APIClient.shared.config.portalBaseURL

    func repos() async throws -> [CodeCloud.Repo] {
        let r = try await raw(CodeCloud.reposPath)
        guard (200...299).contains(r.status) else { throw CodeCloudError.from(status: r.status, data: r.data) }
        guard let decoded = try? JSONDecoder().decode(CodeCloud.ReposResponse.self, from: r.data) else { throw CodeError.unreadable }
        return decoded.repos
    }

    func branches(_ repo: String) async throws -> CodeCloud.BranchesResponse {
        guard let path = CodeCloud.branchesPath(repo) else { throw CodeCloudError(code: "bad_repo", text: "Use a GitHub repository as owner/repo.") }
        let r = try await raw(path)
        guard (200...299).contains(r.status) else { throw CodeCloudError.from(status: r.status, data: r.data) }
        guard let decoded = try? JSONDecoder().decode(CodeCloud.BranchesResponse.self, from: r.data) else { throw CodeError.unreadable }
        return decoded
    }

    func chooseRepo(sessionId: String, repo: String) async throws -> CodeCloud.RepoChosen {
        guard let r = CodeCloud.normalizeRepo(repo) else { throw CodeCloudError(code: "bad_repo", text: "Use a GitHub repository as owner/repo.") }
        let r2 = try await raw(CodeCloud.chooseRepoPath(sessionId: sessionId), method: "POST", body: ["repo": r])
        guard (200...299).contains(r2.status) else { throw CodeCloudError.from(status: r2.status, data: r2.data) }
        guard let decoded = try? JSONDecoder().decode(CodeCloud.RepoChosen.self, from: r2.data) else { throw CodeError.unreadable }
        return decoded
    }

    func start(_ request: CodeCloud.StartRequest) async throws -> CodeCloud.Started {
        let r = try await raw(CodeCloud.startPath, method: "POST", body: request)
        guard (200...299).contains(r.status) else { throw CodeCloudError.from(status: r.status, data: r.data) }
        guard let decoded = try? JSONDecoder().decode(CodeCloud.Started.self, from: r.data) else { throw CodeError.unreadable }
        return decoded
    }

    private func raw(_ path: String, method: String = "GET", body: Encodable? = nil) async throws -> (status: Int, data: Data) {
        do {
            return try await APIClient.shared.requestRaw(baseURL: portal, path: path, method: method, body: body)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw CodeError.network(error.localizedDescription)
        }
    }
}
