import Foundation
#if os(macOS)
import AppKit
typealias Pasteboard = NSPasteboard
#else
import UIKit
import UniformTypeIdentifiers
typealias Pasteboard = UIPasteboard
#endif

// What lands on the clipboard. Text is copied twice over: as HTML, so a document, a mail or a spreadsheet gets real
// headings, lists, links and tables in its own font and colours; and as plain text without the markdown, for a chat
// or a terminal. Code is copied as the code and nothing else.

/// A stretch of text in one look.
struct Span: Equatable {
    var text: String
    var bold = false, italic = false, struck = false, code = false
    /// Only web links: an agent's "[a.ts](src/a.ts)" is its words.
    var link: URL?

    private static let address = #/https?://[^\s<>"'`\])]+/#

    /// Bold, italics, code and links inside a line of markdown.
    static func parse(_ s: String) -> [Span] {
        guard let a = try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) else { return [Span(text: s)] }
        var out: [Span] = []
        for run in a.runs {
            let how = run.inlinePresentationIntent ?? []
            var span = Span(text: String(a[run.range].characters), bold: how.contains(.stronglyEmphasized), italic: how.contains(.emphasized), struck: how.contains(.strikethrough), code: how.contains(.code))
            if let l = run.link, ["http", "https"].contains(l.scheme?.lowercased() ?? "") { span.link = l }
            for piece in span.link == nil && !span.code ? span.linked() : [span] {
                if let last = out.last, last.alike(piece) { out[out.count - 1].text += piece.text } else { out.append(piece) }
            }
        }
        return out
    }

    private func alike(_ o: Span) -> Bool { bold == o.bold && italic == o.italic && struck == o.struck && code == o.code && link == o.link }

    private func with(_ text: Substring, link: URL? = nil) -> Span {
        var s = self
        s.text = String(text)
        s.link = link
        return s
    }

    /// Cut at the web addresses written out in it, which become links.
    func linked() -> [Span] {
        guard text.contains("://") else { return [self] }
        var out: [Span] = [], at = text.startIndex
        for m in text.matches(of: Self.address) {
            var end = m.range.upperBound
            while end > m.range.lowerBound, ".,;:!?*_".contains(text[text.index(before: end)]) { end = text.index(before: end) }
            guard let url = URL(string: String(text[m.range.lowerBound..<end])) else { continue }
            if at < m.range.lowerBound { out.append(with(text[at..<m.range.lowerBound])) }
            out.append(with(text[m.range.lowerBound..<end], link: url))
            at = end
        }
        if at < text.endIndex { out.append(with(text[at...])) }
        return out
    }

    /// The part of a line of spans between two UTF-16 offsets.
    static func cut(_ spans: [Span], _ range: Range<Int>) -> [Span] {
        var out: [Span] = [], at = 0
        for s in spans {
            let units = s.text.utf16, n = units.count
            defer { at += n }
            let from = max(range.lowerBound - at, 0), to = min(range.upperBound - at, n)
            guard from < to else { continue }
            var piece = s
            piece.text = String(decoding: units.dropFirst(from).prefix(to - from), as: UTF16.self)
            out.append(piece)
        }
        return out
    }
}

/// One block of a message: what is drawn (RichText.swift), and what a selection is turned into to be copied.
enum Part: Equatable {
    case para([Span])
    case heading([Span], big: Bool)
    case item([Span], marker: String, depth: Int)
    case quote([Span])
    case code(String)
    /// Rows of cells; the first row is the header.
    case table([[[Span]]])

    static func parse(_ markdown: String) -> [Part] {
        MD.parse(markdown).flatMap { piece -> [Part] in
            switch piece {
            case .para(let s): [.para(Span.parse(s))]
            case .heading(let s, let big): [.heading(Span.parse(s), big: big)]
            case .quote(let s): [.quote(Span.parse(s))]
            case .code(let s, _): [.code(s)]
            case .list(let items): items.map { .item(Span.parse($0.text), marker: $0.marker, depth: $0.depth) }
            case .table(let rows): [.table(rows.map { $0.map(Span.parse) })]
            }
        }
    }

    var isItem: Bool { if case .item = self { true } else { false } }
}

/// Parts of a message on their way to the clipboard.
struct Copied {
    var parts: [Part]
    /// A link's address goes behind its words in the plain text. Off for a selection, which is copied as it reads.
    var addresses = true
    /// The user's own words, copied as typed.
    var typed = false
    /// Goes on the clipboard as the plain text, in place of `plain`.
    var says: String?

    /// Code alone, or a few words in one look, is copied without HTML: it takes on the look of what it is pasted into.
    private var bare: Bool {
        if typed { return true }
        return switch parts.count == 1 ? parts[0] : nil {
        case .code: true
        case .para(let spans): spans.count < 2 && spans.allSatisfy { !$0.bold && !$0.italic && !$0.struck && $0.link == nil }
        default: false
        }
    }

    func put(on board: Pasteboard = .general) {
        #if os(macOS)
        board.clearContents()
        // HTML first: it is what an app that takes both should pick.
        if !bare { board.setString(html, forType: .html) }
        board.setString(says ?? plain, forType: .string)
        #else
        var item: [String: Any] = [UTType.utf8PlainText.identifier: says ?? plain]
        if !bare { item[UTType.html.identifier] = Data(html.utf8) }
        board.items = [item]
        #endif
    }

    // MARK: Plain text

