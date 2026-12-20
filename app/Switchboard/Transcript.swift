import Foundation

// A task's log turned into the conversation the task screen draws. The rules are the web dashboard's
// (web/turns.js, and step, work, blocks and md in web/index.html), so a task reads the same in both.

/// One thing the agent did, on one line: "$ npm test", "Edit src/a.ts", "Gmail · search threads in:inbox".
struct Step: Identifiable, Equatable {
    enum Kind { case cmd, edit, look, tool, note, ask, think }
    enum Icon { case term, edit, look, tool, dot }

    let id: Int
    let kind: Kind
    var icon = Icon.tool
    /// The tool's name ("Edit", "Gmail · search threads"); empty for a shell command.
    var who = ""
    /// Its argument on one line, or the whole text of a note.
    let text: String
    /// "exit 1" when a command failed.
    var bad = ""
    /// When a status note was logged.
    var at: Double?
    /// The entry as logged, for the tooltip.
    var full = ""
    /// How long the model reasoned, for a `think` step (its text is the reasoning).
    var secs: Double = 0

    private static let shell = #/\$ ([\s\S]*?)(?: → exit (\S+))?/#
    private static let argument = #/"(?:command|file_path|path|pattern|query|url|description|prompt)":"((?:[^"\\]|\\.)*)/#
    private static let escaped = #/\\(.)/#
    private static let mcp = #/mcp__(?:claude_ai_)?(.+?)__(.+)/#
    private static let lookup = #/search|get|list|read|query|find/#
    private static let edits: Set<String> = ["Edit", "Write", "MultiEdit", "NotebookEdit"]
    private static let lookups: Set<String> = ["Read", "Grep", "Glob", "LS", "ToolSearch", "WebFetch", "WebSearch"]

    init(_ e: TaskEvent) {
        let s = e.text
        id = e.id
        switch e.kind {
        case "approval":
            kind = .ask
            text = s
            return
        case "status":
            kind = .note
            text = Names.status[s] ?? s
            at = e.at
            return
        case "thinking":
            kind = .think
            text = s
            secs = e.secs
            return
        case "tool", "step":
            break
        default:
            kind = .note
            text = s
            return
        }
        var what = Kind.tool, arg = s
        if let m = s.wholeMatch(of: Self.shell) {
            what = .cmd
            icon = .term
            arg = String(m.1)
            if let code = m.2, code != "0" { bad = "exit \(code)" }
        } else if s.hasPrefix("edit ") {
            what = .edit
            icon = .edit
            who = "Edit"
            arg = String(s.dropFirst(5))
        } else if e.kind == "tool" {
            let space = s.firstIndex(of: " ")
            who = String(s[..<(space ?? s.endIndex)])
            arg = space.map { String(s[s.index(after: $0)...]) } ?? ""
            if let key = arg.firstMatch(of: Self.argument) {
                arg = String(key.1).replacingOccurrences(of: "\\n", with: " ").replacing(Self.escaped) { String($0.1) }
            }
            let mcp = who.wholeMatch(of: Self.mcp)
            if who == "Bash" {
                what = .cmd
                icon = .term
                who = ""
            } else if Self.edits.contains(who) {
                what = .edit
                icon = .edit
            } else if Self.lookups.contains(who) || mcp?.2.prefixMatch(of: Self.lookup) != nil {
                what = .look
                icon = .look
            }
            if let mcp { who = "\(mcp.1.replacing("_", with: " ")) · \(mcp.2.replacing("_", with: " "))" }
        } else {
            icon = .dot
        }
        kind = what
        text = String(arg.prefix { !$0.isNewline }.prefix(240))
        full = String(s.prefix(600))
    }
}

/// A run of steps, or of switchboard's own notes, between two messages: one line that opens.
struct Work: Equatable {
    let key: String
    let steps: [Step]
    /// The line, as "Ran **4 commands · 2 edits**" or "Picked up by **Codex** on mini": the middle stands out.
    var lead = ""
    var strong = ""
    var trail = ""
    /// Seconds from its first step to its last; 0 when it holds no steps.
    var took: Double = 0

