import XCTest

/// Web sources stay hidden unless asked for: the same rules as src/web-tool/sources-display.ts
/// (tests/web-tool/sources-display.test.ts uses the same cases).
final class WebSourcesDisplayTests: XCTestCase {
    func testOpenOnlyWhenTheMessageAsksForSources() {
        for q in ["What's new in Rust? Cite your sources.", "links please", "Any references?", "with citations", "source?", "SOURCES"] {
            XCTAssertTrue(WebSourcesDisplay.asksForSources(q), q)
        }
        for q in ["What's new in Rust 1.80?", "linked list in C", "what's the weather today", "", "referenced by"] {
            XCTAssertFalse(WebSourcesDisplay.asksForSources(q), q)
        }
        XCTAssertFalse(WebSourcesDisplay.asksForSources(nil))
    }

    func testReplyStartsOpenFromTheUserMessageBeforeIt() {
        let msgs = [
            ChatMessage(role: .user, content: "What's new in Rust?"),
            ChatMessage(role: .assistant, content: "1.80 is out."),
            ChatMessage(role: .user, content: "Give me the links"),
            ChatMessage(role: .assistant, content: "Here."),
        ]
        XCTAssertFalse(WebSourcesDisplay.startsOpen(msgs, index: 1))
        XCTAssertTrue(WebSourcesDisplay.startsOpen(msgs, index: 3))
        XCTAssertFalse(WebSourcesDisplay.startsOpen(msgs, index: 0))
        XCTAssertFalse(WebSourcesDisplay.startsOpen(msgs, index: 9))
    }

    func testSplitsTheStoredSourcesListOffAReply() {
        let stored = "It shipped in July.\n\n**Sources**\n1. [Rust 1.80 notes](https://blog.rust-lang.org/2024/07/25/Rust-1.80.0.html)\n3. [](https://a.example/x?y=1)"
        let split = WebSourcesDisplay.splitStoredSources(stored)
        XCTAssertEqual(split.text, "It shipped in July.")
        XCTAssertEqual(split.sources, [
            PortalWebSource(n: 1, title: "Rust 1.80 notes", url: "https://blog.rust-lang.org/2024/07/25/Rust-1.80.0.html"),
            PortalWebSource(n: 3, title: "https://a.example/x?y=1", url: "https://a.example/x?y=1"),
        ])
    }

    func testLeavesOtherTextAlone() {
        for c in ["Plain answer.", "**Sources**\n1. [A](https://a.example/)", "Text\n\n**Sources**\n1. [A](javascript:alert(1))", "Text\n\n**Sources**\n1. [A](https://a.example/)\nand then more prose"] {
            let split = WebSourcesDisplay.splitStoredSources(c)
            XCTAssertEqual(split.text, c)
            XCTAssertTrue(split.sources.isEmpty)
        }
    }
}
