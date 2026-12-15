import XCTest

/// A Code message sent while its Mac is away (owner, 2026-12-15): the session never reads "Idle" while
/// the message waits, the view keeps watching until its turn starts, and a turn that never starts
/// ends in a line with Retry instead of an endless wait.
final class CodeTurnWatchTests: XCTestCase {
    private func snapshot(running: Bool = false, queued: Int = 0, pending: String = "[]", runningTurn: String = "null", tail: String = "[]", e2e: Bool = false) throws -> CodeSessionSnapshot {
        let session = #"{"id":"s1","title":"T","projectId":"0123456789abcdef","projectName":"app","model":"auto","mode":"full","running":\#(running),"pending":0,"queued":\#(queued)"# + (e2e ? #","e2e":true"# : "") + "}"
        let json = #"{"session":\#(session),"seq":1,"running":\#(runningTurn),"pending":\#(pending),"queue":[],"tail":\#(tail),"conversationId":"c1"}"#
        return try JSONDecoder().decode(CodeSessionSnapshot.self, from: Data(json.utf8))
    }

    private let asked = #"[{"id":"u1","role":"user","content":"what open PRs do we have?","at":1}]"#
    private let answered = #"[{"id":"u1","role":"user","content":"what open PRs do we have?","at":1},{"id":"a1","role":"assistant","content":"Two: #870 and #871.","at":2}]"#

    func testAQueuedMessageIsNotIdle() throws {
        XCTAssertEqual(try snapshot().status, .idle)
        let q = try snapshot(queued: 1, tail: asked)
        XCTAssertEqual(q.status, .queued)
        XCTAssertEqual(q.status.label, "Queued")
        // Stop and the turn's own polling are for a running or waiting turn; a queued one is watched (CodeTurnWatch).
        XCTAssertFalse(q.status.isActive)
        XCTAssertEqual(try snapshot(running: true, queued: 1).status, .running)
        XCTAssertEqual(try snapshot(queued: 1, pending: #"[{"callId":"c","tool":"run","detail":"ls"}]"#).status, .waiting)
    }

    func testWaitsThenStartsWhenATurnRunsOrAReplyComes() throws {
        let t0 = Date(timeIntervalSince1970: 1_000)
        let w = CodeTurnWatch(text: "what open PRs do we have?", sentAt: t0, transcript: try snapshot().tail)
        let queued = try snapshot(queued: 1, tail: asked)
        XCTAssertEqual(w.phase(status: queued.status, transcript: queued.tail, now: t0.addingTimeInterval(30)), .waiting)
        let running = try snapshot(running: true, runningTurn: #"{"turnId":"t1","text":"","steps":[]}"#, tail: asked)
        XCTAssertEqual(w.phase(status: running.status, transcript: running.tail, now: t0.addingTimeInterval(130)), .started)
        // A turn that ran between two polls: its reply is there, nothing runs any more.
        let done = try snapshot(tail: answered)
        XCTAssertEqual(w.phase(status: done.status, transcript: done.tail, now: t0.addingTimeInterval(400)), .started)
    }

    func testNeverStartingEndsInAStalledLineWithRetry() throws {
        let t0 = Date(timeIntervalSince1970: 1_000)
        // The session already had a reply; only a new one counts.
        let before = try snapshot(tail: answered).tail
        let w = CodeTurnWatch(text: "and the drafts?", sentAt: t0, transcript: before)
        XCTAssertEqual(w.replyBefore, "a1")
        let idle = try snapshot(tail: answered)
        XCTAssertEqual(w.phase(status: idle.status, transcript: idle.tail, now: t0.addingTimeInterval(CodeTurnWatch.stallSeconds - 1)), .waiting)
        XCTAssertEqual(w.phase(status: idle.status, transcript: idle.tail, now: t0.addingTimeInterval(CodeTurnWatch.stallSeconds)), .stalled)
        // Its turn ran after all (e.g. its Mac came back and answered): the stalled banner goes.
        XCTAssertFalse(w.started(status: idle.status, transcript: idle.tail))
        let later = try snapshot(tail: #"[{"id":"u1","role":"user","content":"q","at":1},{"id":"a1","role":"assistant","content":"x","at":2},{"id":"u2","role":"user","content":"and the drafts?","at":3},{"id":"a2","role":"assistant","content":"One.","at":4}]"#)
        XCTAssertTrue(w.started(status: later.status, transcript: later.tail))
        // Longer than the portal's two-minute wait before the cloud takes an away Mac's message.
        XCTAssertGreaterThan(CodeTurnWatch.stallSeconds, 120)
        XCTAssertTrue(CodeTurnWatch.stalledText(queued: false).contains("Retry"))
        XCTAssertTrue(CodeTurnWatch.stalledText(queued: true).contains("back online"))
        XCTAssertNotEqual(CodeTurnWatch.waitingText(queued: true), CodeTurnWatch.waitingText(queued: false))
    }

    func testAPlainMessageRefusedForAnEncryptedSessionIsSentSealed() {
        // The portal's 409 "e2e" (E2E_PLAIN_REFUSED) keeps its code, so the app seals the message and sends it again.
        let refused = CodeError.from(code: "e2e", message: "This session is end-to-end encrypted, so only the EdgeCoder app can send to it.", status: 409)
        XCTAssertTrue(CodeSessionE2E.needsSealing(refused))
        XCTAssertFalse(CodeSessionE2E.needsSealing(CodeError.from(code: "agent_not_connected", message: nil, status: 409)))
        XCTAssertFalse(CodeSessionE2E.needsSealing(CodeError.timedOut))
    }

    func testAnEncryptedSessionWithNoAccountCopyReadsAsEncrypted() throws {
        // The portal's read for a session its Mac never synced (code-failover.ts accountRead): e2e is said.
        let s = try snapshot(e2e: true)
        XCTAssertTrue(s.session.e2e)
        XCTAssertEqual(s.conversationId, "c1")
    }
}