    private static let picked = #/(\S+): ([\w-]+)\//#
    private static let handoff = #/handoff to ([\w-]+)\//#

    init(_ rows: [TaskEvent], name: (String) -> String) {
        key = "w\(rows[0].id)"
        steps = rows.map(Step.init)
        guard rows.count > 1 else { return }
        let did = Self.did(steps)
        if !did.isEmpty {
            func any(_ kind: Step.Kind) -> Bool { steps.contains { $0.kind == kind } }
            lead = (any(.cmd) ? "Ran" : any(.edit) ? "Made" : any(.look) ? "Did" : "Took") + " "
            strong = did.joined(separator: " · ")
            took = rows[rows.count - 1].at - rows[0].at
        } else if steps.allSatisfy({ $0.kind == .think }) {
            lead = "Thought for "
            strong = When.took(steps.reduce(0) { $0 + $1.secs })
        } else {
            (lead, strong, trail) = Self.notes(rows, name: name)
        }
    }

    /// "4 commands", "2 edits": what the steps come to, by kind.
    static func did(_ steps: [Step]) -> [String] {
        [(Step.Kind.cmd, "command"), (.edit, "edit"), (.look, "lookup"), (.tool, "step")].compactMap { kind, word in
            let n = steps.filter { $0.kind == kind }.count
            return n == 0 ? nil : "\(n) \(word)\(n == 1 ? "" : "s")"
        }
    }

    /// Switchboard's own notes on one line: who picked it up, or the last thing that happened.
    static func notes(_ rows: [TaskEvent], name: (String) -> String) -> (String, String, String) {
        let route = rows.last { $0.kind == "route" }?.text ?? ""
        if let m = route.prefixMatch(of: picked) { return ("Picked up by ", name(String(m.2)), " on \(m.1)") }
        if let m = route.prefixMatch(of: handoff) { return ("Handed off to ", name(String(m.1)), "") }
        if let status = rows.last(where: { $0.kind == "status" }) { return (Names.status[status.text] ?? status.text, "", "") }
        let line = (rows.last { $0.kind != "thinking" } ?? rows[rows.count - 1]).text.prefix { !$0.isNewline } // never the reasoning: it stays folded
        return (line.prefix(1).uppercased() + line.dropFirst(), "", "")
    }
}

/// One exchange in a task: what the user said, the process (everything logged on the way) and the answer. The
/// rules are web/turns.js's, which has the tests.
struct Turn {
    let key: String
    /// The messages that began it; the first turn's is the prompt, which isn't in the log.
    var said: [TaskEvent] = []
    var rows: [TaskEvent] = []
    /// The rows without the answer and the pictures.
    var parts: [TaskEvent] = []
    var pics: [TaskEvent] = []
    var answer: TaskEvent?
    /// The answer is final, not one still being written.
    var ended = false
    /// The task's result where the answer doesn't say it already; last turn only.
    var result = ""
    /// The error it ended on, when nothing else says so.
    var problem: TaskEvent?
    /// Seconds of work; 0 when no agent has worked on it.
    var took: Double = 0

    static let notes: Set<String> = ["info", "route", "status"]
    static let did: Set<String> = ["tool", "step", "approval", "thinking"]
    private static let aside: Set<String> = ["review", "error", "limit", "picture", "qa"]
    /// While or after these, the last message may be one written along the way rather than the answer.
    private static let undone: Set<String> = ["queued", "running", "cancelled", "failed", "held"]
    private static let blank = #/\S\s*\n\s*\n\s*\S/#

    private static func isText(_ e: TaskEvent) -> Bool { !notes.contains(e.kind) && !did.contains(e.kind) && !aside.contains(e.kind) }
    private static func trim(_ s: String) -> String { s.trimmingCharacters(in: .whitespacesAndNewlines) }
    private static func same(_ a: String, _ b: String) -> Bool { trim(a).prefix(4000) == trim(b).prefix(4000) }
    /// Long enough to be an answer: a message along the way ("I'll look at the tests first") is a line or two.
    private static func full(_ s: String) -> Bool { s.count > 280 || s.firstMatch(of: blank) != nil }

