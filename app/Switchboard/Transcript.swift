import Foundation

// A task's log turned into the conversation the task screen draws. The rules are the web dashboard's
// (web/index.html: step, work, blocks, md), so a task reads the same in both.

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
        func n(_ kind: Step.Kind) -> Int { steps.filter { $0.kind == kind }.count }
        let did = [(n(.cmd), "command"), (n(.edit), "edit"), (n(.look), "lookup"), (n(.tool), "step")]
            .filter { $0.0 > 0 }
            .map { "\($0.0) \($0.1)\($0.0 == 1 ? "" : "s")" }
        let route = rows.last { $0.kind == "route" }?.text ?? ""
        if !did.isEmpty {
            lead = (n(.cmd) > 0 ? "Ran" : n(.edit) > 0 ? "Made" : n(.look) > 0 ? "Did" : "Took") + " "
            strong = did.joined(separator: " · ")
            took = rows[rows.count - 1].at - rows[0].at
        } else if steps.allSatisfy({ $0.kind == .think }) {
            lead = "Thought for "
            strong = When.took(steps.reduce(0) { $0 + $1.secs })
        } else if let m = route.prefixMatch(of: Self.picked) {
            lead = "Picked up by "
            strong = name(String(m.2))
            trail = " on \(m.1)"
        } else if let m = route.prefixMatch(of: Self.handoff) {
            lead = "Handed off to "
            strong = name(String(m.1))
        } else if let status = rows.last(where: { $0.kind == "status" }) {
            lead = Names.status[status.text] ?? status.text
        } else {
            let line = (rows.last { $0.kind != "thinking" } ?? rows[rows.count - 1]).text.prefix { !$0.isNewline } // never the reasoning: it stays folded
            lead = line.prefix(1).uppercased() + line.dropFirst()
        }
    }
}

/// One piece of the conversation, top to bottom.
struct Block: Identifiable, Equatable {
    enum Kind: Equatable {
        /// What the user said, and the files sent with it; a long one is cut short until it is opened.
        case you(String, long: Bool, files: [Attachment])
        case work(Work)
        /// The agent's prose. `who` puts its name above: the first thing it says after the user spoke.
        case said(String, who: Bool)
        case problem(String)
        /// Pictures the agent saved for the user to see, with a caption if it gave one.
        case shown(String, files: [Attachment])
        case card(title: String, text: String)
        case approval(Approval)
        /// A question the agent asked and the answer it got: "Q: …" and "A: …" lines.
        case asked(String)
        /// A finished plan, waiting for a go-ahead.
        case next
        /// The task is running. `doing` is nil while it waits for an approval or an answer.
        case live(doing: String?, since: Double)
    }

    let id: String
    let kind: Kind
}

enum Transcript {
    private static let doing = [
        "queued": "Waiting for a free Mac", "running": "Working", "testing": "Running the tests",
        "reviewing": "Getting a second opinion", "merging": "Merging", "deploying": "Deploying",
    ]
    /// What the agent did, and switchboard's own housekeeping. Each folds into a line, and the two fold apart,
    /// so a note is never buried under steps.
    private static let steps: Set<String> = ["tool", "step", "approval", "thinking"]
    private static let notes: Set<String> = ["info", "route", "status"]

