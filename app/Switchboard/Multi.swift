import SwiftUI

// Race and split in the apps (the daemon's side is src/features/multi.ts, the dashboard's web/multi.js).
// A task that stands for several (its `group` is race or split) shows a card with its attempts or parts; a
// step of one says where it belongs; the composer gets a Race and a Split switch. The words are the dashboard's.

/// One attempt, part or step of a race or a split, as GET /api/multi/:id describes it.
struct MultiRow: Decodable, Hashable {
    /// "A" or "B" for a race's attempts.
    let slot: String?
    /// A split's part number.
    let n: Int?
    let title: String?
    let task: Int?
    let status: String?
    /// working | ready | empty | done | gone | waiting
    let state: String
    let vendor: String?
    let model: String?
    let host: String?
    let diffStat: DiffStat?
    let why: String
    let discarded: Bool
    /// passed | failed | none
    let tests: String?
    let summary: String
    let canUse: Bool

    enum CodingKeys: String, CodingKey { case slot, n, title, task, status, state, vendor, model, host, diffStat, why, discarded, tests, summary, canUse }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func s(_ k: CodingKeys) -> String? { (try? c.decodeIfPresent(String.self, forKey: k)) ?? nil }
        func i(_ k: CodingKeys) -> Int? { ((try? c.decodeIfPresent(Double.self, forKey: k)) ?? nil).map { Int($0) } }
        func b(_ k: CodingKeys) -> Bool { ((try? c.decodeIfPresent(Bool.self, forKey: k)) ?? nil) ?? false }
        slot = s(.slot)
        n = i(.n)
        title = s(.title)
        task = i(.task)
        status = s(.status)
        state = s(.state) ?? "waiting"
        vendor = s(.vendor)
        model = s(.model)
        host = s(.host)
        diffStat = (try? c.decodeIfPresent(DiffStat.self, forKey: .diffStat)) ?? nil
        why = s(.why) ?? ""
        discarded = b(.discarded)
        tests = s(.tests)
        summary = s(.summary) ?? ""
        canUse = b(.canUse)
    }
}

/// What the judge of a race said, in plain words.
struct MultiVerdict: Decodable, Hashable {
    /// A | B | neither
    let winner: String
    let a: String
    let b: String
    let why: String
    let risk: String

    enum CodingKeys: String, CodingKey { case winner, a, b, why, risk }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func s(_ k: CodingKeys) -> String { ((try? c.decodeIfPresent(String.self, forKey: k)) ?? nil) ?? "" }
        winner = s(.winner)
        a = s(.a)
        b = s(.b)
        why = s(.why)
        risk = s(.risk)
    }
}

/// A step's place in its race or split.
struct MultiChild: Decodable, Hashable {
    let parent: Int
    /// contender | judge | planner | part | integrate
    let role: String
    let slot: String
    let kind: String?
    let title: String

    enum CodingKeys: String, CodingKey { case parent, role, slot, kind, title }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func s(_ k: CodingKeys) -> String? { (try? c.decodeIfPresent(String.self, forKey: k)) ?? nil }
        parent = try c.decode(Int.self, forKey: .parent)
        role = s(.role) ?? ""
        slot = s(.slot) ?? ""
        kind = s(.kind)
        title = s(.title) ?? ""
    }
}

/// GET /api/multi/:id: a race or a split as a whole, or (for one of its steps) where the step belongs.
struct MultiView: Decodable, Hashable {
    let kind: String?
    let parent: Int?
    /// race: racing | judging | verdict | finishing | done | held | single | cancelled.
    /// split: planning | parts | integrating | done | held | single | cancelled.
    let phase: String?
    let note: String?
    let contenders: [MultiRow]
    let judge: MultiRow?
    let verdict: MultiVerdict?
    let chosen: String?
    let windowNote: String?
    let reason: String?
    let planner: MultiRow?
    let parts: [MultiRow]
    let integration: MultiRow?
    let child: MultiChild?