    static func cut(_ t: TaskItem, _ events: [TaskEvent]) -> [Turn] {
        var turns = [Turn(key: "p")]
        for e in events where e.kind != "todo" { // the agent's checklist has its own card above the reply box
            // Going back in the queue begins the next turn: its notes come before the message it is about.
            let next = e.kind == "user" || (e.kind == "status" && e.text == "queued")
            if next, turns[turns.count - 1].rows.contains(where: { !notes.contains($0.kind) && $0.kind != "qa" }) { turns.append(Turn(key: "e\(e.id)")) }
            if e.kind == "user" { turns[turns.count - 1].said.append(e) } else { turns[turns.count - 1].rows.append(e) }
        }
        // A message taken back before anyone picked it up leaves only notes behind.
        if !t.isLive, turns.count > 1, let tail = turns.last, tail.said.isEmpty, tail.rows.allSatisfy({ notes.contains($0.kind) }) {
            turns.removeLast()
            turns[turns.count - 1].rows += tail.rows
        }
        for i in turns.indices { turns[i].settle(t, first: i == 0, last: i == turns.count - 1) }
        return turns
    }

    private mutating func settle(_ t: TaskItem, first: Bool, last: Bool) {
        if let a = Self.answer(rows, over: last && !Self.undone.contains(t.status)) { (answer, ended) = a }
        if last, !t.isLive, let r = t.result.map(Self.trim), !r.isEmpty {
            let said = answer.map { Self.trim($0.text) } ?? ""
            result = said.isEmpty ? r : r.hasPrefix(said) ? Self.trim(String(r.dropFirst(said.count)))
                : Self.same(r, said) ? "" : r
        }
        pics = rows.filter { $0.kind == "picture" && !$0.attachments.isEmpty }
        if answer == nil, result.isEmpty, let end = rows.last(where: { !Self.notes.contains($0.kind) }), end.kind == "error" || end.kind == "limit" { problem = end }
        let texts = rows.filter { $0.kind != "result" && Self.isText($0) }
        parts = rows.filter { e in
            e.id != answer?.id && e.id != problem?.id && e.kind != "picture" && !(e.kind == "result" && texts.contains { Self.same($0.text, e.text) })
        }
        let worked = rows.contains { Self.did.contains($0.kind) || Self.isText($0) || $0.kind == "picture" }
        let from = first ? nil : said.last
        if worked, let from = from ?? rows.first(where: { $0.kind == "route" }) ?? rows.first, let to = rows.last(where: { $0.kind != "info" && !$0.growing }) {
            took = max(0.1, to.at - from.at)
        }
    }

    /// The message that answers the turn and whether it is final, or nil while (or if) there is none.
    private static func answer(_ rows: [TaskEvent], over: Bool) -> (TaskEvent, Bool)? {
        // A result line closes the work; later messages are about fixing tests or a deploy.
        let closed = rows.lastIndex { $0.kind == "result" }
        guard let at = closed ?? rows.lastIndex(where: isText) else { return nil }
        let after = rows[(at + 1)...]
        let ended = closed != nil || over || after.contains { $0.kind == "status" && !undone.contains($0.text) }
        if !ended, after.contains(where: { did.contains($0.kind) }) || !full(rows[at].text) { return nil }
        // The result line repeats the message before it, cut at 4,000 characters.
        let whole = closed == nil ? nil : rows.last { $0.kind != "result" && isText($0) && same($0.text, rows[at].text) }
        return (whole ?? rows[at], ended)
    }
}

/// What a live task is doing, or what it waits for from the user.
struct Doing: Equatable {
    let word: String
    var waits = false
    let since: Double
    /// The agent's last words along the way, or why it is waiting for a Mac.
    var line = ""
}

/// One turn's process on one line, "Worked for **3m 18s** · 17 commands", that opens onto its parts. While it
/// runs, the line says what is going on.
struct TurnProcess: Equatable {
    var lead = ""
    var strong = ""
    var trail = ""
    var now: Doing?
    let parts: [Block]
}

/// The answer. `title` is for a plan or a task in trouble ("Plan", "Failed"); the foot says what became of the work.
struct Answer: Equatable {
    var title = ""
    let text: String
    var foot = ""
    var now: Doing?
}