    static func blocks(_ t: TaskItem, events: [TaskEvent], approvals: [Approval], asking: Bool = false, name: (String) -> String) -> [Block] {
        var out = [bubble("p", t.prompt, t.attachments)]
        var group: [TaskEvent] = [], groupDid = false
        var afterProse = false, said = ""
        func flush() {
            guard !group.isEmpty else { return }
            let work = Work(group, name: name)
            out.append(Block(id: work.key, kind: .work(work)))
            group = []
        }
        for e in events {
            // The agent's checklist has its own card above the reply box.
            if e.kind == "todo" { continue }
            let did = steps.contains(e.kind)
            if did || notes.contains(e.kind) {
                if groupDid != did { flush() }
                groupDid = did
                group.append(e)
                continue
            }
            let text = e.text.trimmingCharacters(in: .whitespacesAndNewlines)
            // The turn's answer, already shown as its last message.
            if e.kind == "result", text == said { continue }
            flush()
            switch e.kind {
            case "user":
                out.append(bubble("e\(e.id)", e.text, e.attachments))
                afterProse = false
            case "error", "limit":
                out.append(Block(id: "e\(e.id)", kind: .problem(e.text)))
                afterProse = false
            case "review":
                out.append(Block(id: "e\(e.id)", kind: .card(title: "Second opinion", text: e.text)))
                afterProse = false
            case "picture":
                if !e.attachments.isEmpty { out.append(Block(id: "e\(e.id)", kind: .shown(e.text, files: e.attachments))) }
            case "qa":
                out.append(Block(id: "e\(e.id)", kind: .asked(e.text)))
                afterProse = false
            default:
                out.append(Block(id: "e\(e.id)", kind: .said(e.text, who: !afterProse && t.vendor != nil)))
                afterProse = true
                said = text
            }
        }
        flush()
        out += approvals.map { Block(id: "a\($0.id)", kind: .approval($0)) }
        if let r = t.result, !r.isEmpty, r.trimmingCharacters(in: .whitespacesAndNewlines).prefix(4000) != said.prefix(4000) {
            out.append(Block(id: "result", kind: .card(title: t.planned ? "Plan" : "Result", text: r)))
        }
        if t.planned { out.append(Block(id: "next", kind: .next)) }
        if t.isLive {
            let since = events.last { $0.kind == "status" || $0.kind == "user" }?.at ?? t.createdAt
            out.append(Block(id: "live", kind: .live(doing: approvals.isEmpty && !asking ? doing[t.status] ?? "Working" : nil, since: since)))
        }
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
    }

    enum Piece: Equatable {
        case code(String)
        case para(String)
        /// `big` for # and ##; deeper ones are the text's size.
        case heading(String, big: Bool)
        case list([Item])
        /// Rows of cells; the first row is the header.
        case table([[String]])
    }

    private static let heading = #/(\#{1,6})\s+(.*)/#
    private static let item = #/\s*(?:[-*•]|(\d+)[.)])\s+(.*)/#
    private static let row = #/\s*\|.*\|\s*/#
    private static let divider = #/[\s|:-]+/#
    private static let continued = #/\s{2,}\S/#

    static func parse(_ src: String) -> [Piece] {
        var out: [Piece] = []
        for (i, part) in src.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "```").enumerated() {
            guard i % 2 == 1 else { prose(part, into: &out); continue }
            var code = part
            // A first line with no space in it is the fence's language tag.
            if let nl = part.firstIndex(of: "\n"), !part[..<nl].trimmingCharacters(in: .whitespaces).contains(where: \.isWhitespace) {
                code = String(part[part.index(after: nl)...])
            }
            if code.hasSuffix("\n") { code.removeLast() }
            out.append(.code(code))
        }
        return out
    }

    private static func prose(_ src: String, into out: inout [Piece]) {
        var para: [String] = [], items: [Item] = [], ordered = false, table: [String] = []
        func end() {
            if !para.isEmpty { out.append(.para(para.joined(separator: "\n"))) }
            if !items.isEmpty { out.append(.list(items)) }
            let rows = table.filter { $0.wholeMatch(of: divider) == nil }.map(cells)
            if !rows.isEmpty { out.append(.table(rows)) }
            para = []
            items = []
            table = []
        }
        for line in src.split(separator: "\n", omittingEmptySubsequences: false) {
            if line.allSatisfy(\.isWhitespace) {
                end()
            } else if let m = line.wholeMatch(of: heading) {
                end()
                out.append(.heading(String(m.2), big: m.1.count < 3))
            } else if let m = line.wholeMatch(of: item) {
                if items.isEmpty || ordered != (m.1 != nil) { end() }
                ordered = m.1 != nil
                items.append(Item(marker: m.1.map { "\($0)." } ?? "•", text: String(m.2)))
            } else if line.wholeMatch(of: row) != nil {
                if table.isEmpty { end() }
                table.append(String(line))
            } else if !items.isEmpty, line.prefixMatch(of: continued) != nil {
                items[items.count - 1].text += " " + line.trimmingCharacters(in: .whitespaces)
            } else {
                if !items.isEmpty || !table.isEmpty { end() }
                para.append(String(line))
            }
        }
        end()
    }

    private static func cells(_ line: String) -> [String] {
        var s = Substring(line.trimmingCharacters(in: .whitespaces))
        if s.hasPrefix("|") { s = s.dropFirst() }
        if s.hasSuffix("|") { s = s.dropLast() }
        return s.split(separator: "|", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
    }
}
