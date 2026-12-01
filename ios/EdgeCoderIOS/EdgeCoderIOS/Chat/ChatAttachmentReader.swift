import Foundation
import ImageIO
import PDFKit
import UIKit
import UniformTypeIdentifiers
import Vision

/// Reads a picked, photographed or shared file into a composer attachment (ChatAttachmentFormat),
/// or says why it can't be attached. Runs off the main thread (PDF and image text take a moment).
enum ChatAttachmentReader {
    struct Failure: Error, Equatable { let message: String }

    /// A file on disk (a security-scoped URL from the file picker is opened here).
    static func read(url: URL, name: String? = nil) async -> Result<ChatAttachment, Failure> {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let fileName = name ?? url.lastPathComponent
        let mediaType = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? ""
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        guard let kind = ChatAttachmentFormat.classify(name: fileName, mediaType: mediaType) ?? sniffText(url: url, size: size) else {
            return .failure(Failure(message: "\(fileName) can't be attached. You can attach \(ChatAttachmentFormat.supportedTypes)."))
        }
        if let tooBig = sizeLimitError(kind: kind, name: fileName, size: size) { return .failure(Failure(message: tooBig)) }
        switch kind {
        case .text:
            guard let data = try? Data(contentsOf: url) else { return .failure(Failure(message: "\(fileName) couldn't be read.")) }
            return text(data: data, name: fileName)
        case .pdf:
            return pdf(url: url, name: fileName, size: size)
        case .image:
            return image(url: url, name: fileName, size: size)
        case .archive, .document:
            return .success(ChatAttachment(name: fileName, kind: kind, size: size, text: nil, detail: "Can't be read in chat; the model gets its name"))
        }
    }

    /// An image from the photo library or the camera.
    static func read(imageData data: Data, name: String) async -> Result<ChatAttachment, Failure> {
        if data.count > ChatAttachmentFormat.imageMaxBytes {
            return .failure(Failure(message: sizeLimitError(kind: .image, name: name, size: data.count) ?? "\(name) is too large."))
        }
        return await image(data: data, name: name)
    }

    static func sizeLimitError(kind: ChatAttachmentKind, name: String, size: Int) -> String? {
        let f = ChatAttachmentFormat.self
        let (limit, what): (Int, String) = {
            switch kind {
            case .text: return (f.textMaxBytes, "text files")
            case .pdf: return (f.pdfMaxBytes, "PDFs")
            case .image: return (f.imageMaxBytes, "images")
            case .document: return (f.documentMaxBytes, "documents")
            case .archive: return (f.archiveMaxBytes, "zips")
            }
        }()
        guard size > limit else { return nil }
        return "\(name) is \(f.formatBytes(size)); \(what) can be up to \(f.formatBytes(limit))."
    }