/// One piece of the conversation, top to bottom.
struct Block: Identifiable, Equatable {
    enum Kind: Equatable {
        /// What the user said, and the files sent with it; a long one is cut short until it is opened.
        case you(String, long: Bool, files: [Attachment])
        case process(TurnProcess)
        case answer(Answer)
        case problem(String)
        /// Pictures the agent saved for the user to see, with a caption if it gave one.
        case shown(String, files: [Attachment])
        case approval(Approval)
        /// A finished plan, waiting for a go-ahead.
        case next
        // Inside a process:
        case work(Work)
        /// Something the agent said along the way, or the second opinion under its title.
        case said(String, title: String)
        /// A question the agent asked and the answer it got: "Q: …" and "A: …" lines.
        case asked(String)
    }

    let id: String
    let kind: Kind
}

enum Transcript {
    private static let doing = [
        "queued": "Queued", "running": "Working", "testing": "Running the tests",
        "reviewing": "Getting a second opinion", "merging": "Merging", "deploying": "Deploying",
    ]
    private static let trouble: Set<String> = ["failed", "held", "deploy_failed", "not_merged", "cancelled"]

    /// `thinking`: the model is reasoning right now. `ident` names a message's block: one that was on screen while
    /// it was being written keeps the name it had then (Follow.swift).
    static func blocks(_ t: TaskItem, events: [TaskEvent], approvals: [Approval], asking: Bool = false, thinking: Bool = false,
                       ident: (TaskEvent) -> String = { "e\($0.id)" }, name: (String) -> String) -> [Block] {
        var out = [bubble("p", t.prompt, t.attachments)]
        let turns = Turn.cut(t, events)
        for (i, u) in turns.enumerated() {
            out += u.said.map { bubble("e\($0.id)", $0.text, $0.attachments) }
            let last = i == turns.count - 1
            var now: Doing?
            if last, t.isLive {
                let queued = t.status == "queued" ? queueLabel(t.result) : nil
                let since = events.last { $0.kind == "status" || $0.kind == "user" }?.at ?? t.createdAt
                now = !approvals.isEmpty ? Doing(word: "Waiting for your OK", waits: true, since: since)
                    : asking ? Doing(word: "Waiting for your answer", waits: true, since: since)
                    : Doing(word: queued?.word ?? (thinking && t.status == "running" ? "Thinking" : doing[t.status] ?? "Working"), since: since)
            }
            // Once the answer is in, what is left (tests, the merge, the deploy) goes on in the line under it.
            if !u.parts.isEmpty || (now != nil && !u.ended) {
                out.append(Block(id: "w-\(u.key)", kind: .process(process(t, u, now: u.ended ? nil : now, ident: ident, name: name))))
            }
            out += u.pics.map { Block(id: "e\($0.id)", kind: .shown($0.text, files: $0.attachments)) }
            if let e = u.problem { out.append(Block(id: "e\(e.id)", kind: .problem(e.text))) }
            let group = last && t.group != nil // a race or a split has a card of its own for the result (Multi.swift)
            let result = u.result.prefix(1).uppercased() + u.result.dropFirst()
            if let a = u.answer {
                out.append(Block(id: ident(a), kind: .answer(Answer(title: last && t.planned ? "Plan" : "", text: a.text, foot: group ? "" : result, now: u.ended ? now : nil))))
            }
            if !u.result.isEmpty, u.answer == nil || group {
                out.append(Block(id: "result", kind: .answer(Answer(title: t.planned ? "Plan" : trouble.contains(t.status) ? Names.status[t.status] ?? "" : "", text: result))))
            }
        }
        out += approvals.map { Block(id: "a\($0.id)", kind: .approval($0)) }
        if t.planned { out.append(Block(id: "next", kind: .next)) }
        return out
    }

    // A worker can be idle while its subscriptions are out of quota. Older daemons send the raw router reason.
    private static func queueLabel(_ result: String?) -> (word: String, detail: String) {
        guard let result, result.hasPrefix("waiting: ") else { return ("Starting", "") }
        let why = String(result.dropFirst("waiting: ".count))
        let prefix = "Quota · "
        if why.hasPrefix(prefix) { return ("Waiting for quota", String(why.dropFirst(prefix.count))) }
        if why.hasPrefix("all subscriptions red") { return ("Waiting for quota", "Retries automatically after reset") }
        return ("Queued", why)
    }

