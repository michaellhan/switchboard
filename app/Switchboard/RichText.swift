import SwiftUI
#if os(macOS)
import AppKit
typealias PlatformFont = NSFont
private typealias Representable = NSViewRepresentable
#else
import UIKit
typealias PlatformFont = UIFont
private typealias Representable = UIViewRepresentable
#endif

// A whole message as one piece of text, so a selection runs from a heading through a list and a code block to the
// last line, which SwiftUI's own Text can't do: there each paragraph is selected by itself, and on an iPhone only as a
// whole. The system's text view draws the words; the boxes behind code and quotes, the copy buttons, and the tables
// (which scroll sideways and have a place held open for them in the text) are SwiftUI views laid at the spots the
// text's layout gives.

/// How a message is drawn. A change of any of it builds the text again.
struct Look: Equatable {
    /// Something said along the way: smaller and muted, so the answer stands out.
    var quiet = false
    var scale: CGFloat = 1
    var typeSize: DynamicTypeSize = .large

    var ink: PlatformColor { PlatformColor(quiet ? Theme.muted : Theme.text) }
    /// Between lines, blocks and a list's items.
    var leading: CGFloat { 5 * scale }
    var gap: CGFloat { (quiet ? 9 : 14) * scale }
    var itemGap: CGFloat { (quiet ? 5 : 8) * scale }

    var base: PlatformFont {
        #if os(iOS)
        if !quiet { return .preferredFont(forTextStyle: .body) }
        #endif
        return .systemFont(ofSize: (quiet ? 13.5 : 15) * scale)
    }

    func heading(big: Bool) -> PlatformFont {
        #if os(iOS)
        let size = big && !quiet ? PlatformFont.preferredFont(forTextStyle: .title3).pointSize : base.pointSize
        #else
        let size = big && !quiet ? 16 * scale : base.pointSize
        #endif
        return .systemFont(ofSize: size, weight: .semibold)
    }

    var code: PlatformFont { .monospacedSystemFont(ofSize: 12.5 * scale, weight: .regular) }
    /// One character of code.
    var column: CGFloat { ("0" as NSString).size(withAttributes: [.font: code]).width }
}

private extension NSAttributedString.Key {
    /// Code inside a line: a tinted pill is drawn behind it.
    static let pill = NSAttributedString.Key("switchboard.pill")
    /// A block of code.
    static let block = NSAttributedString.Key("switchboard.block")
}

/// Draws the pills, and the selection.
private final class PillLayout: NSLayoutManager, NSLayoutManagerDelegate {
    /// What each block of the message covers: all of it, where its words start, and whether a view stands in its place.
    var blocks: [(range: NSRange, words: Int, held: Bool)] = []

    /// The selection on each line, as wide as its words. The system's own runs to the edge and through the gaps between
    /// blocks, across the boxes around code.
    func marks(_ sel: NSRange) -> [CGRect] {
        guard let box = textContainers.first, let text = textStorage?.string as NSString? else { return [] }
        var out: [CGRect] = []
        for block in blocks where !block.held {
            // A list's markers are left out, as on a page.
            let words = NSRange(location: block.words, length: max(NSMaxRange(block.range) - block.words, 0))
            guard let on = words.intersection(sel), on.length > 0 else { continue }
            let run = glyphRange(forCharacterRange: on, actualCharacterRange: nil)
            enumerateLineFragments(forGlyphRange: run) { line, _, _, lineGlyphs, _ in
                guard let part = run.intersection(lineGlyphs), part.length > 0 else { return }
                let chars = self.characterRange(forGlyphRange: part, actualGlyphRange: nil)
                var end = NSMaxRange(chars)
                while end > chars.location, let c = Unicode.Scalar(text.character(at: end - 1)), CharacterSet.whitespacesAndNewlines.contains(c) { end -= 1 }
                let at = self.location(forGlyphAt: part.location), font = self.textStorage?.attribute(.font, at: chars.location, effectiveRange: nil) as? PlatformFont
                // On to the next line where the selection goes on there, otherwise to the foot of the letters.
                let goes = NSMaxRange(part) < NSMaxRange(run), foot = goes ? line.maxY : min(line.minY + at.y - (font?.descender ?? 0) + 1, line.maxY)
                if end > chars.location {
                    let across = self.boundingRect(forGlyphRange: self.glyphRange(forCharacterRange: NSRange(location: chars.location, length: end - chars.location), actualCharacterRange: nil), in: box)
                    out.append(CGRect(x: across.minX, y: line.minY, width: across.width, height: foot - line.minY))
                } else if part.location == lineGlyphs.location {
                    // An empty line in the middle of it.
                    out.append(CGRect(x: line.minX + at.x, y: line.minY, width: 6, height: foot - line.minY))
                }
            }
        }
        return out
    }

    /// Code breaks at its spaces, so "--live" isn't cut in two, and after a slash, so "cd" isn't left alone by a path.
    func layoutManager(_ layoutManager: NSLayoutManager, shouldBreakLineByWordBeforeCharacterAt at: Int) -> Bool {
        guard let storage = textStorage, at > 0, at < storage.length, storage.attribute(.block, at: at, effectiveRange: nil) != nil else { return true }
        return [" ", "\t", "/"].contains((storage.string as NSString).substring(with: NSRange(location: at - 1, length: 1)))
    }

    #if os(macOS)
    // Nothing but the selection has a background here.
    override func fillBackgroundRectArray(_ rects: UnsafePointer<NSRect>, count: Int, forCharacterRange chars: NSRange, color: NSColor) {
        guard let at = firstTextView?.textContainerOrigin else { return }
        color.setFill()
        for mark in marks(chars) { mark.offsetBy(dx: at.x, dy: at.y).fill() }
    }
    #endif