    enum CodingKeys: String, CodingKey { case kind, parent, phase, note, contenders, judge, verdict, chosen, windowNote, reason, planner, parts, integration, child }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func s(_ k: CodingKeys) -> String? { (try? c.decodeIfPresent(String.self, forKey: k)) ?? nil }
        func row(_ k: CodingKeys) -> MultiRow? { (try? c.decodeIfPresent(MultiRow.self, forKey: k)) ?? nil }
        kind = s(.kind)
        parent = ((try? c.decodeIfPresent(Double.self, forKey: .parent)) ?? nil).map { Int($0) }
        phase = s(.phase)
        note = s(.note)
        contenders = ((try? c.decodeIfPresent([MultiRow].self, forKey: .contenders)) ?? nil) ?? []
        judge = row(.judge)
        verdict = (try? c.decodeIfPresent(MultiVerdict.self, forKey: .verdict)) ?? nil
        chosen = s(.chosen)
        windowNote = s(.windowNote)
        reason = s(.reason)
        planner = row(.planner)
        parts = ((try? c.decodeIfPresent([MultiRow].self, forKey: .parts)) ?? nil) ?? []
        integration = row(.integration)
        child = (try? c.decodeIfPresent(MultiChild.self, forKey: .child)) ?? nil
    }

    /// A race or a split that is really running as several tasks (not one that fell back to a single task).
    var isGroup: Bool { child == nil && kind != nil && phase != "single" }

    /// The steps that have a task of their own, in the order the list shows them, each with its name.
    var steps: [(row: MultiRow, label: String)] {
        var out: [(MultiRow, String)] = []
        if kind == "race" {
            out += contenders.map { ($0, "Attempt \($0.slot ?? "")") }
            if let j = judge { out.append((j, "The judge")) }
        } else {
            if let p = planner { out.append((p, "Plan")) }
            out += parts.map { ($0, "\($0.n ?? 0). \($0.title ?? "")") }
            if let i = integration { out.append((i, "Put together")) }
        }
        return out.filter { $0.0.task != nil }
    }
}

/// The split suggestion for a prompt (GET /api/multi/suggest).
private struct MultiSuggestion: Decodable {
    let split: Bool
    let why: String
}

/// What the app knows about races and splits: each one's latest view, and which are unfolded in the list.
@MainActor
final class Multi: ObservableObject {
    static let shared = Multi()
    @Published private(set) var views: [Int: MultiView] = [:]
    @Published private(set) var open: Set<Int> = []
    private var busy: Set<Int> = []

    func pull(_ id: Int, store: Store) async {
        guard !busy.contains(id) else { return }
        busy.insert(id)
        defer { busy.remove(id) }
        guard let v: MultiView = try? await store.request("/api/multi/\(id)") else { return }
        if views[id] != v { views[id] = v }
    }

    /// One of a group's actions: use | go | discard | retry. The answer is the group as it now is.
    func post(_ id: Int, _ what: String, _ body: [String: Any] = [:], store: Store) async throws {
        let v: MultiView = try await store.request("/api/multi/\(id)/\(what)", method: "POST", body: body)
        views[id] = v
        await store.refresh()
    }

    func toggle(_ id: Int) {
        if open.remove(id) == nil { open.insert(id) }
    }

    /// Unfolded by hand, or because one of its steps is the task on screen.
    func unfolded(_ id: Int, showing: Route?) -> Bool {
        if open.contains(id) { return true }
        if case .task(let c)? = showing, views[c]?.child?.parent == id { return true }
        return false
    }

    // MARK: Words

    /// "Race · " or "Split · " in front of a list row's status.
    static func tag(_ t: TaskItem) -> String {
        t.group == "race" ? "Race \u{00B7} " : t.group == "split" ? "Split \u{00B7} " : ""
    }

    /// What goes in the new task's request for the composer's switches.
    static func body(_ pick: String, ask: Bool) -> [String: Any] {
        pick == "race" ? ["race": ["confirm": ask]] : pick == "split" ? ["split": true] : [:]
    }

