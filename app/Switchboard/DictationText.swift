import Foundation

// The text side of dictation (Dictation.swift does the listening): where spoken words go in a box that
// already has text in it, and what the recogniser's stream of guesses adds up to.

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

/// What has been heard so far, as one string. The recogniser sends a new guess for the whole of what it is
/// working on each time; after a pause it either keeps adding to that or starts over with only the new words
/// (both happen, depending on the system version). Either way nothing already heard is lost or doubled.
struct Heard: Equatable {
    /// Finished stretches, and the one being worked on.
    private(set) var done = ""
    private(set) var current = ""
    /// The last guess closed a stretch of speech.
    private var closed = false
    /// How much of `all` was already put somewhere else (see `mark`).
    private var from = 0

    private var all: String { done.isEmpty ? current : current.isEmpty ? done : done + " " + current }

    /// The words to show: everything since the last `mark`.
    var text: String { String(all.dropFirst(from)).trimmingCharacters(in: .whitespacesAndNewlines) }

    /// A new guess. `ended` says the recogniser considers this stretch finished.
    mutating func take(_ guess: String, ended: Bool) {
        let guess = guess.trimmingCharacters(in: .whitespacesAndNewlines)
        if Self.startsOver(guess, after: current, closed: closed) { keep() }
        current = guess
        closed = ended
    }

    /// The recognition request ended: what it heard stays, and the next request starts a new stretch.
    mutating func keep() {
        done = all
        current = ""
        closed = false
    }

    /// The words so far have a home (the user typed after them): only what comes next is shown from here on.
    mutating func mark() { from = all.count }

    /// True when a guess is the start of something new rather than a longer version of the last one.
    static func startsOver(_ guess: String, after last: String, closed: Bool) -> Bool {
        guard !last.isEmpty, !guess.isEmpty else { return false }
        let a = letters(last), b = letters(guess)
        let shared = a.commonPrefix(with: b).count
        // Still the same stretch, a little longer or reworded at its end.
        if shared >= min(a.count, 12), Double(guess.count) >= Double(last.count) * 0.8 { return false }
        // After a finished stretch anything else is new; mid-stretch, only a guess that threw most of it away.
        return closed || Double(guess.count) < Double(last.count) * 0.5
    }

    private static func letters(_ s: String) -> String { String(s.lowercased().filter { $0.isLetter || $0.isNumber }) }
}