    override func drawBackground(forGlyphRange glyphs: NSRange, at origin: CGPoint) {
        // Draws the selection, which the pills go on top of.
        super.drawBackground(forGlyphRange: glyphs, at: origin)
        if let storage = textStorage, let box = textContainers.first {
            let tint = PlatformColor(Theme.text).withAlphaComponent(0.08)
            storage.enumerateAttribute(.pill, in: characterRange(forGlyphRange: glyphs, actualGlyphRange: nil)) { on, chars, _ in
                guard on != nil, let font = storage.attribute(.font, at: chars.location, effectiveRange: nil) as? PlatformFont else { return }
                let run = glyphRange(forCharacterRange: chars, actualCharacterRange: nil)
                enumerateLineFragments(forGlyphRange: run) { line, _, _, lineGlyphs, _ in
                    guard let part = run.intersection(lineGlyphs), part.length > 0 else { return }
                    let across = self.boundingRect(forGlyphRange: part, in: box)
                    let baseline = line.minY + self.location(forGlyphAt: part.location).y
                    let pill = CGRect(x: across.minX - 2.5, y: baseline - font.ascender - 0.5, width: across.width + 5, height: font.ascender - font.descender + 1).offsetBy(dx: origin.x, dy: origin.y)
                    tint.setFill()
                    #if os(macOS)
                    NSBezierPath(roundedRect: pill, xRadius: 4, yRadius: 4).fill()
                    #else
                    UIBezierPath(roundedRect: pill, cornerRadius: 4).fill()
                    #endif
                }
            }
        }
    }
}

/// Never too short for its text: an iPhone's text view cuts its container to its own height, which leaves out the last
/// line, whose space below it is not part of that height.
final class Endless: NSTextContainer {
    override var size: CGSize {
        get { super.size }
        set { super.size = CGSize(width: newValue.width, height: .greatestFiniteMagnitude) }
    }
}

/// A message's text, where its boxes go, and what a selection in it copies.
final class RichText: ObservableObject {
    /// A part that is drawn with a box: behind the text, or (a table, code too wide to wrap) in its place.
    struct Box: Identifiable {
        let id: Int
        let part: Part
        let rect: CGRect
        /// In the text's place.
        let held: Held?
    }

    /// A view in the text's place, at its own size: wider than the message, it scrolls sideways.
    struct Held: Equatable {
        let size: CGSize
        /// How wide a table's columns are.
        var columns: [CGFloat] = []
    }

    /// A part as it was put in the text.
    private struct Laid: Equatable {
        let part: Part
        let after: CGFloat
        let held: Held?
        /// How wide the markers of its list are.
        let marker: CGFloat
        let last: Bool
    }

    let container = Endless(size: CGSize(width: 100, height: CGFloat.greatestFiniteMagnitude))
    /// Parts held open for a view that the selection covers.
    @Published private(set) var picked: Set<Int> = []
    /// The text has the keyboard: its selection is in colour, not grey.
    @Published private(set) var lit = true
    /// What it was made from: "Copy as Markdown" gives it back.
    private(set) var source = ""
    /// Written by the user: drawn and copied as typed, no markdown in it.
    private(set) var typed = false

    private let storage = NSTextStorage()
    private let layout = PillLayout()
    private var parts: [Part] = []
    private var look = Look()
    private var laid: [Laid] = []
    /// Where each part is in the text, and where its words start (after a list's marker).
    private var spots: [(range: NSRange, words: Int)] = []
    private var dirty = true
    private var width: CGFloat = 0
    private var found: [Box]?
    private var tall: CGFloat?
    private var hugs: [CGFloat: CGSize] = [:]

    private static let pad: CGFloat = 10
    /// Room at the right of a code block's first line for its copy button.
    private static var button: CGFloat { Zoom.fit(38) }

    init() {
        storage.addLayoutManager(layout)
        container.lineFragmentPadding = 0
        layout.delegate = layout
        layout.addTextContainer(container)
    }

    func load(_ text: String, typed: Bool, look: Look) {
        guard text != source || look != self.look || typed != self.typed || (dirty && parts.isEmpty) else { return }
        if text != source || typed != self.typed || parts.isEmpty { parts = typed ? [.para(Span(text: text).linked())] : Part.parse(text) }
        if look != self.look { laid = [] }
        (source, self.typed, self.look) = (text, typed, look)
        dirty = true
        hugs = [:]
    }

    // MARK: Layout

    /// Space above the first line, when the message starts with a box.
    var top: CGFloat { parts.first.map(Self.boxed) == true && laid.first?.held == nil ? Self.pad : 0 }

    /// Lay the text out at this width.
    func fit(_ width: CGFloat) {
        guard dirty || width != self.width else { return }
        let resized = width != self.width
        self.width = width
        found = nil
        tall = nil
        // The text view redraws what changed; asked for the same width again it does nothing.
        if resized { container.size = CGSize(width: width, height: .greatestFiniteMagnitude) }
        build()
        dirty = false
    }

    func height(_ width: CGFloat) -> CGFloat {
        fit(width)
        if let tall { return tall }
        layout.ensureLayout(for: container)
        var bottom = layout.usedRect(for: container).maxY
        if let last = laid.last, last.held == nil, let foot = foot(spots.last?.range) {
            // With room for a link's underline.
            bottom = foot + 1 + (Self.boxed(last.part) ? Self.pad : 0)
        }
        let all = ceil(max(bottom, 0) + top)
        tall = all
        return all
    }