    private static func process(_ t: TaskItem, _ u: Turn, now: Doing?, ident: (TaskEvent) -> String, name: (String) -> String) -> TurnProcess {
        var p = TurnProcess(parts: parts(u.parts, ident: ident, name: name))
        if var now {
            if t.status == "queued", let why = t.result, why.hasPrefix("waiting: ") {
                now.line = queueLabel(why).detail
            } else if let words = u.parts.last(where: { $0.kind == "text" })?.text.trimmingCharacters(in: .whitespacesAndNewlines) {
                now.line = String(words.prefix { !$0.isNewline }.filter { !"*`#".contains($0) }.prefix(200))
            }
            p.now = now
        } else if u.took > 0 {
            p.lead = u.took >= 1 ? "Worked for " : "Worked for a moment"
            p.strong = u.took >= 1 ? When.took(u.took) : ""
            p.trail = Work.did(u.parts.map(Step.init)).map { " · " + $0 }.joined()
        } else {
            (p.lead, p.strong, p.trail) = Work.notes(u.parts, name: name)
        }
        return p
    }

    /// The process opened: steps and notes folded by kind, so a note is never buried under steps, and what the
    /// agent said between them.
    private static func parts(_ rows: [TaskEvent], ident: (TaskEvent) -> String, name: (String) -> String) -> [Block] {
        var out: [Block] = [], group: [TaskEvent] = [], groupDid = false
        func flush() {
            guard !group.isEmpty else { return }
            let work = Work(group, name: name)
            out.append(Block(id: work.key, kind: .work(work)))
            group = []
        }
        for e in rows {
            let did = Turn.did.contains(e.kind)
            if did || Turn.notes.contains(e.kind) {
                if groupDid != did { flush() }
                groupDid = did
                group.append(e)
                continue
            }
            flush()
            switch e.kind {
            case "error", "limit": out.append(Block(id: "e\(e.id)", kind: .problem(e.text)))
            case "review": out.append(Block(id: "e\(e.id)", kind: .said(e.text, title: "Second opinion")))
            case "qa": out.append(Block(id: "e\(e.id)", kind: .asked(e.text)))
            default: out.append(Block(id: ident(e), kind: .said(e.text, title: "")))
            }
        }
        flush()
        return out
    }

    /// A message long enough to be cut short until it's opened.
    static func isLong(_ text: String) -> Bool { text.count > 900 || text.split(omittingEmptySubsequences: false) { $0.isNewline }.count > 9 }

    private static func bubble(_ id: String, _ text: String, _ files: [Attachment]) -> Block {
        Block(id: id, kind: .you(text, long: isLong(text), files: files))
    }
}

/// The markdown agents write, as pieces to draw: fenced code, headings, lists, tables and paragraphs. Bold,
/// inline code and links inside a piece are left for the view.
enum MD {
    struct Item: Equatable {
        /// "•" or the number as written, "3."
        let marker: String
        var text: String
        /// How many lists it is inside of, from 0.
        var depth = 0
        var numbered: Bool { marker != "•" }
    }

    enum Piece: Equatable {
        /// `lang` is the fence's tag, "swift", or "".
        case code(String, lang: String)
        case para(String)
        case quote(String)
        /// `big` for # and ##; deeper ones are the text's size.
        case heading(String, big: Bool)
        case list([Item])
        /// Rows of cells; the first row is the header.
        case table([[String]])
    }

    private static let heading = #/(\#{1,6})\s+(.*)/#
    private static let quote = #/\s{0,3}> ?(.*)/#
    private static let item = #/(\s*)(?:[-*•]|(\d+)[.)])\s+(.*)/#
    private static let row = #/\s*\|.*\|\s*/#
    private static let divider = #/[\s|:-]+/#
    private static let continued = #/\s{2,}\S/#

