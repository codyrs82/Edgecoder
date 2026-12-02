import Foundation

/// The failure card's "Try with <fallback>" on a Code session (src/common/capacity-fallback.ts):
/// the last reply failed because its network model had no capacity (every machine that serves it
/// busy, or none online), or its machine broke off twice on the model's own output. The button
/// sends that message again on the default cloud model, for that turn only; the session keeps its
/// model. Needs a Mac whose app takes a per-turn model (`turnModel` in the session summary);
/// an older Mac gets a line saying to update it.
enum CodeCapacityFallback {
    struct Offer: Equatable {
        /// The fallback model ("glm-5.3"); the turn runs on "network/<model>".
        let model: String
        /// The message as the phone has it (the Mac sends its own full copy: `again`).
        let text: String
        /// False: the Mac's app predates it ("Update the EdgeCoder app on this Mac…").
        let macTakesIt: Bool

        var buttonTitle: String { "Try with \(model)" }
        var updateLine: String { "Update the EdgeCoder app on this Mac to try \(model) from here." }
    }

    private static func re(_ pattern: String) -> NSRegularExpression {
        // Patterns are constants: a typo is a programming error caught by the tests.
        try! NSRegularExpression(pattern: pattern, options: [.caseInsensitive])
    }
    private static let notCapacity = re("not enough csats|insufficient|price ceiling|budget")
    private static let noCapacity = re(#"\bno_capacity\b|^Every machine that runs .+ is busy|^No machine on the network has .+ right now|\bno_agent_has_model\b"#)
    private static let hostGlitch = re(#"XML syntax error|unexpected EOF|failed to parse.*tool|error parsing tool call|invalid tool call|tool call.*(?:malformed|unterminated)|unexpected end of JSON input"#)
    private static let trailingError = try! NSRegularExpression(pattern: #"Error contacting model: ([^\n]*)(?:\n\n\([^\n]*\)\s*)?\s*$"#)

    private static func matches(_ r: NSRegularExpression, _ s: String) -> Bool {
        r.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
    }

    static func isNoCapacity(_ error: String) -> Bool {
        var e = error.trimmingCharacters(in: .whitespacesAndNewlines)
        if e.lowercased().hasPrefix("error contacting model:") { e = String(e.dropFirst("Error contacting model:".count)).trimmingCharacters(in: .whitespaces) }
        return !e.isEmpty && !matches(notCapacity, e) && matches(noCapacity, e)
    }

    static func isHostGlitch(_ error: String) -> Bool { matches(hostGlitch, error) }

    /// A reply's trailing "Error contacting model: …" when the fallback can help, else nil.
    static func failure(in reply: String) -> String? {
        guard let m = trailingError.firstMatch(in: reply, range: NSRange(reply.startIndex..., in: reply)),
              let r = Range(m.range(at: 1), in: reply) else { return nil }
        let e = String(reply[r]).trimmingCharacters(in: .whitespaces)
        return !e.isEmpty && (isNoCapacity(e) || isHostGlitch(e)) ? e : nil
    }

    /// The fallback for a turn on `modelId` ("network/<model>[@class]"), or nil: Auto, your own
    /// machines, this computer, a frontier model, or already the fallback.
    static func fallback(for modelId: String, fallback: String?) -> String? {
        guard let fb = fallback?.trimmingCharacters(in: .whitespaces), !fb.isEmpty else { return nil }
        let id = modelId.trimmingCharacters(in: .whitespaces)
        guard id.hasPrefix("network/") else { return nil }
        let rest = String(id.dropFirst("network/".count))
        let model: String
        if let at = rest.lastIndex(of: "@"), at > rest.startIndex { model = String(rest[..<at]) } else { model = rest }
        func norm(_ s: String) -> String {
            let l = s.trimmingCharacters(in: .whitespaces).lowercased()
            return l.hasSuffix(":latest") ? String(l.dropLast(":latest".count)) : l
        }
        guard !model.isEmpty, model != "auto", norm(model) != norm(fb) else { return nil }
        return fb
    }

    /// The offer under a session's messages, or nil (a turn running, the last reply didn't fail that
    /// way, a failure on the fallback itself, or no message to send again).
    static func offer(messages: [CodeMessage], session: CodeSessionInfo, active: Bool) -> Offer? {
        guard !active, let last = messages.last, last.role == "assistant", !last.undone,
              let error = failure(in: last.content),
              let to = fallback(for: session.model, fallback: session.fallbackModel),
              !error.contains(to) else { return nil }
        guard let user = messages.dropLast().last(where: { $0.role == "user" }) else { return nil }
        return Offer(model: to, text: user.content, macTakesIt: session.turnModel)
    }
}