    /// Where the letters of its last line end. The line itself is no measure: whether the space between lines comes after
    /// the last one too depends on the text.
    private func foot(_ range: NSRange?) -> CGFloat? {
        guard let range, range.length > 0, let font = storage.attribute(.font, at: NSMaxRange(range) - 1, effectiveRange: nil) as? PlatformFont else { return nil }
        let glyph = layout.glyphIndexForCharacter(at: NSMaxRange(range) - 1)
        return layout.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil).minY + layout.location(forGlyphAt: glyph).y - font.descender
    }

    /// As wide as its longest line, for a bubble.
    func hug(_ most: CGFloat) -> CGSize {
        if let known = hugs[most] { return known }
        let tall = height(most)
        // By its words: in a text view the layout may call the whole width used.
        let words = layout.marks(NSRange(location: 0, length: storage.length)).map(\.maxX).max() ?? 0
        let size = CGSize(width: min(most, ceil(words) + 1), height: tall)
        hugs[most] = size
        return size
    }

    var boxes: [Box] {
        if let found { return found }
        layout.ensureLayout(for: container)
        var out: [Box] = []
        for (i, l) in laid.enumerated() where l.held != nil || Self.boxed(l.part) {
            let glyphs = layout.glyphRange(forCharacterRange: spots[i].range, actualCharacterRange: nil)
            var lines = CGRect.null
            layout.enumerateLineFragments(forGlyphRange: glyphs) { _, used, _, _, _ in lines = lines.union(used) }
            guard !lines.isNull else { continue }
            let rect = if let held = l.held {
                CGRect(x: 0, y: lines.minY + top, width: min(held.size.width, width), height: Self.place(held.size, in: width).height)
            } else {
                CGRect(x: 0, y: lines.minY + top - Self.pad, width: width, height: (foot(spots[i].range) ?? lines.maxY) - lines.minY + 2 * Self.pad)
            }
            out.append(Box(id: i, part: l.part, rect: rect, held: l.held))
        }
        found = out
        return out
    }

    /// Drawn with a box behind the words.
    private static func boxed(_ p: Part) -> Bool {
        switch p {
        case .code, .quote: true
        default: false
        }
    }

    private func spacing(_ p: Part) -> CGFloat { if case .code = p { 3 * look.scale } else { look.leading } }

    /// The room a held view gets: its own height, and its scroll bar's when it is cut off.
    private static func place(_ size: CGSize, in width: CGFloat) -> CGSize {
        CGSize(width: min(size.width, width), height: size.height + (size.width > width ? Sideways<EmptyView>.bar : 0))
    }

    // MARK: The text

    private func build() {
        let next = plan()
        var same = 0
        while same < min(laid.count, next.count), laid[same] == next[same] { same += 1 }
        guard same < max(laid.count, next.count) else { return }
        // Only what changed is put in again, so a selection further up survives while the rest is being written.
        let start = same < spots.count ? spots[same].range.location : storage.length
        spots.removeSubrange(min(same, spots.count)...)
        let tail = NSMutableAttributedString()
        for l in next[same...] {
            let at = start + tail.length, (text, words) = draw(l)
            tail.append(text)
            spots.append((NSRange(location: at, length: text.length - (l.last ? 0 : 1)), at + words))
        }
        laid = next
        layout.blocks = zip(spots, next).map { ($0.range, $0.words, $1.held != nil) }
        storage.beginEditing()
        storage.replaceCharacters(in: NSRange(location: start, length: storage.length - start), with: tail)
        storage.endEditing()
    }

    private func plan() -> [Laid] {
        var markers: [CGFloat] = Array(repeating: 0, count: parts.count)
        // A list's numbers line up on the right, so "9." and "10." start their text at the same place.
        var i = 0
        while i < parts.count {
            guard parts[i].isItem else { i += 1; continue }
            var j = i, wide = 16 * look.scale
            while j < parts.count, case .item(_, let marker, _) = parts[j] {
                wide = max(wide, ceil((marker as NSString).size(withAttributes: [.font: digits]).width))
                j += 1
            }
            for k in i..<j { markers[k] = wide }
            i = j
        }
        return parts.enumerated().map { i, part in
            let held = holds(part), next = i + 1 < parts.count ? parts[i + 1] : nil
            var after: CGFloat = 0
            if let next {
                after = part.isItem && next.isItem ? look.itemGap : look.gap
                if case .heading = next { after += 10 * look.scale }
                if case .heading = part { after = 8 * look.scale }
                if held == nil { after += (Self.boxed(part) ? Self.pad : 0) - spacing(part) }
                if Self.boxed(next), holds(next) == nil { after += Self.pad }
            }
            return Laid(part: part, after: max(after, 0), held: held, marker: markers[i], last: next == nil)
        }
    }

    /// The size of a part that is drawn as a view of its own: a table, and longer code with lines that don't fit, where
    /// wrapping would break its shape. A long command in a line or two is better wrapped.
    private func holds(_ part: Part) -> Held? {
        switch part {
        case .table(let rows):
            let key = "\(look.scale) \(look.typeSize) \(rows)", columns = TableColumns.of(rows, key: key, scale: look.scale).fit(width)
            return Held(size: Measured.size("\(columns) \(key)") { TableGrid(rows: rows, columns: columns) }, columns: columns)
        case .code(let code):
            let lines = code.split(separator: "\n", omittingEmptySubsequences: false)
            let longest = lines.map { $0.reduce(0) { $0 + ($1 == "\t" ? 4 : 1) } }.max() ?? 0
            guard lines.count > 3, CGFloat(longest) * look.column > width - 2 * 12 else { return nil }
            return Held(size: Measured.size("\(look.scale) \(code)") { CodeText(code: code) })
        default:
            return nil
        }
    }

    private var digits: PlatformFont { .monospacedDigitSystemFont(ofSize: look.base.pointSize, weight: .regular) }

    private func draw(_ l: Laid) -> (text: NSAttributedString, words: Int) {
        let out = NSMutableAttributedString(), style = NSMutableParagraphStyle()
        var words = 0
        style.lineSpacing = l.held == nil ? spacing(l.part) : 0
        style.paragraphSpacing = l.after
        if let held = l.held {
            let place = Self.place(held.size, in: width), hole = NSTextAttachment()
            hole.bounds = CGRect(origin: .zero, size: place)
            #if os(macOS)
            hole.image = NSImage(size: place)
            #else
            hole.image = UIGraphicsImageRenderer(size: CGSize(width: 1, height: 1)).image { _ in }
            #endif
            out.append(NSAttributedString(attachment: hole))
            out.addAttribute(.font, value: PlatformFont.systemFont(ofSize: 1), range: NSRange(location: 0, length: 1))
        } else {
            switch l.part {
            case .para(let spans):
                out.append(line(spans, look.base))
            case .heading(let spans, let big):
                out.append(line(spans, look.heading(big: big)))
                #if os(iOS)
                out.addAttribute(.accessibilityTextHeadingLevel, value: big ? 2 : 3, range: NSRange(location: 0, length: out.length))
                #endif
            case .quote(let spans):
                style.firstLineHeadIndent = 16
                style.headIndent = 16
                style.tailIndent = -12
                out.append(line(spans, look.base))
            case .item(let spans, let marker, let depth):
                let left = CGFloat(depth) * (l.marker + 8), start = left + l.marker + 8
                style.tabStops = [NSTextTab(textAlignment: .right, location: left + l.marker), NSTextTab(textAlignment: .left, location: start)]
                style.headIndent = start
                out.append(NSAttributedString(string: "\t\(marker == "•" && depth > 0 ? "◦" : marker)\t", attributes: [.font: digits, .foregroundColor: PlatformColor(Theme.muted)]))
                words = out.length
                out.append(line(spans, look.base))
            case .code(let code):
                return (coded(code, l), 0)
            case .table:
                break
            }
        }
        if !l.last { out.append(NSAttributedString(string: "\n", attributes: [.font: l.held == nil ? look.base : PlatformFont.systemFont(ofSize: 1)])) }
        out.addAttribute(.paragraphStyle, value: style, range: NSRange(location: 0, length: out.length))
        return (out, words)
    }

    /// A block of code: each line is a paragraph, and one that wraps goes on a little further in.
    private func coded(_ code: String, _ l: Laid) -> NSAttributedString {
        let out = NSMutableAttributedString(), lines = code.components(separatedBy: "\n")
        for (i, text) in lines.enumerated() {
            let style = NSMutableParagraphStyle()
            style.lineSpacing = spacing(l.part)
            style.firstLineHeadIndent = 12
            style.headIndent = 12 + 2 * look.column
            style.tailIndent = i == 0 ? -Self.button : -12
            style.tabStops = []
            style.defaultTabInterval = 4 * look.column
            style.lineBreakMode = .byWordWrapping
            if i == lines.count - 1 { style.paragraphSpacing = l.after }
            let end = i == lines.count - 1 && l.last ? "" : "\n"
            out.append(NSAttributedString(string: text + end, attributes: [.font: look.code, .foregroundColor: look.ink, .paragraphStyle: style, .block: true]))
        }
        return out
    }

    private func line(_ spans: [Span], _ font: PlatformFont) -> NSAttributedString {
        let out = NSMutableAttributedString()
        let strong = font.fontDescriptor.symbolicTraits.contains(Self.boldTrait)
        for s in spans {
            var how: [NSAttributedString.Key: Any] = [.foregroundColor: look.ink]
            var face = s.code ? PlatformFont.monospacedSystemFont(ofSize: font.pointSize * 0.88, weight: s.bold || strong ? .semibold : .regular) : s.bold ? .systemFont(ofSize: font.pointSize, weight: .semibold) : font
            if s.italic {
                #if os(macOS)
                face = NSFont(descriptor: face.fontDescriptor.withSymbolicTraits(face.fontDescriptor.symbolicTraits.union(.italic)), size: face.pointSize) ?? face
                #else
                if let slanted = face.fontDescriptor.withSymbolicTraits(face.fontDescriptor.symbolicTraits.union(.traitItalic)) { face = UIFont(descriptor: slanted, size: face.pointSize) }
                #endif
            }
            how[.font] = face
            if s.code { how[.pill] = true }
            if s.struck { how[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            // A link keeps the text's colour and is underlined instead.
            if let l = s.link {
                how[.link] = l
                how[.underlineStyle] = NSUnderlineStyle.single.rawValue
                how[.underlineColor] = PlatformColor(Theme.text).withAlphaComponent(0.35)
            }
            // A line break inside a block is not a new paragraph.
            out.append(NSAttributedString(string: s.text.replacingOccurrences(of: "\n", with: "\u{2028}"), attributes: how))
        }
        return out
    }

    #if os(macOS)
    private static let boldTrait = NSFontDescriptor.SymbolicTraits.bold
    #else
    private static let boldTrait = UIFontDescriptor.SymbolicTraits.traitBold
    #endif

    // MARK: Copying

    /// The whole message.
    var whole: Copied { Copied(parts: parts, typed: typed) }

    /// What a selection holds. Blocks that are only partly in it are cut to it.
    func copied(_ sel: NSRange) -> Copied? {
        var out: [Part] = []
        for (i, spot) in spots.enumerated() {
            guard let both = spot.range.intersection(sel), both.length > 0 else { continue }
            let l = laid[i], cut = max(both.location - spot.words, 0)..<max(NSMaxRange(both) - spot.words, 0)
            if l.held != nil { out.append(l.part); continue }
            switch l.part {
            case .para(let s): out.append(.para(Span.cut(s, cut)))
            case .heading(let s, let big): out.append(.heading(Span.cut(s, cut), big: big))
            case .quote(let s): out.append(.quote(Span.cut(s, cut)))
            case .item(let s, let marker, let depth):
                let words = Span.cut(s, cut)
                // Part of one item is a few words, not a list.
                if both.location > spot.words || cut.isEmpty { if !words.isEmpty { out.append(.para(words)) } } else { out.append(.item(words, marker: marker, depth: depth)) }
            case .code(let code):
                out.append(.code(String(decoding: code.utf16.dropFirst(cut.lowerBound).prefix(cut.count), as: UTF16.self)))
            case .table: out.append(l.part)
            }
        }
        guard !out.isEmpty else { return nil }
        if sel.length >= storage.length { return whole }
        // One block on its own is its words: no heading, bullet or quote around them.
        if out.count == 1 {
            switch out[0] {
            case .heading(let s, _), .quote(let s), .item(let s, _, _): out = [.para(s)]
            default: break
            }
        }
        return Copied(parts: out, addresses: false, typed: typed)
    }

    func select(_ sel: NSRange) {
        let now = Set(laid.indices.filter { laid[$0].held != nil && sel.length > 0 && spots[$0].range.intersection(sel)?.length ?? 0 > 0 })
        guard now != picked else { return }
        Task { @MainActor in picked = now }
    }

    func light(_ on: Bool) {
        Task { @MainActor in if lit != on { lit = on } }
    }

    /// The selection on a screen that draws it from these: the views in the text's place count too.
    func marks(_ sel: NSRange) -> [CGRect] {
        // Inside them, so that the colour behind doesn't show around their corners.
        let held = boxes.filter { $0.held != nil && spots[$0.id].range.intersection(sel)?.length ?? 0 > 0 }.map { box in
            CGRect(x: box.rect.minX + 6, y: box.rect.minY + 6, width: max(box.rect.width - 12, 1), height: max(box.held!.size.height - 12, 1))
        }
        return (layout.marks(sel).map { $0.offsetBy(dx: 0, dy: top) } + held).sorted { ($0.minY, $0.minX) < ($1.minY, $1.minX) }
    }
}

/// How a table's columns share the width there is.
private struct TableColumns {
    /// Each on one line, and the narrowest it still reads well at.
    let whole: [CGFloat], least: [CGFloat]
    /// Each cell's words on one line.
    let cells: [[CGFloat]]
    let scale: CGFloat
    static let side: CGFloat = 10
    /// Room in the header for the copy button.
    static var button: CGFloat { Zoom.fit(34) }

    private static var known: [String: TableColumns] = [:]

    static func of(_ rows: [[[Span]]], key: String, scale: CGFloat) -> TableColumns {
        if let have = known[key] { return have }
        #if os(macOS)
        let size = 13.5 * scale
        #else
        let size = UIFont.preferredFont(forTextStyle: .callout).pointSize
        #endif
        func wide(_ text: String, _ span: Span, _ header: Bool) -> CGFloat {
            let weight: PlatformFont.Weight = span.bold ? .bold : header ? .semibold : .regular
            return (text as NSString).size(withAttributes: [.font: span.code ? PlatformFont.monospacedSystemFont(ofSize: size, weight: weight) : .monospacedDigitSystemFont(ofSize: size, weight: weight)]).width
        }
        let count = rows.map(\.count).max() ?? 0
        var whole = [CGFloat](repeating: 64 * scale, count: count), least = whole
        var cells: [[CGFloat]] = []
        for (r, row) in rows.enumerated() {
            cells.append(row.map { $0.reduce(0) { $0 + wide($1.text, $1, r == 0) } })
            for (i, cell) in row.enumerated() {
                let pad = 2 * side + (r == 0 && i == count - 1 ? button - side : 0)
                // A point or two over, so that nothing wraps for a rounding.
                whole[i] = max(whole[i], ceil(cells[r][i]) + 2 + pad)
                let word = cell.flatMap { s in s.text.split(whereSeparator: \.isWhitespace).map { wide(String($0), s, r == 0) } }.max() ?? 0
                least[i] = max(least[i], ceil(word) + 2 + pad)
            }
        }
        // Text is not squeezed to its longest word, and one endless word may break.
        for i in 0..<count { least[i] = min(whole[i], max(min(least[i], 200 * scale), 100 * scale)) }
        if known.count > 200 { known = [:] }
        let made = TableColumns(whole: whole, least: least, cells: cells, scale: scale)
        known[key] = made
        return made
    }

    /// On one line each if they fit. Otherwise the long ones wrap. Where even that is too narrow to read, the table is
    /// wider than the message and scrolls.
    func fit(_ width: CGFloat) -> [CGFloat] {
        if whole.reduce(0, +) <= width { return whole }
        guard least.reduce(0, +) <= width else { return zip(whole, least).map { min($0, max($1, 300 * scale)) } }
        // The short ones keep their line and the rest share alike, or the ones with more to say get more: whichever makes
        // the shorter table.
        return [0, 0.5, 1].map { share(width, by: $0) }.min { lines($0) < lines($1) }!
    }

    private func share(_ width: CGFloat, by power: CGFloat) -> [CGFloat] {
        func at(_ level: CGFloat) -> [CGFloat] { zip(whole, least).map { min($0, max($1, level * pow($0, power))) } }
        var low: CGFloat = 0, high = width
        for _ in 0..<24 {
            let mid = (low + high) / 2
            if at(mid).reduce(0, +) <= width { low = mid } else { high = mid }
        }
        return at(low).map { $0.rounded(.down) }
    }

    /// About how many lines high the table gets. Words don't fill a line to its end.
    private func lines(_ columns: [CGFloat]) -> CGFloat {
        var all: CGFloat = 0
        for row in cells {
            var most: CGFloat = 1
            for (cell, column) in zip(row, columns) {
                let room = column - 2 * Self.side
                if cell > room { most = max(most, ceil(cell * 1.12 / room)) }
            }
            all += most
        }
        return all
    }
}

/// The size a view wants, measured once.
private enum Measured {
    private static var known: [String: CGSize] = [:]

    static func size(_ key: String, _ view: () -> some View) -> CGSize {
        if let size = known[key] { return size }
        #if os(macOS)
        let size = NSHostingView(rootView: view().fixedSize()).fittingSize
        #else
        let size = UIHostingController(rootView: view().fixedSize()).view.sizeThatFits(CGSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude))
        #endif
        if known.count > 400 { known = [:] }
        known[key] = size
        return size
    }
}

