import XCTest

/// "Try with <fallback>" on a Code session (src/common/capacity-fallback.ts), and dropping the text
/// of a reply that broke off and is retried (src/common/stream-retract.ts).
final class CodeCapacityFallbackTests: XCTestCase {
    private func snapshot(model: String, turnModel: Bool = true, fallback: String? = "glm-5.3", tail: String) throws -> CodeSessionSnapshot {
        let session = #"{"id":"s1","title":"T","projectId":"0123456789abcdef","projectName":"app","model":"\#(model)","mode":"ask","running":false"#
            + (turnModel ? #","turnModel":true"# : "") + (fallback.map { #","fallbackModel":"\#($0)""# } ?? "") + "}"
        let json = #"{"session":\#(session),"seq":1,"running":null,"pending":[],"queue":[],"tail":\#(tail)}"#
        return try JSONDecoder().decode(CodeSessionSnapshot.self, from: Data(json.utf8))
    }

    private let failedTail = #"[{"id":"u1","role":"user","content":"Fix the build","at":1},{"id":"a1","role":"assistant","content":"Error contacting model: Every machine that runs qwen3-coder:30b is busy. Try again in a minute.\n\n(Files: <project>/a.ts.)","at":2}]"#

    func testOffersTheFallbackForANoCapacityFailure() throws {
        let s = try snapshot(model: "network/qwen3-coder:30b@gpu", tail: failedTail)
        XCTAssertTrue(s.session.turnModel)
        XCTAssertEqual(s.session.fallbackModel, "glm-5.3")
        let offer = CodeCapacityFallback.offer(messages: s.tail, session: s.session, active: false)
        XCTAssertEqual(offer, .init(model: "glm-5.3", text: "Fix the build", macTakesIt: true))
        XCTAssertEqual(offer?.buttonTitle, "Try with glm-5.3")
        // The command: the last message again, this turn on the fallback.
        let args = CodeAPI.againArgs(sessionId: "s1", text: offer!.text, model: offer!.model)
        XCTAssertEqual(args["model"], .string("network/glm-5.3"))
        XCTAssertEqual(args["again"], .bool(true))
        XCTAssertEqual(args["text"], .string("Fix the build"))
    }

    func testAHostGlitchAfterSomeTextIsOfferedToo() throws {
        let tail = #"[{"id":"u1","role":"user","content":"Go","at":1},{"id":"a1","role":"assistant","content":"Reading the file.\n\nError contacting model: XML syntax error on line 3: unexpected EOF","at":2}]"#
        let s = try snapshot(model: "network/qwen3-coder:30b", tail: tail)
        XCTAssertEqual(CodeCapacityFallback.offer(messages: s.tail, session: s.session, active: false)?.model, "glm-5.3")
    }

    func testNotOfferedWhenItCantHelp() throws {
        // Auto, your machines, a frontier key, already the fallback, a turn running.
        for model in ["auto", "mine/qwen3-coder:30b", "frontier/anthropic/claude-opus-5-5", "network/glm-5.3", "network/GLM-5.3:latest"] {
            let s = try snapshot(model: model, tail: failedTail)
            XCTAssertNil(CodeCapacityFallback.offer(messages: s.tail, session: s.session, active: false), model)
        }
        let s = try snapshot(model: "network/qwen3-coder:30b", tail: failedTail)
        XCTAssertNil(CodeCapacityFallback.offer(messages: s.tail, session: s.session, active: true))
        // Another failure (no cSats), or a reply that worked.
        let csats = try snapshot(model: "network/qwen3-coder:30b", tail: #"[{"id":"u1","role":"user","content":"Go","at":1},{"id":"a1","role":"assistant","content":"Error contacting model: no_capacity: not enough cSats","at":2}]"#)
        XCTAssertNil(CodeCapacityFallback.offer(messages: csats.tail, session: csats.session, active: false))
        let ok = try snapshot(model: "network/qwen3-coder:30b", tail: #"[{"id":"u1","role":"user","content":"Go","at":1},{"id":"a1","role":"assistant","content":"Done.","at":2}]"#)
        XCTAssertNil(CodeCapacityFallback.offer(messages: ok.tail, session: ok.session, active: false))
        // The fallback itself had no capacity: not offered again.
        let again = try snapshot(model: "network/qwen3-coder:30b", tail: #"[{"id":"u1","role":"user","content":"Go","at":1},{"id":"a1","role":"assistant","content":"Error contacting model: Every machine that runs glm-5.3 is busy.","at":2}]"#)
        XCTAssertNil(CodeCapacityFallback.offer(messages: again.tail, session: again.session, active: false))
    }

    func testAnOlderMacShowsNothing() throws {
        // An older Mac names no fallback and takes no per-turn model: no button.
        let s = try snapshot(model: "network/qwen3-coder:30b", turnModel: false, fallback: nil, tail: failedTail)
        XCTAssertFalse(s.session.turnModel)
        XCTAssertNil(CodeCapacityFallback.offer(messages: s.tail, session: s.session, active: false))
    }

    func testRetractDropsTheBrokenReplysText() {
        XCTAssertEqual(PortalChatParser.events(fromLine: #"data: {"retract":5}"#), [.retract(5)])
        XCTAssertEqual(PortalChatParser.retracting("Hello world", chars: 6), "Hello")
        // JavaScript lengths (UTF-16): an emoji is two; a character is never split.
        XCTAssertEqual(PortalChatParser.retracting("ok 👍", chars: 2), "ok ")
        XCTAssertEqual(PortalChatParser.retracting("ok", chars: 10), "")
    }
}