    static func parse(_ src: String) -> [Piece] {
        var out: [Piece] = [], indent = 0
        for (i, part) in src.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "```").enumerated() {
            guard i % 2 == 1 else {
                prose(part, into: &out)
                // A fence inside a list is indented, and so is its code.
                indent = part.reversed().prefix { $0 == " " }.count
                continue
            }
            var code = part, lang = ""
            // A first line with no space in it is the fence's language tag.
            if let nl = part.firstIndex(of: "\n") {
                let first = part[..<nl].trimmingCharacters(in: .whitespaces)
                if !first.contains(where: \.isWhitespace) {
                    lang = first
                    code = String(part[part.index(after: nl)...])
                }
            }
            if indent > 0 {
                code = code.split(separator: "\n", omittingEmptySubsequences: false).map { $0.dropFirst(min(indent, $0.prefix { $0 == " " }.count)) }.joined(separator: "\n")
            }
            if code.hasSuffix("\n") { code.removeLast() }
            out.append(.code(code, lang: lang))
        }
        return out
    }

    private static func prose(_ src: String, into out: inout [Piece]) {
        var para: [String] = [], quoted: [String] = [], items: [Item] = [], table: [String] = []
        // Where the lists that are open start, and whether a blank line came after the last item: the list goes on if
        // another item or an indented line follows.
        var indents: [Int] = [], gap = false
        func end() {
            if !para.isEmpty { out.append(.para(para.joined(separator: "\n"))) }
            if !quoted.isEmpty { out.append(.quote(quoted.joined(separator: "\n"))) }
            if !items.isEmpty { out.append(.list(items)) }
            let rows = table.filter { $0.wholeMatch(of: divider) == nil }.map(cells)
            if !rows.isEmpty { out.append(.table(rows)) }
            para = []
            quoted = []
            items = []
            table = []
            indents = []
            gap = false
        }
        for line in src.split(separator: "\n", omittingEmptySubsequences: false) {
            if let m = line.wholeMatch(of: quote) {
                if quoted.isEmpty { end() }
                quoted.append(String(m.1))
                continue
            }
            if !quoted.isEmpty { end() }
            if line.allSatisfy(\.isWhitespace) {
                if items.isEmpty { end() } else { gap = true }
            } else if let m = line.wholeMatch(of: heading) {
                end()
                out.append(.heading(String(m.2), big: m.1.count < 3))
            } else if let m = line.wholeMatch(of: item) {
                let indent = m.1.reduce(0) { $0 + ($1 == "\t" ? 4 : 1) }, marker = m.2.map { "\($0)." } ?? "•"
                while indents.count > 1, indent < indents.last! { indents.removeLast() }
                if let last = indents.last, indent >= last + 2 { indents.append(indent) }
                // Bullets after numbers are a new list, unless they are inside one.
                if indents.count < 2, let first = items.last(where: { $0.depth == 0 }), first.numbered != (m.2 != nil) { end() }
                if items.isEmpty {
                    end()
                    indents = [indent]
                }
                gap = false
                items.append(Item(marker: marker, text: String(m.3), depth: indents.count - 1))
            } else if line.wholeMatch(of: row) != nil {
                if table.isEmpty { end() }
                table.append(String(line))
            } else if !items.isEmpty, line.prefixMatch(of: continued) != nil {
                items[items.count - 1].text += (gap ? "\n" : " ") + line.trimmingCharacters(in: .whitespaces)
                gap = false
            } else {
                if !items.isEmpty || !table.isEmpty { end() }
                para.append(line.trimmingCharacters(in: .whitespaces))
            }
        }
        end()
    }

    private static func cells(_ line: String) -> [String] {
        var s = Substring(line.trimmingCharacters(in: .whitespaces))
        if s.hasPrefix("|") { s = s.dropFirst() }
        if s.hasSuffix("|") { s = s.dropLast() }
        // "\|" is a bar in the cell, not its end.
        return s.replacingOccurrences(of: "\\|", with: "\u{1}").split(separator: "|", omittingEmptySubsequences: false)
            .map { $0.replacingOccurrences(of: "\u{1}", with: "|").trimmingCharacters(in: .whitespaces) }
    }
}