// MARK: The views

/// The markdown agents write: fenced code, headings, lists, quotes, tables, and bold, code and links inside a line. All
/// of it selects as one text. Equatable, so a refresh that changes nothing doesn't parse it again.
struct Markdown: View, Equatable {
    let text: String
    var quiet = false
    /// A message the user typed: no markdown in it, and only as wide as its longest line.
    var typed = false
    @StateObject private var rich = RichText()
    @Environment(\.dynamicTypeSize) private var typeSize

    static func == (a: Markdown, b: Markdown) -> Bool { a.text == b.text && a.quiet == b.quiet && a.typed == b.typed }

    var body: some View {
        let look = Look(quiet: quiet, scale: Zoom.shared.scale, typeSize: typeSize)
        rich.load(text, typed: typed, look: look)
        return WholeText(rich: rich, look: look, text: text, hugs: typed)
            .background(alignment: .topLeading) { spots { if $0.held == nil { Plate(part: $0.part) } } }
            .overlay(alignment: .topLeading) { spots { BoxFront(box: $0, picked: rich.picked.contains($0.id), lit: rich.lit) } }
            .frame(maxWidth: typed ? nil : .infinity, alignment: .leading)
    }

    private func spots(@ViewBuilder _ view: @escaping (RichText.Box) -> some View) -> some View {
        GeometryReader { g in
            let _ = rich.fit(g.size.width)
            ForEach(rich.boxes) { box in
                view(box).frame(width: box.rect.width, height: box.rect.height, alignment: .topLeading).offset(x: box.rect.minX, y: box.rect.minY)
            }
        }
    }
}