    private static let doing = [
        "queued": "Waiting for a free Mac", "running": "Working", "testing": "Running the tests",
        "reviewing": "Getting a second opinion", "merging": "Merging", "deploying": "Deploying",
    ]

    /// How one attempt, part or step stands, in a few words.
    static func state(_ r: MultiRow, chosen: Bool = false) -> String {
        let status = r.status ?? ""
        switch r.state {
        case "waiting": return "Not started yet"
        case "working":
            if status == "queued" { return "Waiting for a free Mac" }
            if chosen { return doing[status] ?? "Working" }
            return status == "testing" ? "Running the tests" : "Working on it"
        case "ready": return "Ready, not merged"
        case "empty": return "Changed nothing"
        case "done": return r.n != nil ? "In the combined change" : Names.status[status] ?? status
        default: return r.discarded ? "Discarded" : status == "cancelled" ? "Stopped" : status == "failed" ? "Failed" : status == "held" ? "Held" : "Gone"
        }
    }

    /// A step's lamp: the colour of whoever runs it while it works, then how it ended.
    static func lamp(_ r: MultiRow) -> Color {
        guard r.task != nil, let status = r.status else { return Theme.faint }
        if r.discarded { return Theme.faint }
        switch status {
        case "merged", "deployed", "done_local", "answered": return Theme.ok
        case "pr_open", "held", "no_changes": return Theme.warn
        case "failed", "deploy_failed": return Theme.bad
        case "queued", "cancelled": return Theme.faint
        default: return r.vendor.map(Tint.vendor) ?? Theme.faint
        }
    }

    static func isWorking(_ r: MultiRow) -> Bool { r.state == "working" && r.status != "queued" }

    /// The first (0) or the last (-1) paragraph of a parent's result.
    static func para(_ s: String?, _ i: Int) -> String {
        let parts = (s ?? "").components(separatedBy: "\n\n").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        return (i < 0 ? parts.last : parts.first) ?? ""
    }

    /// The conversation's blocks for a task: a race or split shows its card in place of the plain result and
    /// of the "Working" line.
    func shown(_ blocks: [Block], _ t: TaskItem) -> [Block] {
        guard t.group != nil, views[t.id]?.isGroup == true else { return blocks }
        return blocks.filter {
            if case .process(let p) = $0.kind, p.now != nil { return false }
            return $0.id != "result"
        }
    }
}

// MARK: The composer

/// The Race and Split switches, and what happens after the judge picks.
struct MultiChips: View {
    /// "" | "race" | "split"
    @Binding var pick: String
    @Binding var ask: Bool

    var body: some View {
        MultiSwitch(text: "Race", on: pick == "race", help: "Two agents each try it; a third picks the better result") { pick = pick == "race" ? "" : "race" }
        if pick == "race" {
            ChipMenu(icon: "arrow.triangle.merge", text: ask ? "Ask me first" : "Winner merges", selection: Binding(get: { ask ? "ask" : "merge" }, set: { ask = $0 == "ask" })) {
                Text("Winner merges").tag("merge")
                Text("Ask me first").tag("ask")
            }
            .help("What happens after the judge picks")
        }
        MultiSwitch(text: "Split", on: pick == "split", help: "Break a big task into parts that are built side by side, then put together") { pick = pick == "split" ? "" : "split" }
    }
}

/// A switch drawn like the composer's Uncensored one.
private struct MultiSwitch: View {
    let text: String
    let on: Bool
    let help: String
    let flip: () -> Void
    @State private var over = false

