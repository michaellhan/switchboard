import SwiftUI

/// Asks which project a request belongs to while it is being typed. Nothing waits for a pause: after each word the
/// picker is asked about the text so far (a draft: one quick model), and as soon as the keys stop for a blink it is
/// asked about the whole request. An answer for text that has changed since only shows when it says something ("fix
/// the" belongs nowhere yet), stays up until a newer one lands, and is never taken for the finished request's.
/// The dashboard's copy is web/guess.js, with the tests.
@MainActor
final class Guessing: ObservableObject {
    private static let blink = Duration.milliseconds(200)
    /// Words before a draft says anything.
    private static let words = 3
    /// Whole requests asked about at once.
    private static let asking = 4

    /// The latest answer for this request, whole or not; nil when there is none yet.
    @Published private(set) var guess: RepoGuess?
    /// The answer for the text as it stands is still to come.
    @Published private(set) var open = false

    typealias Ask = (_ text: String, _ draft: Bool) async throws -> RepoGuess
    private var answers: [String: RepoGuess] = [:]
    private var cur = "", box = ""
    private var last: (text: String, whole: Bool)?
    private var timer: Task<Void, Never>?
    private var finishing: Set<String> = []
    private var drafted = "", drafting = false, nextDraft = "", nextWhole = false, lost = false

    /// The box says this now: `raw` as typed, `text` the request in it (no command in front, trimmed).
    func typed(_ raw: String, _ text: String, ask: @escaping Ask) {
        let same = text == cur && !lost, still = same && raw == box // a space after the last word: the same request, still typing
        box = raw
        if !same {
            cur = text
            lost = false
            if text.isEmpty {
                put(nil)
                nextDraft = ""
            } else if let known = answers[text] {
                put(known, text, whole: true)
            } else if let last, let guess, !(Self.grew(last.text, text) && Self.tells(guess)) {
                put(nil)
            }
        }
        if !still { timer?.cancel() }
        tell()
        guard !text.isEmpty, answers[text] == nil else { return }
        if Self.wordDone(raw), text.split(whereSeparator: \.isWhitespace).count >= Self.words, drafted != text, !finishing.contains(text) { draft(text, ask) }
        guard !still else { return }
        timer = Task {
            try? await Task.sleep(for: Self.blink)
            if !Task.isCancelled { finish(ask) }
        }
    }

    private func draft(_ text: String, _ ask: @escaping Ask) {
        guard !drafting else { nextDraft = text; return }
        drafting = true
        drafted = text
        Task {
            if let g = try? await ask(text, true) { land(text, g, whole: false) }
            drafting = false
            let next = nextDraft
            nextDraft = ""
            if !next.isEmpty, next != text, cur.hasPrefix(next), answers[cur] == nil { draft(next, ask) }
        }
    }

    private func finish(_ ask: @escaping Ask) {
        let text = cur
        guard !text.isEmpty, answers[text] == nil, !finishing.contains(text) else { return }
        guard finishing.count < Self.asking else { nextWhole = true; return }
        finishing.insert(text)
        // Not the timer's task: the next key cancels that one, and this answer may still be wanted.
        Task {
            let g = try? await ask(text, false)
            if let g { land(text, g, whole: true) }
            finishing.remove(text)
            if g == nil, text == cur { lost = true; tell() }
            if nextWhole { nextWhole = false; finish(ask) }
        }
    }

    private func land(_ text: String, _ g: RepoGuess, whole: Bool) {
        if whole {
            if answers.count >= 50 { answers.removeAll() }
            answers[text] = g
        }
        guard !cur.isEmpty, Self.grew(cur, text) else { return }                   // another request by now
        if let last, last.text == cur, last.whole { return }                       // already answered
        if text != cur || !whole {
            guard Self.tells(g) else { return }
            if let last, last.text.count > text.count { return }                   // older than what is up
        }
        put(g, text, whole: whole)
        tell()
    }

    private func put(_ g: RepoGuess?, _ text: String = "", whole: Bool = false) {
        last = g == nil ? nil : (text, whole)
        guess = g
    }

    private func tell() {
        let now = !cur.isEmpty && !lost && !(last?.whole == true && last?.text == cur)
        if open != now { open = now }
    }

    private static func wordDone(_ raw: String) -> Bool { raw.last.map { $0.isWhitespace || ".,;:!?)]\"'".contains($0) } ?? false }
    /// One is the other with more typed, or the end taken back.
    private static func grew(_ a: String, _ b: String) -> Bool { a.hasPrefix(b) || b.hasPrefix(a) }
    /// Worth showing while there is more to come: half a sentence that needs no project says nothing.
    private static func tells(_ g: RepoGuess) -> Bool { g.mode != "none" && (g.sure || (g.conf ?? 0) >= 0.7) }
}