/// What is behind a quote and a block of code.
private struct Plate: View {
    let part: Part

    var body: some View {
        switch part {
        case .quote:
            RoundedRectangle(cornerRadius: 9).fill(Theme.inset)
                .overlay(alignment: .leading) { Capsule().fill(Theme.muted).frame(width: 3).padding(.vertical, 9) }
        case .code:
            RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Theme.surface)
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.rule, lineWidth: 1))
        default:
            EmptyView()
        }
    }
}

/// What lies on the text: a code block's copy button, and the views that stand in it.
private struct BoxFront: View {
    let box: RichText.Box
    /// The selection runs over it, in colour or grey.
    let picked: Bool
    let lit: Bool
    #if os(macOS)
    @Environment(\.appearsActive) private var active
    #endif

    var body: some View {
        switch box.part {
        case .code(let code):
            Group {
                if let held = box.held {
                    Sideways(size: held.size, width: box.rect.width, corner: 10) { CodeText(code: code, tint: tint).textSelection(.enabled) }
                } else {
                    Color.clear.allowsHitTesting(false)
                }
            }
            .overlay(alignment: .topTrailing) { CopyMark(what: "Copy code", tint: box.held == nil ? nil : tint) { Copied(parts: [box.part]).put() }.padding(5) }
        case .table(let rows):
            if let held = box.held {
                Sideways(size: held.size, width: box.rect.width, corner: 8) { TableGrid(rows: rows, columns: held.columns, tint: tint).textSelection(.enabled) }
                    .overlay(alignment: .topTrailing) { CopyMark(what: "Copy table", plate: Theme.inset, tint: tint) { Copied(parts: [box.part]).put() }.padding(4) }
            }
        default:
            EmptyView()
        }
    }