    var body: some View {
        Button(action: flip) {
            HStack(spacing: 6) {
                Circle()
                    .strokeBorder(on ? Theme.warn : Theme.faint, lineWidth: 1.5)
                    .background(Circle().fill(on ? Theme.warn : .clear))
                    .frame(width: 8, height: 8)
                Text(text)
            }
            .font(.callout)
            .foregroundStyle(on ? Theme.bg : Theme.text)
            .padding(.horizontal, 8)
            .padding(.vertical, Theme.tap)
            .background(on ? Theme.text : Theme.text.opacity(over ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(.plain)
        .onPointer { over = $0 }
        .accessibilityAddTraits(on ? .isSelected : [])
        .help(help)
    }
}

/// Under the composer: what the switch that is on will do, or a suggestion to split a request that reads like
/// several jobs. Split is only ever suggested: it stays off until it is pressed.
struct MultiHint: View {
    @EnvironmentObject var store: Store
    @Binding var pick: String
    let ask: Bool
    let prompt: String
    @State private var suggested: (prompt: String, why: String)?

    var body: some View {
        Group {
            if pick == "race" {
                line("Race: ", "two agents each try it in their own copy of the project. A third reads both results and picks the better one"
                    + (ask ? ", then waits for your go-ahead before anything merges." : ", which then merges. You can switch to the other one until the merge starts."))
            } else if pick == "split" {
                line("Split: ", "a planner breaks it into parts that touch different files. They are built side by side, then put together and checked as one change. If it does not split cleanly, it runs as one task.")
            } else if let s = suggested, s.prompt == prompt {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Lamp(color: Theme.faint)
                    Text("This reads like several separate jobs (\(s.why)).").font(.callout).foregroundStyle(Theme.muted)
                    Button("Split it") { pick = "split" }.buttonStyle(GhostButton(height: 26))
                }
            }
        }
        .task(id: prompt) {
            guard prompt.count >= 200 else { suggested = nil; return }
            try? await Task.sleep(for: .milliseconds(900))
            guard !Task.isCancelled else { return }
            let q = String(prompt.prefix(4000)).addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
            guard let s: MultiSuggestion = try? await store.request("/api/multi/suggest?task=\(q)"), !Task.isCancelled else { return }
            suggested = s.split ? (prompt, s.why) : nil
        }
    }

    private func line(_ lead: String, _ rest: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Lamp(color: Theme.faint)
            (Text(lead).fontWeight(.semibold).foregroundStyle(Theme.text) + Text(rest))
                .font(.callout)
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

// MARK: The task list

/// The chevron at the end of a race's or split's row: its steps fold out under it.
struct MultiChevron: View {
    @EnvironmentObject var store: Store
    @ObservedObject private var multi = Multi.shared
    let task: TaskItem
    let showing: Route?

    var body: some View {
        if task.group != nil {
            let open = multi.unfolded(task.id, showing: showing)
            Button {
                multi.toggle(task.id)
                Task { await multi.pull(task.id, store: store) }
            } label: {
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
                    .rotationEffect(.degrees(open ? 180 : 0))
                    .foregroundStyle(Theme.muted)
                    .frame(width: 26, height: 26)
                    #if os(iOS)
                    .frame(width: 40, height: 40)
                    #endif
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.trailing, 3)
            .accessibilityLabel(task.group == "race" ? "Show its attempts" : "Show its parts")
            .accessibilityValue(open ? "Open" : "Closed")
        }
    }
}

/// A race's attempts or a split's parts as rows under their task, while it is unfolded.
struct MultiSubRows: View {
    @EnvironmentObject var store: Store
    @ObservedObject private var multi = Multi.shared
    let task: TaskItem
    let showing: Route?
    let go: (Route) -> Void

    var body: some View {
        if task.group != nil, multi.unfolded(task.id, showing: showing) {
            if let v = multi.views[task.id] {
                ForEach(v.steps, id: \.row.task) { step in
                    let id = step.row.task ?? 0
                    Button { go(.task(id)) } label: {
                        HStack(alignment: .top, spacing: 9) {
                            Lamp(color: Multi.lamp(step.row), live: Multi.isWorking(step.row)).padding(.top, 5)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(step.label).font(.callout).foregroundStyle(Theme.text).lineLimit(1)
                                Text([step.row.vendor.map { Names.vendor($0, store.state) }, Multi.state(step.row, chosen: v.chosen != nil && step.row.slot == v.chosen)].compactMap { $0 }.joined(separator: " \u{00B7} "))
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.leading, 26)
                        .padding(.trailing, 9)
                        .padding(.vertical, 6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(showing == .task(id) ? Theme.rule : Color.clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
                // The parent changes whenever one of its steps does: read them again.
                .task(id: task.updatedAt) { await multi.pull(task.id, store: store) }
            } else {
                ProgressView().controlSize(.small).padding(.leading, 26).padding(.vertical, 6)
                    .task { await multi.pull(task.id, store: store) }
            }
        }
    }
}

// MARK: The task screen

/// At the top of a step's conversation: which race or split it belongs to, and the way back.
struct MultiChildNote: View {
    @EnvironmentObject var store: Store
    @ObservedObject private var multi = Multi.shared
    let task: TaskItem
    let go: (Route) -> Void

    var body: some View {
        if task.parent != nil {
            Group {
                if let c = multi.views[task.id]?.child {
                    HStack(alignment: .firstTextBaseline, spacing: 12) {
                        Text("\(role(c)): \(c.title)")
                            .font(.system(size: 13.5))
                            .foregroundStyle(Theme.muted)
                            .lineLimit(2)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Button { go(.task(c.parent)) } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "chevron.left").font(.system(size: 10, weight: .semibold))
                                Text(c.kind == "split" ? "All the parts" : "Both attempts")
                            }
                        }
                        .buttonStyle(GhostButton())
                    }
                }
            }
            .task(id: task.id) {
                await multi.pull(task.id, store: store)
                if let p = multi.views[task.id]?.child?.parent { await multi.pull(p, store: store) }
            }
        }
    }

    private func role(_ c: MultiChild) -> String {
        switch c.role {
        case "contender": "Attempt \(c.slot) in a race"
        case "judge": "The judge of a race"
        case "planner": "The planning step of a split task"
        case "part": "Part \(c.slot) of a split task"
        case "integrate": "The step that puts a split task's parts together"
        default: "A step of another task"
        }
    }
}

/// The card of a race or a split in its task's conversation.
struct MultiCard: View {
    @EnvironmentObject var store: Store
    @ObservedObject private var multi = Multi.shared
    let task: TaskItem
    let go: (Route) -> Void
    @State private var width: CGFloat = 700
    @State private var problem: String?
    @State private var asking: Ask?
    @State private var changes: Peek?

    /// A question to answer before something is done.
    private struct Ask: Identifiable {
        let id = UUID()
        let title: String
        let confirm: String
        let danger: Bool
        let what: String
        let body: [String: Any]
    }

    /// An attempt's or a part's changes, opened over the card.
    private struct Peek: Identifiable {
        let id: Int
        let stat: DiffStat?
    }

    var body: some View {
        if task.group != nil {
            Group {
                if let v = multi.views[task.id], v.isGroup {
                    VStack(alignment: .leading, spacing: 12) {
                        if v.kind == "race" { race(v) } else { split(v) }
                        if let problem {
                            Text(problem).font(.system(size: 13)).foregroundStyle(Theme.bad).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
                    .card()
                }
            }
            // A group that is still going is read again every couple of seconds, a finished one now and then.
            .task(id: "\(task.id)|\(task.isLive)") {
                while !Task.isCancelled {
                    await multi.pull(task.id, store: store)
                    try? await Task.sleep(for: .seconds(task.isLive ? 2 : 8))
                }
            }
            .confirmationDialog(asking?.title ?? "", isPresented: Binding(get: { asking != nil }, set: { if !$0 { asking = nil } }), titleVisibility: .visible, presenting: asking) { a in
                Button(a.confirm, role: a.danger ? .destructive : nil) { act(a.what, a.body) }
                Button("Cancel", role: .cancel) {}
            }
            .sheet(item: $changes) { p in
                ChangesPanel(task: p.id, stat: p.stat, close: { changes = nil })
                    #if os(macOS)
                    .frame(minWidth: 620, minHeight: 560)
                    #else
                    .presentationDetents([.large])
                    .presentationDragIndicator(.visible)
                    #endif
            }
        }
    }

    private func act(_ what: String, _ body: [String: Any] = [:]) {
        Task {
            do {
                try await multi.post(task.id, what, body, store: store)
                problem = nil
            } catch {
                problem = error.localizedDescription
                await multi.pull(task.id, store: store)
            }
        }
    }

    private func name(_ vendor: String?) -> String { vendor.map { Names.vendor($0, store.state) } ?? "Agent" }

    // MARK: Race

    @ViewBuilder private func race(_ v: MultiView) -> some View {
        let head = Multi.para(task.result, 0), tail = v.phase == "done" ? Multi.para(task.result, -1) : ""
        SectionLabel("Race")
        if !head.isEmpty { lead(head) }
        if width < 560 {
            VStack(spacing: 10) { ForEach(v.contenders, id: \.slot) { column($0, v) } }
        } else {
            HStack(alignment: .top, spacing: 10) { ForEach(v.contenders, id: \.slot) { column($0, v).frame(maxHeight: .infinity, alignment: .top) } }
                .fixedSize(horizontal: false, vertical: true)
        }
        if v.judge != nil || !(v.note ?? "").isEmpty {
            rule
            verdict(v)
        }
        if !tail.isEmpty, tail != head {
            Text(tail).font(.system(size: 12.5)).foregroundStyle(Theme.muted).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }
        let canDrop = ["racing", "judging", "verdict", "held"].contains(v.phase ?? "")
        if canDrop || !(v.windowNote ?? "").isEmpty {
            rule
            end(v.windowNote ?? "", drop: canDrop ? "Discard both" : nil) {
                asking = Ask(title: "Discard both attempts? Nothing will be merged.", confirm: "Discard both", danger: true, what: "discard", body: [:])
            }
        }
    }

    private func column(_ c: MultiRow, _ v: MultiView) -> some View {
        let slot = c.slot ?? ""
        let picked = v.phase == "verdict" && v.chosen == slot
        let final = ["finishing", "done"].contains(v.phase ?? "") ? v.chosen : nil
        let mine = final == slot
        let tag = mine ? (v.phase == "done" ? "Winner \u{00B7} " : "Chosen \u{00B7} ") : picked ? "Judge's pick \u{00B7} " : ""
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Lamp(color: Multi.lamp(c), live: Multi.isWorking(c))
                Text(name(c.vendor)).font(.system(size: 14, weight: .semibold)).foregroundStyle(Theme.text).lineLimit(1)
                if let m = c.model { Text(m).font(.caption.monospaced()).foregroundStyle(Theme.muted).lineLimit(1) }
                Spacer(minLength: 4)
                SectionLabel("\(tag)Attempt \(slot)").foregroundStyle(mine || picked ? Theme.text : Theme.muted).lineLimit(1).fixedSize()
            }
            Flow(spacing: 10, lineSpacing: 4) {
                Text(Multi.state(c, chosen: mine)).font(.system(size: 13)).foregroundStyle(Theme.muted).help(c.why)
                if let d = c.diffStat { DiffCount(adds: d.adds, dels: d.dels, size: 11.5) }
                tests(c.tests)
            }
            if !c.summary.isEmpty {
                Text(c.summary).font(.system(size: 13.5)).foregroundStyle(Theme.text).lineSpacing(3).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            } else if !c.why.isEmpty {
                Text(c.why.prefix(1).uppercased() + c.why.dropFirst() + ".").font(.system(size: 13.5)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Flow(spacing: 2, lineSpacing: 4) {
                if let id = c.task {
                    Button { go(.task(id)) } label: { ghost("bubble.left", "Conversation") }.buttonStyle(GhostButton())
                    if let d = c.diffStat {
                        Button { changes = Peek(id: id, stat: d) } label: { ghost("plusminus", "Changes") }.buttonStyle(GhostButton())
                    }
                }
                if c.canUse {
                    if picked {
                        Button("Go ahead with this one") { act("use", ["slot": slot]) }.buttonStyle(InkButton())
                    } else if v.phase == "finishing" {
                        Button("Use this one instead") {
                            asking = Ask(title: "Switch to attempt \(slot)? The other one is stopped before it merges, and this one goes on to be checked and merged.",
                                         confirm: "Switch to attempt \(slot)", danger: false, what: "use", body: ["slot": slot])
                        }
                        .buttonStyle(QuietButton())
                    } else {
                        Button("Use this one") {
                            asking = Ask(title: "Use attempt \(slot)? It goes on to be checked and merged.", confirm: "Use attempt \(slot)", danger: false, what: "use", body: ["slot": slot])
                        }
                        .buttonStyle(QuietButton())
                    }
                }
            }
        }
        .padding(.leading, 15)
        .padding(.trailing, 12)
        .padding(.top, 10)
        .padding(.bottom, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(mine ? Theme.surface : Theme.inset, in: shape)
        // The vendor's line down the left edge.
        .overlay(alignment: .leading) { Rectangle().fill(c.vendor.map(Tint.vendor) ?? Theme.faint).frame(width: 3) }
        .clipShape(shape)
        .overlay(shape.strokeBorder(mine ? Theme.faint : Theme.rule, lineWidth: 1))
        .opacity(final != nil && !mine ? 0.6 : 1)
    }

    @ViewBuilder private func tests(_ x: String?) -> some View {
        switch x {
        case "passed": HStack(spacing: 5) { Lamp(color: Theme.ok); Text("Tests passed") }.font(.system(size: 13)).foregroundStyle(Theme.muted)
        case "failed": HStack(spacing: 5) { Lamp(color: Theme.bad); Text("Tests failed") }.font(.system(size: 13)).foregroundStyle(Theme.muted)
        case "none": Text("No tests in this project").font(.system(size: 13)).foregroundStyle(Theme.muted)
        default: EmptyView()
        }
    }

    @ViewBuilder private func verdict(_ v: MultiView) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let j = v.judge {
                HStack(spacing: 7) {
                    Lamp(color: j.vendor.map(Tint.vendor) ?? Theme.faint, live: j.state == "working")
                    Text("The judge").font(.system(size: 13, weight: .semibold))
                    Text(name(j.vendor)).font(.system(size: 13)).foregroundStyle(Theme.muted).lineLimit(1)
                    if let m = j.model { Text(m).font(.caption.monospaced()).foregroundStyle(Theme.muted).lineLimit(1) }
                    Spacer(minLength: 4)
                    if let id = j.task {
                        Button { go(.task(id)) } label: { ghost("bubble.left", "Conversation") }.buttonStyle(GhostButton())
                    }
                }
            }
            if let vd = v.verdict {
                if !vd.a.isEmpty { said("Attempt A.", vd.a) }
                if !vd.b.isEmpty { said("Attempt B.", vd.b) }
                said(vd.winner == "neither" ? "Neither is good enough." : "Its pick: attempt \(vd.winner).", vd.why)
                if !vd.risk.isEmpty { said("Worth knowing.", vd.risk) }
            } else if let j = v.judge, j.state == "working" {
                Shimmer("Reading both results").font(.system(size: 13.5))
            } else if let j = v.judge, j.state == "gone" {
                Text("The judge did not finish\(j.why.isEmpty ? "" : ": \(j.why)").").font(.system(size: 13.5)).foregroundStyle(Theme.muted)
            }
            if let n = v.note, !n.isEmpty {
                Text(n).font(.system(size: 14)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    /// "Attempt A. What it did, in plain words."
    private func said(_ lead: String, _ text: String) -> some View {
        (Text(lead + " ").fontWeight(.semibold) + Text(text))
            .font(.system(size: 14))
            .foregroundStyle(Theme.text)
            .lineSpacing(3)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
    }

    // MARK: Split

    @ViewBuilder private func split(_ v: MultiView) -> some View {
        let n = v.parts.count
        let head = Multi.para(task.result, 0), tail = v.phase == "done" ? Multi.para(task.result, -1) : ""
        let it = v.integration
        SectionLabel(n > 0 ? "Split into \(n) parts" : "Split")
        if !head.isEmpty { lead(head) }
        VStack(spacing: 0) {
            if let p = v.planner {
                line(p, "Plan", by(p) + (p.state == "working" ? "Working out the parts" : (v.reason ?? "").isEmpty ? Multi.state(p) : v.reason ?? ""))
            }
            ForEach(v.parts, id: \.n) { p in
                Rectangle().fill(Theme.rule).frame(height: 1)
                line(p, "\(p.n ?? 0). \(p.title ?? "")",
                     by(p) + (p.state == "ready" ? "Done, waiting for the others" : Multi.state(p)) + (p.state == "gone" && !p.why.isEmpty ? ": \(p.why)" : ""),
                     retry: p.state == "gone" && it?.task == nil && p.task != nil ? p.n : nil)
            }
            if n > 0, let it {
                Rectangle().fill(Theme.rule).frame(height: 1)
                line(it, "Put together and checked as one change",
                     it.state == "waiting" ? "Starts when every part is done"
                        : by(it) + (it.state == "working" ? Multi.state(it, chosen: true) : Multi.state(it)) + (it.state == "gone" && !it.why.isEmpty ? ": \(it.why)" : ""))
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.rule, lineWidth: 1))
        if !tail.isEmpty, tail != head {
            Text(tail).font(.system(size: 12.5)).foregroundStyle(Theme.muted).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }
        if ["planning", "parts", "integrating", "held"].contains(v.phase ?? ""), !(it?.task != nil && ["merging", "deploying"].contains(it?.status ?? "")) {
            rule
            end("Nothing merges until the parts are put together.", drop: "Discard the parts") {
                asking = Ask(title: "Discard all the parts? Nothing will be merged.", confirm: "Discard the parts", danger: true, what: "discard", body: [:])
            }
        }
    }

    /// "Claude on mini · "
    private func by(_ r: MultiRow) -> String {
        guard r.task != nil, let v = r.vendor else { return "" }
        return "\(name(v))\(r.host.map { " on \($0)" } ?? "") \u{00B7} "
    }

    /// One step of a split: its lamp, name, who has it and how it stands. It opens the step's own conversation.
    private func line(_ r: MultiRow, _ title: String, _ sub: String, retry: Int? = nil) -> some View {
        HStack(spacing: 10) {
            Button { if let id = r.task { go(.task(id)) } } label: {
                HStack(spacing: 10) {
                    Lamp(color: Multi.lamp(r), live: Multi.isWorking(r))
                    VStack(alignment: .leading, spacing: 2) {
                        Text(title).font(.system(size: 14, weight: .medium)).foregroundStyle(Theme.text).lineLimit(2)
                        Text(sub).font(.system(size: 12.5)).foregroundStyle(Theme.muted).lineLimit(3).fixedSize(horizontal: false, vertical: true)
                    }
                    .multilineTextAlignment(.leading)
                    Spacer(minLength: 4)
                    if let d = r.diffStat { DiffCount(adds: d.adds, dels: d.dels, size: 11.5) }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(r.task == nil)
            if let retry {
                Button("Retry this part") { act("retry", ["part": retry]) }.buttonStyle(QuietButton())
            }
        }
        .padding(.leading, 15)
        .padding(.trailing, 10)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface)
        .overlay(alignment: .leading) { Rectangle().fill(r.vendor.map(Tint.vendor) ?? Theme.faint).frame(width: 3) }
    }

    // MARK: Shared pieces

    private var rule: some View { Rectangle().fill(Theme.rule).frame(height: 1) }

    private func lead(_ text: String) -> some View {
        Text(text).font(Theme.prose).foregroundStyle(Theme.text).lineSpacing(3).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
    }

    private func ghost(_ icon: String, _ text: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: icon).font(.system(size: 11, weight: .medium))
            Text(text)
        }
    }

    /// The card's last line: until when the choice can change, and the way to drop everything.
    private func end(_ note: String, drop: String?, ask: @escaping () -> Void) -> some View {
        HStack(alignment: .center, spacing: 12) {
            Text(note).font(.system(size: 12.5)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
            if let drop {
                Button(drop, action: ask).buttonStyle(QuietButton(tint: Theme.bad))
            }
        }
    }
}
