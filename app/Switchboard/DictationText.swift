import Foundation

// The text side of dictation (Dictation.swift does the listening): where spoken words go in a box that already has
// text in it, and what the recogniser's stream of guesses adds up to.

/// A text box with a cursor in it: what stands before the dictated words and what stands after.
struct Splice: Equatable {
    let prefix: String
    let suffix: String

    /// `caret` is the cursor or the selection as UTF-16 offsets (a selection is replaced); nil puts the words at the end.
    init(text: String, caret: Range<Int>? = nil) {
        let units = text.utf16
        guard let caret, caret.lowerBound >= 0, caret.upperBound <= units.count,
              let from = String.Index(utf16Offset: caret.lowerBound, in: text).samePosition(in: text),
              let to = String.Index(utf16Offset: caret.upperBound, in: text).samePosition(in: text)
        else {
            prefix = text
            suffix = ""
            return
        }
        prefix = String(text[..<from])
        suffix = String(text[to...])
    }

    /// The box with `said` in it: a space is added where the words would run into their neighbours.
    func text(with said: String) -> String {
        let said = said.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !said.isEmpty else { return prefix + suffix }
        let lead = prefix.isEmpty || prefix.last!.isWhitespace ? "" : " "
        let tail = suffix.isEmpty || suffix.first!.isWhitespace || ".,;:!?)".contains(suffix.first!) ? "" : " "
        return prefix + lead + said + tail + suffix
    }
}

/// What has been heard so far, as one string: the stretches the recogniser has settled, and its guess for the words
/// still being spoken, which it rewrites as more comes in.
struct Heard: Equatable {
    private(set) var done = ""
    private(set) var guess = ""
    /// How many words of `all` were already put somewhere else (see `mark`). Counted in words: a guess that is
    /// reworded after the mark keeps its place better than by letters.
    private var from = 0

    private var all: String { [done, guess].filter { !$0.isEmpty }.joined(separator: " ") }

    /// The words to show: everything since the last `mark`.
    var text: String { from == 0 ? all : all.split(separator: " ").dropFirst(from).joined(separator: " ") }
    /// Part of what was heard was typed around, so `text` isn't the whole recording.
    var marked: Bool { from > 0 }

    /// A new guess for what isn't settled yet, or (`final`) how it was settled.
    mutating func take(_ piece: String, final: Bool) {
        let piece = piece.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard final else { guess = piece; return }
        guess = ""
        if !piece.isEmpty { done = done.isEmpty ? piece : done + " " + piece }
    }

    /// The words so far have a home (the user typed after them): only what comes next is shown from here on.
    mutating func mark() { from = all.split(separator: " ").count }
}