    private var tint: Color? {
        guard picked else { return nil }
        #if os(macOS)
        return Color(nsColor: lit && active ? .selectedTextBackgroundColor : .unemphasizedSelectedTextBackgroundColor)
        #else
        return Color(uiColor: .systemBlue).opacity(0.2)
        #endif
    }
}

/// A view in a frame. When it is wider than that it scrolls sideways, with a bar below it that a mouse can drag.
private struct Sideways<Content: View>: View {
    let size: CGSize
    let width: CGFloat
    let corner: CGFloat
    @ViewBuilder let content: Content
    @State private var spot = ScrollPosition(edge: .leading)
    @State private var slide = Slide()

    /// The bar's height, with the space above it.
    static var bar: CGFloat { 16 }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: corner, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            Group {
                if size.width > width {
                    ScrollView(.horizontal) { content }
                        .scrollIndicators(.never)
                        .scrollPosition($spot)
                        .onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.x } action: { slide.x = $1 }
                } else {
                    content
                }
            }
            .frame(width: min(size.width, width), height: size.height, alignment: .topLeading)
            .clipShape(shape)
            .overlay(shape.strokeBorder(Theme.rule, lineWidth: 1).allowsHitTesting(false))
            if size.width > width { SideBar(slide: slide, whole: size.width, width: width) { spot.scrollTo(x: $0) } }
        }
    }
}

/// How far it is scrolled. On its own, so that only the bar is drawn again as it moves.
@Observable private final class Slide { var x: CGFloat = 0 }

private struct SideBar: View {
    let slide: Slide
    let whole: CGFloat
    let width: CGFloat
    let go: (CGFloat) -> Void
    /// Where it was when a drag began.
    @State private var from: CGFloat?
    @State private var over = false

    var body: some View {
        let thumb = max(width * width / whole, 36), room = width - thumb, far = whole - width
        let at = min(max(slide.x / far, 0), 1) * room
        Capsule().fill(Theme.rule.opacity(over || from != nil ? 0.7 : 0))
            .overlay(alignment: .leading) { Capsule().fill(over || from != nil ? Theme.muted : Theme.faint).frame(width: thumb).offset(x: at) }
            .frame(width: width, height: 5)
            .frame(height: Sideways<EmptyView>.bar)
            .contentShape(Rectangle())
            .onPointer { over = $0 }
            .gesture(DragGesture(minimumDistance: 0).onChanged { d in
                // Beside the thumb, it comes to the pointer first.
                let start = from ?? ((at...(at + thumb)).contains(d.startLocation.x) ? at : d.startLocation.x - thumb / 2)
                from = start
                go(min(max((start + d.translation.width) / room, 0), 1) * far)
            }.onEnded { _ in from = nil })
            #if os(macOS)
            // Like any scroll bar, it works in a window that isn't in front.
            .allowsWindowActivationEvents(true)
            #endif
            .accessibilityHidden(true)
    }
}

