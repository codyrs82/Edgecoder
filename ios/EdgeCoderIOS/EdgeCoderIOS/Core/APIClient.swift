import Foundation

enum APIClientError: LocalizedError {
    case invalidURL
    case invalidResponse
    case serverError(String)
    case decodingError
    case timeout

    var errorDescription: String? {
        switch self {
        case .invalidURL:
            return "Invalid URL."
        case .invalidResponse:
            return "Invalid server response."
        case .serverError(let error):
            return error
        case .decodingError:
            return "Could not decode response."
        case .timeout:
            return "Request timed out. Check network and try again."
        }
    }
}

final class APIClient {
    static let shared = APIClient(config: .current)

    let config: AppConfig
    private let session: URLSession
    /// requestRaw's session (URLSession.shared in the app). Both share HTTPCookieStorage.shared, so
    /// every call, and the step-up made for it, carries the same portal session cookie.
    private let rawSession: URLSession
    /// The step-up sheet; nil uses StepUp.confirm (set by the app at launch).
    var stepUpConfirm: StepUpConfirm?

    init(config: AppConfig, session: URLSession? = nil, rawSession: URLSession = .shared) {
        self.config = config
        self.rawSession = rawSession
        if let session {
            self.session = session
            return
        }
        let sessionConfig = URLSessionConfiguration.default
        sessionConfig.httpCookieStorage = .shared
        sessionConfig.httpShouldSetCookies = true
        sessionConfig.httpCookieAcceptPolicy = .always
        sessionConfig.requestCachePolicy = .reloadIgnoringLocalCacheData
        sessionConfig.timeoutIntervalForRequest = 15
        sessionConfig.timeoutIntervalForResource = 30
        sessionConfig.waitsForConnectivity = false
        self.session = URLSession(configuration: sessionConfig)
    }

    func request<T: Decodable>(
        baseURL: URL,
        path: String,
        method: String = "GET",
        body: Encodable? = nil,
        headers: [String: String] = [:],
        query: [URLQueryItem] = [],
        stepUp: Bool = true
    ) async throws -> T {
        let url = try Self.url(baseURL: baseURL, path: path, query: query)
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 15
        request.httpShouldHandleCookies = true
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        let confirm = stepUp ? stepUpHandler : nil
        if confirm != nil { request.setValue("1", forHTTPHeaderField: StepUp.clientHeader) }

        if let body {
            request.httpBody = try JSONEncoder().encode(AnyEncodable(body))
        }

        let timeoutNanos = UInt64(request.timeoutInterval * 1_000_000_000)
        let (status, data) = try await StepUp.perform(confirm: confirm) { [session, request] in
            let (data, response): (Data, URLResponse) = try await withThrowingTaskGroup(of: (Data, URLResponse).self) { group in
                group.addTask {
                    try await session.data(for: request)
                }
                group.addTask {
                    try await Task.sleep(nanoseconds: timeoutNanos)
                    throw APIClientError.timeout
                }
                guard let first = try await group.next() else {
                    throw APIClientError.invalidResponse
                }
                group.cancelAll()
                return first
            }
            guard let http = response as? HTTPURLResponse else {
                throw APIClientError.invalidResponse
            }
            return (http.statusCode, data)
        }

        if !(200...299).contains(status) {
            if let server = try? JSONDecoder().decode([String: String].self, from: data),
               let error = server["error"] {
                throw APIClientError.serverError(error)
            }
            if let challenge = StepUpChallenge.parse(status: status, data: data) {
                throw APIClientError.serverError(challenge.message)
            }
            throw APIClientError.serverError("Server returned \(status).")
        }

        if T.self == EmptyResponse.self {
            return EmptyResponse() as! T
        }

        guard !data.isEmpty else {
            throw APIClientError.decodingError
        }

        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw APIClientError.decodingError
        }
    }
}

extension APIClient {
    /// The status code and body, without throwing on non-2xx: for flows whose 202 / 4xx answers carry
    /// data the screen shows (a withdrawal asking for an emailed code, a refusal with its reason).
    /// A 403 step_up_required shows the step-up sheet and, after a step-up, sends the request once
    /// more (StepUp.perform); `stepUp: false` for the step-up's own calls.
    func requestRaw(baseURL: URL, path: String, method: String = "GET", body: Encodable? = nil, stepUp: Bool = true, query: [URLQueryItem] = []) async throws -> (status: Int, data: Data) {
        let url = try Self.url(baseURL: baseURL, path: path, query: query)
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 15
        request.httpShouldHandleCookies = true
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let confirm = stepUp ? stepUpHandler : nil
        if confirm != nil { request.setValue("1", forHTTPHeaderField: StepUp.clientHeader) }
        if let body {
            request.httpBody = try JSONEncoder().encode(AnyEncodable(body))
        }
        return try await StepUp.perform(confirm: confirm) { [rawSession, request] in
            let (data, response) = try await rawSession.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw APIClientError.invalidResponse }
            return (http.statusCode, data)
        }
    }

    private var stepUpHandler: StepUpConfirm? { stepUpConfirm ?? StepUp.confirm }
}

extension APIClient {
    /// The request URL for `path` under `baseURL`. A query written into `path`
    /// ("/portal/api/models?cloud=1") becomes real query items, ahead of `query`: URL.appending(path:)
    /// alone percent-encodes the '?' and the server 404s on "/portal/api/models%3Fcloud=1".
    static func url(baseURL: URL, path: String, query: [URLQueryItem] = []) throws -> URL {
        guard let url = baseURL.appendingAPIPath(path, query: query) else { throw APIClientError.invalidURL }
        return url
    }
}

extension URL {
    /// `path` appended as path segments, with any "?query" (and "#fragment") in it split off and parsed
    /// as query items, then `query` appended after them. Nil only when the result (or the inline query) is not valid.
    func appendingAPIPath(_ path: String, query: [URLQueryItem] = []) -> URL? {
        var pathPart = path
        if let hash = pathPart.firstIndex(of: "#") { pathPart = String(pathPart[..<hash]) }
        var inline: [URLQueryItem] = []
        if let mark = pathPart.firstIndex(of: "?") {
            let queryString = String(pathPart[pathPart.index(after: mark)...])
            pathPart = String(pathPart[..<mark])
            // URLComponents(string:) rather than setting percentEncodedQuery, which traps on characters
            // that are not valid in a query (a space, say); this returns nil, or encodes them.
            guard let parsed = URLComponents(string: "?" + queryString) else { return nil }
            inline = parsed.queryItems ?? []
        }
        let base = appending(path: pathPart)
        let items = inline + query
        guard !items.isEmpty else { return base }
        guard var comps = URLComponents(url: base, resolvingAgainstBaseURL: false) else { return nil }
        comps.queryItems = (comps.queryItems ?? []) + items
        return comps.url
    }
}

struct EmptyResponse: Decodable {}

struct AnyEncodable: Encodable {
    private let encodeImpl: (Encoder) throws -> Void
    init(_ wrapped: Encodable) {
        self.encodeImpl = { encoder in
            try wrapped.encode(to: encoder)
        }
    }
    func encode(to encoder: Encoder) throws {
        try encodeImpl(encoder)
    }
}
