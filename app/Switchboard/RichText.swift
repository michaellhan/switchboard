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
}

/// Draws the pills.
private final class PillLayout: NSLayoutManager {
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
        /// In the text's place, at its natural size.
        let held: CGSize?
    }

    /// A part as it was put in the text.
    private struct Laid: Equatable {
        let part: Part
        let after: CGFloat
        let held: CGSize?
        /// How wide the markers of its list are.
        let marker: CGFloat
        let last: Bool
    }

    let container = Endless(size: CGSize(width: 100, height: CGFloat.greatestFiniteMagnitude))
    /// Parts held open for a view that the selection covers.
    @Published private(set) var picked: Set<Int> = []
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
    private static let button: CGFloat = 38

    init() {
        storage.addLayoutManager(layout)
        container.lineFragmentPadding = 0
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
        let size = CGSize(width: min(most, ceil(layout.usedRect(for: container).width) + 1), height: tall)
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
                CGRect(x: 0, y: lines.minY + top, width: min(held.width, width), height: Self.place(held, in: width).height)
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

    /// The room a held view gets: its own height, and a line to say that it scrolls when it is cut off.
    private static func place(_ size: CGSize, in width: CGFloat) -> CGSize {
        CGSize(width: min(size.width, width), height: size.height + (size.width > width ? ScrollHint.height : 0))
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

    /// The natural size of a part that is drawn as a view of its own: a table, and longer code with lines that don't
    /// fit, where wrapping would break its shape. A long command in a line or two is better wrapped.
    private func holds(_ part: Part) -> CGSize? {
        switch part {
        case .table(let rows):
            return Measured.size("\(look.scale) \(look.typeSize) \(rows)") { TableGrid(rows: rows) }
        case .code(let code):
            let lines = code.split(separator: "\n", omittingEmptySubsequences: false)
            let longest = lines.map { $0.reduce(0) { $0 + ($1 == "\t" ? 4 : 1) } }.max() ?? 0
            guard lines.count > 3, CGFloat(longest) * look.column > width - 2 * 12 else { return nil }
            return Measured.size("\(look.scale) \(code)") { CodeText(code: code) }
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
            let place = Self.place(held, in: width), hole = NSTextAttachment()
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
            out.append(NSAttributedString(string: text + end, attributes: [.font: look.code, .foregroundColor: look.ink, .paragraphStyle: style]))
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
            .overlay(alignment: .topLeading) { spots { BoxFront(box: $0, picked: rich.picked.contains($0.id)) } }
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
    let picked: Bool

    var body: some View {
        switch box.part {
        case .code(let code):
            Group {
                if box.held != nil {
                    VStack(alignment: .leading, spacing: 0) {
                        ScrollView(.horizontal) { CodeText(code: code).textSelection(.enabled) }
                        ScrollHint(what: "to see whole lines")
                    }
                } else {
                    Color.clear.allowsHitTesting(false)
                }
            }
            .overlay { tint(10).padding(.bottom, box.held == nil ? 0 : ScrollHint.height) }
            .overlay(alignment: .topTrailing) { CopyMark(what: "Copy code") { Copied(parts: [box.part]).put() }.padding(5) }
        case .table(let rows):
            let cut = (box.held?.width ?? 0) > box.rect.width
            VStack(alignment: .leading, spacing: 0) {
                if cut {
                    ScrollView(.horizontal) { TableGrid(rows: rows).textSelection(.enabled) }
                    ScrollHint(what: "for more columns")
                } else {
                    TableGrid(rows: rows).textSelection(.enabled)
                }
            }
            .overlay { tint(8).padding(.bottom, cut ? ScrollHint.height : 0) }
            .overlay(alignment: .topTrailing) { CopyMark(what: "Copy table") { Copied(parts: [box.part]).put() }.padding(4) }
        default:
            EmptyView()
        }
    }

    /// The selection runs over it.
    @ViewBuilder private func tint(_ corner: CGFloat) -> some View {
        if picked {
            #if os(macOS)
            RoundedRectangle(cornerRadius: corner).fill(Color(nsColor: .selectedTextBackgroundColor).opacity(0.4)).allowsHitTesting(false)
            #else
            RoundedRectangle(cornerRadius: corner).fill(Color.accentColor.opacity(0.2)).allowsHitTesting(false)
            #endif
        }
    }
}

/// A small copy button that says it worked.
struct CopyMark: View {
    var what = "Copy"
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
                    RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Theme.surface.opacity(0.9))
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

private struct ScrollHint: View {
    let what: String
    #if os(macOS)
    static var height: CGFloat { Zoom.fit(20) }
    #else
    static let height: CGFloat = 24
    #endif

    var body: some View {
        Label("Scroll \(what)", systemImage: "arrow.left.and.right")
            .font(.ui(.caption))
            .foregroundStyle(Theme.muted)
            .frame(height: Self.height, alignment: .bottom)
    }
}

/// Code at its natural width.
private struct CodeText: View {
    let code: String

    var body: some View {
        Text(code)
            .font(.ui(12.5, design: .monospaced))
            .lineSpacing(3 * Zoom.shared.scale)
            .foregroundStyle(Theme.text)
            .fixedSize()
            .padding(.leading, 12)
            .padding(.trailing, 38)
            .padding(.vertical, 10)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.rule, lineWidth: 1))
    }
}

/// A table at its natural width, with room at the end of its header for the copy button.
private struct TableGrid: View {
    let rows: [[[Span]]]

    var body: some View {
        Grid(alignment: .topLeading, horizontalSpacing: 0, verticalSpacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
                GridRow {
                    ForEach(Array(row.enumerated()), id: \.offset) { i, cell in
                        Text(words(cell))
                            .fontWeight(index == 0 ? .semibold : .regular)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(minWidth: 64, maxWidth: Zoom.fit(230), alignment: .topLeading)
                            .padding(.leading, 10)
                            .padding(.trailing, index == 0 && i == row.count - 1 ? 34 : 10)
                            .padding(.vertical, 8)
                    }
                }
                .background(index == 0 ? Theme.inset : Theme.surface)
                if index < rows.count - 1 {
                    Rectangle().fill(Theme.rule).frame(height: 1).gridCellUnsizedAxes(.horizontal)
                }
            }
        }
        .font(Theme.fine)
        .foregroundStyle(Theme.text)
        .monospacedDigit()
        .fixedSize(horizontal: true, vertical: false)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.rule, lineWidth: 1))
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
        // See-through, so the box around selected code stays.
        selectedTextAttributes = [.backgroundColor: NSColor(name: nil) { look in
            var tint = NSColor.selectedTextBackgroundColor
            look.performAsCurrentDrawingAppearance { tint = NSColor.selectedTextBackgroundColor.usingColorSpace(.sRGB) ?? tint }
            return tint.withAlphaComponent(0.65)
        }]
        setAccessibilityRole(.staticText)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override var textContainerOrigin: NSPoint { NSPoint(x: 0, y: rich.top) }

    override func viewWillDraw() {
        rich.fit(bounds.width)
        super.viewWillDraw()
    }

    override func setSelectedRanges(_ ranges: [NSValue], affinity: NSSelectionAffinity, stillSelecting: Bool) {
        super.setSelectedRanges(ranges, affinity: affinity, stillSelecting: stillSelecting)
        rich.select(selectedRange())
        guard selectedRange().length > 0, Self.latest !== self else { return }
        if let old = Self.latest { old.setSelectedRange(NSRange(location: 0, length: 0)) }
        Self.latest = self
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