/// A small copy button that says it worked.
struct CopyMark: View {
    var what = "Copy"
    /// What it lies on.
    var plate = Theme.surface
    var tint: Color?
    let copy: () -> Void
    #if os(macOS)
    /// What it takes beside a bubble, where it shows under the pointer.
    static var room: CGFloat { Zoom.fit(26) + 4 }
    #else
    static let room: CGFloat = 0
    #endif
    @State private var done = false
    @State private var over = false

    var body: some View {
        Button {
            copy()
            done = true
            Task {
                try? await Task.sleep(for: .seconds(1.4))
                done = false
            }
        } label: {
            Image(systemName: done ? "checkmark" : "doc.on.doc")
                .font(.ui(11, weight: .medium))
                .foregroundStyle(over || done ? Theme.text : Theme.muted)
                .frame(width: Zoom.fit(26), height: Zoom.fit(24))
                .background {
                    RoundedRectangle(cornerRadius: 6, style: .continuous).fill(plate.opacity(tint == nil ? 0.92 : 1))
                        .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(tint ?? .clear))
                        .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Theme.text.opacity(over ? 0.09 : 0)))
                }
                .roomToTap()
        }
        .buttonStyle(.plain)
        .onPointer { over = $0 }
        .help(what)
        .accessibilityLabel(done ? "Copied" : what)
    }
}

/// Code at its natural width.
private struct CodeText: View {
    let code: String
    var tint: Color?

    var body: some View {
        Text(code)
            .font(.ui(12.5, design: .monospaced))
            .lineSpacing(3 * Zoom.shared.scale)
            .foregroundStyle(Theme.text)
            .fixedSize()
            .padding(.leading, 12)
            .padding(.trailing, Zoom.fit(38))
            .padding(.vertical, 10)
            .background(tint)
            .background(Theme.surface)
    }
}

/// A table with its columns this wide; what doesn't fit on a line wraps.
private struct TableGrid: View {
    let rows: [[[Span]]]
    let columns: [CGFloat]
    var tint: Color?

    var body: some View {
        let whole = columns.reduce(0, +)
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
                if index > 0 { Rectangle().fill(Theme.rule).frame(width: whole, height: 1) }
                HStack(alignment: .top, spacing: 0) {
                    ForEach(Array(row.enumerated()), id: \.offset) { i, cell in
                        let right = index == 0 && i == columns.count - 1 ? TableColumns.button : TableColumns.side
                        Text(words(cell))
                            .fontWeight(index == 0 ? .semibold : .regular)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(width: columns[i] - TableColumns.side - right, alignment: .topLeading)
                            .padding(.leading, TableColumns.side)
                            .padding(.trailing, right)
                            .padding(.vertical, 8)
                    }
                }
                .frame(width: whole, alignment: .leading)
                .background(tint)
                .background(index == 0 ? Theme.inset : Theme.surface)
            }
        }
        .font(Theme.fine)
        .foregroundStyle(Theme.text)
        .monospacedDigit()
    }

    private func words(_ spans: [Span]) -> AttributedString {
        spans.reduce(into: AttributedString()) { out, s in
            var a = AttributedString(s.text), how: InlinePresentationIntent = []
            if s.bold { how.insert(.stronglyEmphasized) }
            if s.italic { how.insert(.emphasized) }
            if s.struck { how.insert(.strikethrough) }
            if s.code {
                how.insert(.code)
                a.swiftUI.backgroundColor = Theme.text.opacity(0.07)
            }
            if !how.isEmpty { a.inlinePresentationIntent = how }
            if let l = s.link {
                a.link = l
                a.swiftUI.foregroundColor = Theme.text
                a.swiftUI.underlineStyle = Text.LineStyle(color: Theme.text.opacity(0.35))
            }
            out += a
        }
    }
}

// MARK: The system's text view

private struct WholeText: Representable {
    let rich: RichText
    // Not read below: a change of either is what makes SwiftUI measure and update the view again.
    let look: Look
    let text: String
    let hugs: Bool

    private func size(_ proposal: ProposedViewSize) -> CGSize {
        guard let w = proposal.width, w.isFinite, w > (hugs ? 1 : 20) else {
            // Only feeling out how far it stretches.
            return CGSize(width: proposal.width == 0 ? 0 : 400, height: 18)
        }
        return hugs ? rich.hug(w) : CGSize(width: w, height: rich.height(w))
    }

    #if os(macOS)
    func makeNSView(context: Context) -> SelectableText { SelectableText(rich) }
    func updateNSView(_ v: SelectableText, context: Context) { v.needsDisplay = true }
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: SelectableText, context: Context) -> CGSize? { size(proposal) }
    #else
    func makeUIView(context: Context) -> SelectableText { SelectableText(rich) }
    func updateUIView(_ v: SelectableText, context: Context) { v.setNeedsLayout() }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: SelectableText, context: Context) -> CGSize? { size(proposal) }
    #endif
}

#if os(macOS)
final class SelectableText: NSTextView {
    private let rich: RichText
    /// The one that had a selection last: there is one at a time in a conversation, as on a page.
    private static weak var latest: SelectableText?