    var plain: String {
        join { part in
            switch part {
            case .para(let s), .heading(let s, _), .quote(let s): words(s)
            case .item(let s, let marker, let depth): listed(words(s), marker == "•" ? "-" : marker, depth)
            case .code(let code): code
            // Tabs between cells: a spreadsheet puts them in columns.
            case .table(let rows): rows.map { $0.map { words($0).replacingOccurrences(of: "\n", with: " ") }.joined(separator: "\t") }.joined(separator: "\n")
            }
        }
    }

    private func words(_ spans: [Span]) -> String {
        spans.map { s in
            guard addresses, let l = s.link?.absoluteString, l != s.text else { return s.text }
            return "\(s.text) (\(l))"
        }.joined()
    }

    // MARK: Markdown

    var markdown: String {
        join { part in
            switch part {
            case .para(let s): Self.marked(s)
            case .heading(let s, let big): (big ? "## " : "### ") + Self.marked(s)
            case .quote(let s): "> " + Self.marked(s).replacingOccurrences(of: "\n", with: "\n> ")
            case .item(let s, let marker, let depth): listed(Self.marked(s), marker == "•" ? "-" : marker, depth)
            case .code(let code): "```\n\(code)\n```"
            case .table(let rows):
                rows.enumerated().map { i, row in
                    "| " + row.map { Self.marked($0).replacingOccurrences(of: "|", with: "\\|") }.joined(separator: " | ") + " |" + (i == 0 ? "\n|" + String(repeating: " --- |", count: row.count) : "")
                }.joined(separator: "\n")
            }
        }
    }

    private static func marked(_ spans: [Span]) -> String {
        spans.map { s in
            var t = s.code ? "`\(s.text)`" : s.text
            if s.bold { t = "**\(t)**" }
            if s.italic { t = "*\(t)*" }
            if s.struck { t = "~~\(t)~~" }
            if let l = s.link?.absoluteString, l != s.text { t = "[\(t)](\(l))" }
            return t
        }.joined()
    }

    /// Blocks a blank line apart, and a list's items on lines of their own.
    private func join(_ text: (Part) -> String) -> String {
        var out = ""
        for (i, part) in parts.enumerated() {
            if i > 0 { out += part.isItem && parts[i - 1].isItem ? "\n" : "\n\n" }
            out += text(part)
        }
        return out
    }

    private func listed(_ text: String, _ marker: String, _ depth: Int) -> String {
        let pad = String(repeating: "   ", count: depth)
        return pad + marker + " " + text.replacingOccurrences(of: "\n", with: "\n" + pad + String(repeating: " ", count: marker.count + 1))
    }

    // MARK: HTML

    /// Says what each thing is and nothing about its font or colour, so it takes on the look of the page it lands on.
    var html: String {
        var out = "<meta charset=\"utf-8\">"
        // Words from inside one paragraph go into the line they are pasted in.
        if parts.count == 1, !addresses, case .para(let spans) = parts[0] { return out + Self.tagged(spans) }
        var lists: [(tag: String, depth: Int)] = []
        func close(to depth: Int) {
            while let last = lists.last, last.depth > depth { out += "</li></\(lists.removeLast().tag)>" }
        }
        for part in parts {
            if !part.isItem { close(to: -1) }
            switch part {
            case .para(let s): out += "<p>\(Self.tagged(s))</p>"
            case .heading(let s, let big): out += big ? "<h2>\(Self.tagged(s))</h2>" : "<h3>\(Self.tagged(s))</h3>"
            case .quote(let s): out += "<blockquote>\(Self.tagged(s))</blockquote>"
            case .code(let code): out += "<pre><code>\(Self.escaped(code))</code></pre>"
            case .item(let s, let marker, let depth):
                let tag = marker == "•" ? "ul" : "ol", first = marker == "•" || marker == "1." ? "" : " start=\"\(marker.dropLast())\""
                close(to: depth)
                if let last = lists.last, last.depth == depth, last.tag != tag { close(to: depth - 1) }
                if lists.last?.depth == depth { out += "</li>" } else {
                    out += "<\(tag)\(first)>"
                    lists.append((tag, depth))
                }
                out += "<li>\(Self.tagged(s))"
            case .table(let rows):
                // Mail and documents draw a table's lines only when it says so itself.
                let box = "border:1px solid #bbb;padding:4px 8px;text-align:left;vertical-align:top"
                out += "<table style=\"border-collapse:collapse\">" + rows.enumerated().map { i, row in
                    "<tr>" + row.map { i == 0 ? "<th style=\"\(box)\">\(Self.tagged($0))</th>" : "<td style=\"\(box)\">\(Self.tagged($0))</td>" }.joined() + "</tr>"
                }.joined() + "</table>"
            }
        }
        close(to: -1)
        return out
    }

    private static func tagged(_ spans: [Span]) -> String {
        spans.map { s in
            var t = escaped(s.text).replacingOccurrences(of: "\n", with: "<br>")
            if s.code { t = "<code>\(t)</code>" }
            if s.bold { t = "<b>\(t)</b>" }
            if s.italic { t = "<i>\(t)</i>" }
            if s.struck { t = "<s>\(t)</s>" }
            if let l = s.link { t = "<a href=\"\(escaped(l.absoluteString))\">\(t)</a>" }
            return t
        }.joined()
    }

    private static func escaped(_ s: String) -> String {
        s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
    }
}

enum Clipboard {
    /// Plain text as it is: a link, a command, the markdown itself.
    static func copy(_ text: String) {
        #if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #else
        UIPasteboard.general.string = text
        #endif
    }

    /// A message an agent wrote, formatted.
    static func copy(markdown: String) { Copied(parts: Part.parse(markdown)).put() }

    /// A conversation: formatted for a document, and as markdown for everything else.
    static func copy(transcript: String) { Copied(parts: Part.parse(transcript), says: transcript).put() }
}
