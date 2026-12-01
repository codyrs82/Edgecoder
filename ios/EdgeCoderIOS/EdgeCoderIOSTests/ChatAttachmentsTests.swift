import UIKit
import XCTest

/// Composer attachments: the desktop's wire format (desktop/src/lib/attachments.ts and its tests),
/// the portal's message limit, and reading PDFs and text files.
final class ChatAttachmentsTests: XCTestCase {
    private func text(_ name: String, _ body: String) -> ChatAttachment {
        ChatAttachment(name: name, kind: .text, size: body.utf8.count, text: body)
    }

    func testClassifyMatchesTheDesktop() {
        XCTAssertEqual(ChatAttachmentFormat.classify(name: "a.png", mediaType: "image/png"), .image)
        XCTAssertEqual(ChatAttachmentFormat.classify(name: "IMG_1.HEIC"), .image)
        XCTAssertEqual(ChatAttachmentFormat.classify(name: "r.pdf"), .pdf)
        XCTAssertEqual(ChatAttachmentFormat.classify(name: "x", mediaType: "application/pdf"), .pdf)
        XCTAssertEqual(ChatAttachmentFormat.classify(name: "p.zip"), .archive)
        XCTAssertEqual(ChatAttachmentFormat.classify(name: "w.docx"), .document)
        XCTAssertEqual(ChatAttachmentFormat.classify(name: "notes.md"), .text)
        XCTAssertEqual(ChatAttachmentFormat.classify(name: "Dockerfile"), .text)
        XCTAssertEqual(ChatAttachmentFormat.classify(name: "data", mediaType: "application/json"), .text)
        XCTAssertNil(ChatAttachmentFormat.classify(name: "a.exe"))
    }

    func testFormatBytesMatchesTheDesktop() {
        XCTAssertEqual(ChatAttachmentFormat.formatBytes(512), "512 B")
        XCTAssertEqual(ChatAttachmentFormat.formatBytes(1536), "2 KB")
        XCTAssertEqual(ChatAttachmentFormat.formatBytes(1024 * 1024 + 512 * 1024), "1.5 MB")
    }

    /// The same text the desktop's ChatView sends to the portal: typed, label, then the files.
    func testComposeIsTheDesktopsInlineText() {
        let msg = ChatAttachmentFormat.compose(typed: "Summarize this", attachments: [
            text("notes.md", "# Hi"),
            ChatAttachment(name: "pic.png", kind: .image, size: 2048, text: nil),
            ChatAttachment(name: "a.zip", kind: .archive, size: 10, text: nil),
            ChatAttachment(name: "w.docx", kind: .document, size: 10, text: nil),
        ])
        XCTAssertEqual(msg, """
        Summarize this

        [Attached: notes.md, pic.png, a.zip, w.docx]

        Attached file notes.md:
        ```
        # Hi
        ```

        [Attached image pic.png, 2 KB. You can't see its contents; say so if the request depends on them.]

        [Attached zip a.zip. Its contents can't be opened in this chat; say so if the request depends on them, and suggest opening a project or messaging one of their bits (background agents) instead.]

        [Attached document w.docx. It can't be read in this chat; say so if the request depends on it, and suggest opening a project or pasting the text.]
        """)
    }

    func testComposeWithoutFilesIsTheText() {
        XCTAssertEqual(ChatAttachmentFormat.compose(typed: "hi", attachments: []), "hi")
    }

    func testFilesOnlyAndPdfTextAsAFile() {
        let pdf = ChatAttachment(name: "r.pdf", kind: .pdf, size: 99, text: "Page one")
        XCTAssertEqual(ChatAttachmentFormat.compose(typed: "", attachments: [pdf]), "[Attached: r.pdf]\n\nAttached file r.pdf:\n```\nPage one\n```")
    }

    func testFenceIsLongerThanAnyBackticksInside() {
        XCTAssertEqual(ChatAttachmentFormat.fence("a ``` b"), "````")
        XCTAssertEqual(ChatAttachmentFormat.fence("plain"), "```")
    }