    init(_ rich: RichText) {
        self.rich = rich
        super.init(frame: .zero, textContainer: rich.container)
        isEditable = false
        isSelectable = true
        drawsBackground = false
        isVerticallyResizable = false
        isHorizontallyResizable = false
        textContainerInset = .zero
        isContinuousSpellCheckingEnabled = false
        linkTextAttributes = [.cursor: NSCursor.pointingHand]
        selectedTextAttributes = [.backgroundColor: NSColor.selectedTextBackgroundColor]
        setAccessibilityRole(.staticText)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override var textContainerOrigin: NSPoint { NSPoint(x: 0, y: rich.top) }

    override func viewWillDraw() {
        rich.fit(bounds.width)
        super.viewWillDraw()
    }

    override func setSelectedRanges(_ ranges: [NSValue], affinity: NSSelectionAffinity, stillSelecting: Bool) {
        let had = selectedRange().length > 0
        super.setSelectedRanges(ranges, affinity: affinity, stillSelecting: stillSelecting)
        rich.select(selectedRange())
        // What is drawn is not quite what the system thinks it drew. Not while the text is first put in: that would lay
        // it out too early, and a bubble would come out as wide as it can get.
        if had || selectedRange().length > 0 { needsDisplay = true }
        guard selectedRange().length > 0, Self.latest !== self else { return }
        if let old = Self.latest { old.setSelectedRange(NSRange(location: 0, length: 0)) }
        Self.latest = self
    }

    override func becomeFirstResponder() -> Bool {
        rich.light(true)
        return super.becomeFirstResponder()
    }

    override func resignFirstResponder() -> Bool {
        rich.light(false)
        return super.resignFirstResponder()
    }

    // Copy, drag and the Services menu all take what the selection holds from here.
    override var writablePasteboardTypes: [NSPasteboard.PasteboardType] { [.html, .string] }

    override func writeSelection(to board: NSPasteboard, types: [NSPasteboard.PasteboardType]) -> Bool {
        guard let copied = rich.copied(selectedRange()) else { return false }
        copied.put(on: board)
        return true
    }

    override func copy(_ sender: Any?) {
        rich.copied(selectedRange())?.put()
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        guard let menu = super.menu(for: event)?.copy() as? NSMenu else { return nil }
        // The system's menu is for text being written: none of this does anything here.
        let writing: Set<String> = ["cut:", "paste:", "pasteAsPlainText:", "pasteAsRichText:", "orderFrontFontPanel:", "showGuessPanel:", "toggleContinuousSpellChecking:", "orderFrontSubstitutionsPanel:"]
        for item in menu.items where [item.action].compactMap({ $0.map(NSStringFromSelector) }).contains(where: writing.contains)
            || item.submenu?.items.contains(where: { $0.action.map { writing.contains(NSStringFromSelector($0)) } ?? false }) == true {
            menu.removeItem(item)
        }
        var at = (menu.items.firstIndex { $0.action == #selector(NSText.copy(_:)) } ?? -1) + 1
        func add(_ title: String, _ action: Selector) {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
            item.target = self
            menu.insertItem(item, at: at)
            at += 1
        }
        if !rich.typed, selectedRange().length > 0 { add("Copy as Markdown", #selector(copySelectionAsMarkdown)) }
        add(rich.typed ? "Copy Whole Message" : "Copy Whole Answer", #selector(copyWhole))
        if !rich.typed { add("Copy Whole Answer as Markdown", #selector(copyMarkdown)) }
        for i in menu.items.indices.reversed() where menu.items[i].isSeparatorItem && (i == 0 || i == menu.items.count - 1 || menu.items[i - 1].isSeparatorItem) {
            menu.removeItem(at: i)
        }
        return menu
    }

    @objc private func copySelectionAsMarkdown() { if let c = rich.copied(selectedRange()) { Clipboard.copy(c.markdown) } }
    @objc private func copyWhole() { rich.whole.put() }
    @objc private func copyMarkdown() { Clipboard.copy(rich.source) }
}
#else
final class SelectableText: UITextView, UITextViewDelegate {
    private let rich: RichText
    private static weak var latest: SelectableText?

    init(_ rich: RichText) {
        self.rich = rich
        super.init(frame: .zero, textContainer: rich.container)
        isEditable = false
        isSelectable = true
        isScrollEnabled = false
        backgroundColor = .clear
        textContainerInset = .zero
        linkTextAttributes = [:]
        // The selection's colour, the same as a table's that it runs over.
        tintColor = .systemBlue
        delegate = self
        setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        if bounds.width > 0 { rich.fit(bounds.width) }
        if textContainerInset.top != rich.top { textContainerInset.top = rich.top }
        super.layoutSubviews()
    }

    override func copy(_ sender: Any?) { rich.copied(selectedRange)?.put() }

    override func selectionRects(for range: UITextRange) -> [UITextSelectionRect] {
        let from = offset(from: beginningOfDocument, to: range.start), marks = rich.marks(NSRange(location: from, length: offset(from: range.start, to: range.end)))
        guard !marks.isEmpty else { return super.selectionRects(for: range) }
        return marks.enumerated().map { i, r in Mark(r, first: i == 0, last: i == marks.count - 1) }
    }

    private final class Mark: UITextSelectionRect {
        private let area: CGRect, first: Bool, last: Bool
        init(_ area: CGRect, first: Bool, last: Bool) {
            (self.area, self.first, self.last) = (area, first, last)
            super.init()
        }
        override var rect: CGRect { area }
        override var writingDirection: NSWritingDirection { .natural }
        override var containsStart: Bool { first }
        override var containsEnd: Bool { last }
        override var isVertical: Bool { false }
    }

    func textViewDidChangeSelection(_ textView: UITextView) {
        rich.select(selectedRange)
        guard selectedRange.length > 0, Self.latest !== self else { return }
        Self.latest?.selectedRange = NSRange(location: 0, length: 0)
        Self.latest = self
    }

    func textView(_ textView: UITextView, editMenuForTextIn range: NSRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
        let rich = rich
        let whole = UIAction(title: "Copy All", image: UIImage(systemName: "doc.on.doc")) { _ in rich.whole.put() }
        let markdown = UIAction(title: "Copy as Markdown") { _ in if let c = rich.copied(range) { Clipboard.copy(c.markdown) } }
        // Beside Copy, which comes first.
        let ours = UIMenu(options: .displayInline, children: rich.typed ? [whole] : [whole, markdown])
        return UIMenu(children: Array(suggestedActions.prefix(1)) + [ours] + suggestedActions.dropFirst())
    }
}
#endif
