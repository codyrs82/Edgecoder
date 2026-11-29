import XCTest

/// The transcript follows a streaming reply only while you're at the bottom and its start still
/// fits on screen; scrolling up stops it for that reply; "Jump to latest" follows again.
final class ReplyFollowTests: XCTestCase {
    func testIdleNeverScrolls() {
        var f = ReplyFollow()
        XCTAssertFalse(f.replyGrew(replyHeight: 10, visibleHeight: 600))
        XCTAssertFalse(f.replyEnded())
    }

    func testFollowsWhileTheReplyFits() {
        var f = ReplyFollow()
        f.replyStarted()
        XCTAssertTrue(f.replyGrew(replyHeight: 100, visibleHeight: 600, reserved: 120))
        XCTAssertTrue(f.replyGrew(replyHeight: 480, visibleHeight: 600, reserved: 120))
        XCTAssertEqual(f.mode, .following)
    }

    func testStopsOnceTheStartWouldScrollAway() {
        var f = ReplyFollow()
        f.replyStarted()
        XCTAssertFalse(f.replyGrew(replyHeight: 481, visibleHeight: 600, reserved: 120))
        XCTAssertEqual(f.mode, .stopped)
        // Stays stopped even if a later measurement is small again.
        XCTAssertFalse(f.replyGrew(replyHeight: 10, visibleHeight: 600, reserved: 120))
        // And the end of the reply doesn't jump to the bottom either.
        XCTAssertFalse(f.replyEnded())
        XCTAssertEqual(f.mode, .idle)
    }

    func testScrollingUpStopsFollowingForThatReply() {
        var f = ReplyFollow()
        f.replyStarted()
        f.userScrolledUp()
        XCTAssertEqual(f.mode, .stopped)
        XCTAssertFalse(f.replyGrew(replyHeight: 50, visibleHeight: 600))
        XCTAssertFalse(f.replyEnded())
        // The next reply starts fresh.
        f.replyStarted()
        XCTAssertTrue(f.replyGrew(replyHeight: 50, visibleHeight: 600))
    }

    func testJumpToLatestFollowsEvenALongReply() {
        var f = ReplyFollow()
        f.replyStarted()
        XCTAssertFalse(f.replyGrew(replyHeight: 2000, visibleHeight: 600))
        f.jumpedToLatest(replyArriving: true)
        XCTAssertEqual(f.mode, .live)
        XCTAssertTrue(f.replyGrew(replyHeight: 2100, visibleHeight: 600))
        // Scrolling up again stops it.
        f.userScrolledUp()
        XCTAssertFalse(f.replyGrew(replyHeight: 2200, visibleHeight: 600))
    }

    func testJumpWithNoReplyArrivingStaysIdle() {
        var f = ReplyFollow()
        f.jumpedToLatest(replyArriving: false)
        XCTAssertEqual(f.mode, .idle)
    }

    func testUnmeasuredScreenDoesNotMove() {
        // iOS 17 (no scroll geometry): only the first scroll happens.
        var f = ReplyFollow()
        f.replyStarted()
        XCTAssertFalse(f.replyGrew(replyHeight: 10, visibleHeight: 0))
    }
}