    func testSplitShowsTypedTextAndFileNames() {
        let msg = ChatAttachmentFormat.compose(typed: "Look\nat this", attachments: [text("a.txt", "x"), text("b.csv", "1,2")])
        let shown = ChatAttachmentFormat.split(msg)
        XCTAssertEqual(shown.text, "Look\nat this")
        XCTAssertEqual(shown.files, ["a.txt", "b.csv"])
        // A desktop message with files only.
        XCTAssertEqual(ChatAttachmentFormat.split("[Attached: r.pdf]\n\n[Attached PDF r.pdf, 1 KB. You can't…]").files, ["r.pdf"])
        // Text that merely mentions the label mid-paragraph is left alone.
        XCTAssertEqual(ChatAttachmentFormat.split("see\n[Attached: x]").files, [])
        XCTAssertEqual(ChatAttachmentFormat.split("plain").text, "plain")
    }

    func testTitleUsesTypedTextNotFileText() {
        var c = Conversation(source: .chat)
        c.addMessage(role: .user, content: ChatAttachmentFormat.compose(typed: "", attachments: [text("plan.md", "long body")]))
        XCTAssertEqual(c.title, "plan.md")
    }

    func testMessageLimitIsThePortals() {
        XCTAssertNil(ChatAttachmentFormat.sizeError(String(repeating: "a", count: 32_000)))
        let err = ChatAttachmentFormat.sizeError(String(repeating: "a", count: 32_001))
        XCTAssertNotNil(err)
        XCTAssertTrue(err!.contains("32,000"))
        // UTF-16 code units, like JavaScript's length: an emoji is two.
        XCTAssertEqual(ChatAttachmentFormat.jsLength("😀"), 2)
    }

    func testClipCutsLongTextWithANote() {
        let (short, c1) = ChatAttachmentFormat.clip("abc", max: 10)
        XCTAssertEqual(short, "abc")
        XCTAssertFalse(c1)
        let (long, c2) = ChatAttachmentFormat.clip(String(repeating: "x", count: 50), max: 10)
        XCTAssertTrue(c2)
        XCTAssertTrue(long.hasPrefix(String(repeating: "x", count: 10) + "\n"))
        XCTAssertTrue(long.hasSuffix(ChatAttachmentFormat.truncatedNote))
    }

    func testTextFileLimitsAndBinary() {
        guard case .success(let a) = ChatAttachmentReader.text(data: Data("hello".utf8), name: "a.txt") else { return XCTFail() }
        XCTAssertEqual(a.text, "hello")
        guard case .failure(let bin) = ChatAttachmentReader.text(data: Data([0x61, 0x00, 0x62]), name: "b.txt") else { return XCTFail() }
        XCTAssertTrue(bin.message.contains("binary"))
        guard case .failure(let big) = ChatAttachmentReader.text(data: Data(repeating: 0x61, count: 40_000), name: "c.txt") else { return XCTFail() }
        XCTAssertTrue(big.message.contains("32,000"))
        guard case .failure(let huge) = ChatAttachmentReader.text(data: Data(repeating: 0x61, count: 300 * 1024), name: "d.log") else { return XCTFail() }
        XCTAssertEqual(huge.message, "d.log is 300 KB; text files can be up to 200 KB.")
    }

    func testReadsAPdfsText() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let url = dir.appendingPathComponent("report.pdf")
        let data = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 612, height: 792)).pdfData { ctx in
            ctx.beginPage()
            ("Quarterly revenue grew" as NSString).draw(at: CGPoint(x: 72, y: 72), withAttributes: [.font: UIFont.systemFont(ofSize: 18)])
        }
        try data.write(to: url)
        guard case .success(let a) = await ChatAttachmentReader.read(url: url) else { return XCTFail("not read") }
        XCTAssertEqual(a.kind, .pdf)
        XCTAssertEqual(a.name, "report.pdf")
        XCTAssertTrue(a.text?.contains("Quarterly revenue grew") == true, a.text ?? "nil")
        XCTAssertTrue(ChatAttachmentFormat.compose(typed: "", attachments: [a]).contains("Attached file report.pdf:\n```\nQuarterly revenue grew"))
    }

    func testRefusesAnUnknownBinaryFile() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).bin")
        try Data([0, 1, 2, 3]).write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        guard case .failure(let e) = await ChatAttachmentReader.read(url: url) else { return XCTFail() }
        XCTAssertTrue(e.message.contains("can't be attached"))
    }
}