    /// A text file: UTF-8 (else Latin-1), refused when it looks binary or can't fit in a message.
    static func text(data: Data, name: String) -> Result<ChatAttachment, Failure> {
        if data.count > ChatAttachmentFormat.textMaxBytes {
            return .failure(Failure(message: sizeLimitError(kind: .text, name: name, size: data.count)!))
        }
        if data.contains(0) { return .failure(Failure(message: "\(name) looks like a binary file, not text.")) }
        guard let s = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1) else {
            return .failure(Failure(message: "\(name) couldn't be read as text."))
        }
        let n = ChatAttachmentFormat.jsLength(s)
        if n > ChatAttachmentFormat.messageMaxChars {
            return .failure(Failure(message: "\(name) is \(n.formatted()) characters; one chat message can be up to \(ChatAttachmentFormat.messageMaxChars.formatted()) with its files."))
        }
        return .success(ChatAttachment(name: name, kind: .text, size: data.count, text: s, detail: nil))
    }

    /// A PDF: its text (PDFKit), cut to fit a message; a PDF without text (a scan) is read like an
    /// image, page by page, up to a few pages.
    static func pdf(url: URL, name: String, size: Int) -> Result<ChatAttachment, Failure> {
        guard let doc = PDFDocument(url: url) else { return .failure(Failure(message: "\(name) couldn't be opened as a PDF.")) }
        if doc.isLocked { return .failure(Failure(message: "\(name) is password-protected; unlock it and attach it again.")) }
        var pages: [String] = []
        for i in 0..<doc.pageCount {
            let t = doc.page(at: i)?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !t.isEmpty { pages.append(t) }
            if ChatAttachmentFormat.jsLength(pages.joined(separator: "\n\n")) > ChatAttachmentFormat.extractedTextMaxChars { break }
        }
        var raw = pages.joined(separator: "\n\n")
        var how = "Text from the PDF"
        if raw.isEmpty {
            // A scan: recognize the text on the first pages.
            var scanned: [String] = []
            for i in 0..<min(doc.pageCount, 10) {
                guard let page = doc.page(at: i) else { continue }
                let img = page.thumbnail(of: CGSize(width: 1600, height: 1600), for: .mediaBox)
                if let cg = img.cgImage, let t = recognizeText(cg), !t.isEmpty { scanned.append(t) }
            }
            raw = scanned.joined(separator: "\n\n")
            how = "Text recognized in the PDF"
        }
        guard !raw.isEmpty else {
            return .success(ChatAttachment(name: name, kind: .pdf, size: size, text: nil, detail: "No text found; the model gets its name"))
        }
        let (text, clipped) = ChatAttachmentFormat.clip(raw)
        return .success(ChatAttachment(name: name, kind: .pdf, size: size, text: text,
                                       detail: clipped ? "\(how) (first part)" : how))
    }

    /// An image: the text in it (Vision), sent as text; no chat model reads the picture itself.
    static func image(data: Data, name: String) async -> Result<ChatAttachment, Failure> {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil) else {
            return .failure(Failure(message: "\(name) couldn't be opened as an image."))
        }
        return image(source: src, name: name, size: data.count)
    }

    /// An image file, decoded straight from disk at a bounded size (the share extension has little
    /// memory: a 48 MP photo decoded whole is ~190 MB).
    static func image(url: URL, name: String, size: Int) -> Result<ChatAttachment, Failure> {
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else {
            return .failure(Failure(message: "\(name) couldn't be opened as an image."))
        }
        return image(source: src, name: name, size: size)
    }

    /// The longest side an image is read at: enough for Vision to read a phone screenshot or a page.
    static let imageReadMaxPixels = 3000

    private static func image(source: CGImageSource, name: String, size: Int) -> Result<ChatAttachment, Failure> {
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: imageReadMaxPixels,
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, opts as CFDictionary) else {
            return .failure(Failure(message: "\(name) couldn't be opened as an image."))
        }
        if let raw = recognizeText(cg), !raw.isEmpty {
            let (text, clipped) = ChatAttachmentFormat.clip(raw)
            return .success(ChatAttachment(name: name, kind: .image, size: size, text: text,
                                           detail: clipped ? "Text in the image (first part)" : "Text in the image"))
        }
        return .success(ChatAttachment(name: name, kind: .image, size: size, text: nil,
                                       detail: "The model can't see images; it gets the name"))
    }

    /// The text Vision reads in an image, line by line (nil when it fails).
    static func recognizeText(_ image: CGImage, orientation: CGImagePropertyOrientation = .up) -> String? {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = true
        let handler = VNImageRequestHandler(cgImage: image, orientation: orientation)
        do { try handler.perform([request]) } catch { return nil }
        let lines = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
        return lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// A file of no known type that is plainly text (e.g. a README with no extension).
    private static func sniffText(url: URL, size: Int) -> ChatAttachmentKind? {
        guard size > 0, size <= ChatAttachmentFormat.textMaxBytes,
              let data = try? Data(contentsOf: url), !data.contains(0),
              String(data: data, encoding: .utf8) != nil else { return nil }
        return .text
    }
}
