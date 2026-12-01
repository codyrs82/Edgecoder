import XCTest

/// Background tasks (src/common/background-tasks.ts): decoding a Code session snapshot's list and a
/// chat stream's `tasks` chunk, the link's label, elapsed times with the server's clock, and what a
/// stop asks first.
final class BackgroundTasksTests: XCTestCase {
    private let snapshotJSON = """
    {"session":{"id":"s1","title":"Fix it","projectId":"0123456789abcdef","projectName":"app","model":"auto","mode":"ask","running":true,"pending":0,"queued":0,"cSats":0,"updatedAt":1,"tasks":true,"runningTasks":2},
     "seq":4,"running":null,"pending":[],"queue":[],"tail":[],"now":100000,
     "tasks":[
       {"id":"tc_1","kind":"shell","title":"npm test","startedAt":40000,"state":"running","stop":"task","turnId":"t"},
       {"id":"t1234567","kind":"agent","title":"Write tests","startedAt":90000,"state":"running","stop":"task","transcript":true,"cSats":1.6,"log":[{"at":91000,"text":"edit_file <project>/a.ts"}]},
       {"id":"tc_0","kind":"shell","title":"ls","startedAt":1000,"endedAt":3000,"state":"failed"},
       {"id":"x","kind":"rocket","title":"unknown kind","startedAt":1,"state":"running"},
       {"id":"y","kind":"web","title":"bad stop","startedAt":1,"state":"running","stop":"everything"}
     ]}
    """

    func testDecodesASnapshotsTasksLeniently() throws {
        let snap = try JSONDecoder().decode(CodeSessionSnapshot.self, from: Data(snapshotJSON.utf8))
        XCTAssertTrue(snap.session.stopsTasks)
        // The unknown kind is skipped; a stop the app doesn't know reads as "can't stop".
        XCTAssertEqual(snap.tasks.tasks.map(\.id), ["tc_1", "t1234567", "tc_0", "y"])
        XCTAssertNil(snap.tasks.tasks[3].stop)
        XCTAssertFalse(snap.tasks.tasks[3].canStop)
        XCTAssertEqual(snap.tasks.running.map(\.id), ["y", "tc_1", "t1234567"])
        XCTAssertEqual(snap.tasks.finished.map(\.id), ["tc_0"])
        let helper = snap.tasks.tasks[1]
        XCTAssertTrue(helper.transcript)
        XCTAssertEqual(helper.log.map(\.text), ["edit_file <project>/a.ts"])
    }

    func testAnOlderMacHasNoTasks() throws {
        let json = #"{"session":{"id":"s1","title":"T","mode":"ask","running":false},"seq":1,"pending":[],"queue":[],"tail":[]}"#
        let snap = try JSONDecoder().decode(CodeSessionSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(snap.tasks, .empty)
        XCTAssertFalse(snap.session.stopsTasks)
    }

    /// The header's "N commits behind origin/main · Update" and "Restore session changes" (checkout-freshness.ts).
    func testDecodesTheCheckoutLine() throws {
        let json = #"{"session":{"id":"s1","title":"T","mode":"ask","running":false,"checkoutActions":true,"checkout":{"behind":421,"base":"origin/main","blocker":"there are uncommitted changes"},"lostFiles":3},"seq":1,"pending":[],"queue":[],"tail":[]}"#
        let s = try JSONDecoder().decode(CodeSessionSnapshot.self, from: Data(json.utf8)).session
        XCTAssertTrue(s.checkoutActions)
        XCTAssertEqual(s.checkout?.blocker, "there are uncommitted changes")
        XCTAssertEqual(s.lostFiles, 3)
        XCTAssertTrue(s.checkoutLine?.hasSuffix("commits behind origin/main") == true)
        // An older Mac, or a current checkout: no line.
        let old = try JSONDecoder().decode(CodeSessionSnapshot.self, from: Data(#"{"session":{"id":"s1","title":"T","mode":"ask","running":false},"seq":1,"pending":[],"queue":[],"tail":[]}"#.utf8)).session
        XCTAssertNil(old.checkoutLine)
        XCTAssertFalse(old.checkoutActions)
        XCTAssertEqual(old.lostFiles, 0)
    }

    func testElapsedUsesTheServersClock() throws {
        let snap = try JSONDecoder().decode(CodeSessionSnapshot.self, from: Data(snapshotJSON.utf8))
        // Decoded now; with the device 5 s ahead of the server the times read the same.
        let tasks = BackgroundTasks(tasks: snap.tasks.tasks, serverNow: 100_000, clientNow: 105_000)
        XCTAssertEqual(tasks.skewMs, 5_000)
        XCTAssertEqual(tasks.tasks[0].meta(skewMs: tasks.skewMs, nowMs: 105_000), "Shell \u{00B7} 1m 00s")
        XCTAssertEqual(tasks.tasks[1].meta(skewMs: tasks.skewMs, nowMs: 105_000), "Agent \u{00B7} 10s \u{00B7} 1.6 cSats")
        XCTAssertEqual(tasks.tasks[2].meta(skewMs: tasks.skewMs, nowMs: 105_000), "Shell \u{00B7} 2s \u{00B7} Failed")
    }

    func testLabelsAndStops() throws {
        XCTAssertEqual(BackgroundTasks.runningLabel(1), "1 running task")
        XCTAssertEqual(BackgroundTasks.runningLabel(9), "9 running tasks")
        XCTAssertEqual(BackgroundTasks.elapsed(ms: 4_200), "4s")
        XCTAssertEqual(BackgroundTasks.elapsed(ms: Double((31 * 60 + 57) * 1000)), "31m 57s")
        XCTAssertEqual(BackgroundTasks.elapsed(ms: Double((2 * 3600 + 5 * 60) * 1000)), "2h 05m")
        let list = BackgroundTasks.decode(Data(#"""
        [{"id":"q","kind":"queued","title":"next","startedAt":1,"state":"running","stop":"task"},
         {"id":"w","kind":"web","title":"Search: x","startedAt":1,"state":"running","stop":"turn"},
         {"id":"s","kind":"shell","title":"sleep","startedAt":1,"state":"running","stop":"task"},
         {"id":"a","kind":"agent","title":"helper","startedAt":1,"state":"running","stop":"task"}]
        """#.utf8), serverNow: nil)
        XCTAssertEqual(list.tasks.map(\.stopConfirm), [nil, "Stop the reply?", "Stop this command?", "Stop this helper? Its work so far is dropped."])
    }

    func testTheChatStreamCarriesTheList() {
        let events = PortalChatParser.events(fromLine: #"data: {"tasks":[{"id":"tc_w","kind":"web","title":"Search: rust","startedAt":10,"state":"running","stop":"turn"}],"now":20}"#)
        guard case .tasks(let list)? = events.first else { return XCTFail("no tasks event: \(events)") }
        XCTAssertEqual(list.tasks.map(\.title), ["Search: rust"])
        XCTAssertEqual(list.running.count, 1)
        // A line without tasks has none.
        XCTAssertEqual(PortalChatParser.events(fromLine: #"data: {"content":"hi"}"#), [.content("hi")])
    }
}
