import SwiftUI

// What the user decides for a task while it is set up or running (the daemon's src/features/control.ts):
// the model and effort it runs with, and the questions an agent asks. Same words as the web dashboard
// (web/control.js).

// MARK: Models and effort

/// The models and efforts one vendor offers.
struct VendorModels: Decodable, Hashable {
    struct Model: Decodable, Hashable {
        let id: String
        /// What routing uses it for (fast, default, deep…), when it is one of the configured models.
        let role: String?

        var label: String { role.map { "\(id) · \($0)" } ?? id }
    }

    let id: String
    let models: [Model]
    let efforts: [String]
    /// An extra source (OpenRouter, a local model…): it always needs a model and takes no effort.
    let extra: Bool
    let name: String
    /// Its logins on the workers, the ordinary one first; none when no worker has it (or the daemon is older).
    let accounts: [String]

    enum CodingKeys: String, CodingKey { case id, models, efforts, extra, name, accounts }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        models = (try? c.decodeIfPresent([Model].self, forKey: .models)) ?? []
        efforts = (try? c.decodeIfPresent([String].self, forKey: .efforts)) ?? []
        extra = (try? c.decodeIfPresent(Bool.self, forKey: .extra)) ?? false
        name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? id
        accounts = (try? c.decodeIfPresent([String].self, forKey: .accounts)) ?? []
    }
}

/// Who can do a task's next turn: an agent, or one of its logins. `id` is "claude" or "claude/harvard".
struct Agent: Hashable, Identifiable {
    let id: String
    let name: String
}

struct ModelsResp: Decodable {
    let efforts: [String]
    let vendors: [VendorModels]
}

enum Efforts {
    static let label = ["low": "Low effort", "medium": "Medium effort", "high": "High effort", "max": "Max effort"]
    static func name(_ effort: String) -> String { effort.isEmpty ? "Auto effort" : label[effort] ?? effort }
    static func icon(_ effort: String) -> String { effort == "low" ? "dial.low" : effort == "high" || effort == "max" ? "dial.high" : "dial.medium" }
}

/// Which models and efforts each vendor offers (GET /api/models), read once in a while and shared by the composers.
@MainActor
final class Catalog: ObservableObject {
    static let shared = Catalog()

    @Published private(set) var vendors: [VendorModels] = []
    @Published private(set) var efforts: [String] = []
    private var loadedAt = Date.distantPast
    private var server = ""

    func vendor(_ id: String) -> VendorModels? { vendors.first { $0.id == id } }

    /// The efforts to offer for a vendor; "" is Auto, which may land on any of them.
    func efforts(for vendor: String) -> [String] {
        if vendor.isEmpty { return efforts }
        guard let v = self.vendor(vendor), !v.extra else { return [] }
        return v.efforts
    }

    /// The agent and login a task's next turn goes to: the ones you chose, or the agent at work.
    func agent(of task: TaskItem) -> String {
        let vendor = task.vendorPin ?? task.vendor ?? ""
        return task.accountPin.map { "\(vendor)/\($0)" } ?? vendor
    }

    /// Who a task can carry on with; empty when there is no choice (connectors keep a task on Claude).
    func agents(for task: TaskItem) -> [Agent] {
        let now = agent(of: task)
        guard !now.isEmpty, task.tools.isEmpty, task.group == nil else { return [] }
        var all = vendors.filter { !$0.extra && !$0.accounts.isEmpty }.flatMap { v in
            [Agent(id: v.id, name: v.name)] + (v.accounts.count > 1 ? v.accounts.map { Agent(id: "\(v.id)/\($0)", name: "\(v.name) · \($0)") } : [])
        }
        if let allowed = task.workHostAgents { all = all.filter { allowed.contains($0.id) } }
        guard !all.isEmpty else { return [] }
        if !all.contains(where: { $0.id == now }) {
            let id = task.vendorPin ?? task.vendor ?? ""
            all.insert(Agent(id: now, name: [vendor(id)?.name ?? id, task.accountPin].compactMap { $0 }.joined(separator: " · ")), at: 0)
        }
        return all.count > 1 ? all : []
    }

    func load(_ store: Store) async {
        if store.server != server {
            server = store.server
            loadedAt = .distantPast
        }
        guard store.configured, Date().timeIntervalSince(loadedAt) > 60 else { return }
        loadedAt = Date()
        // An older daemon has no such list: the chips stay away.
        guard let r: ModelsResp = try? await store.request("/api/models") else {
            loadedAt = Date().addingTimeInterval(-30)
            return
        }
        if r.vendors != vendors { vendors = r.vendors }
        if r.efforts != efforts { efforts = r.efforts }
    }
}

// MARK: Questions

/// One question an agent asks: a few options to tap, or something typed instead.
struct AskPart: Decodable, Hashable {
    struct Option: Decodable, Hashable {
        let label: String
        let description: String

        enum CodingKeys: String, CodingKey { case label, description }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            label = try c.decode(String.self, forKey: .label)
            description = (try? c.decodeIfPresent(String.self, forKey: .description)) ?? ""
        }
    }

    let header: String
    let question: String
    let options: [Option]
    /// More than one option may be picked.
    let multi: Bool

    enum CodingKeys: String, CodingKey { case header, question, options, multi }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        header = (try? c.decodeIfPresent(String.self, forKey: .header)) ?? ""
        question = try c.decode(String.self, forKey: .question)
        options = (try? c.decodeIfPresent([Option].self, forKey: .options)) ?? []
        multi = (try? c.decodeIfPresent(Bool.self, forKey: .multi)) ?? false
    }
}

/// What an agent wants decided before it goes on: one to four questions, answered together.
struct AgentQuestion: Decodable, Identifiable, Hashable {
    let id: Int
    let task_id: Int
    let vendor: String
    let questions: [AskPart]
}

/// The options picked and the answers typed on a question card, which of its questions is on show, and why the
/// answers didn't get through.
struct UnsentAnswer: Equatable {
    var at = 0
    var picked: [Int: [String]]
    var typed: [Int: String]
    var problem: String?
}

extension Store {
    /// Questions agents are waiting on, oldest first.
    var questions: [AgentQuestion] { tasks?.questions ?? [] }

    /// The question cards to show: one per task. Anything else the same task asks waits for its turn.
    var askCards: [AgentQuestion] {
        var seen: Set<Int> = []
        return questions.filter { seen.insert($0.task_id).inserted }
    }

    /// The task waits on the user: an approval to give or a question to answer.
    func needsYou(_ task: Int) -> Bool {
        guard let t = tasks else { return false }
        return t.approvals.contains { $0.task_id == task } || t.questions.contains { $0.task_id == task }
    }

    /// One answer per question, in order: the options picked and, or instead, something typed.
    /// The card goes at once; it comes back with what was `kept` if the answer doesn't get through.
    func answer(question: Int, _ answers: [(picked: [String], other: String)], kept: UnsentAnswer) async {
        let body: [[String: Any]] = answers.map { ["picked": $0.picked, "other": $0.other] }
        await clearing(question: question, unsent: kept) {
            let _: Empty = try await request("/api/questions/\(question)/answer", method: "POST", body: ["answers": body])
        }
    }

    /// Who does a task's next turn: "claude", or "claude/harvard" for one of its logins.
    func setAgent(task: Int, _ agent: String) async throws {
        let parts = agent.split(separator: "/", maxSplits: 1).map(String.init)
        let _: Empty = try await request("/api/tasks/\(task)/model", method: "POST", body: ["vendor": parts[0], "account": parts.count > 1 ? parts[1] : "auto"])
        await refresh()
    }

    /// The model or the effort for a task's next turn; "" goes back to Auto. A nil one is left as it is.
    func setNext(task: Int, model: String? = nil, effort: String? = nil) async throws {
        var body: [String: Any] = [:]
        if let model { body["model"] = model.isEmpty ? "auto" : model }
        if let effort { body["effort"] = effort.isEmpty ? "auto" : effort }
        let _: Empty = try await request("/api/tasks/\(task)/model", method: "POST", body: body)
        await refresh()
    }
}

/// A question an agent asks, to answer with a tap: its options as rows, then a "Something else…" box to type in.
/// Several questions come one at a time: answering one brings up the next, and the last sends them all. A question that
/// takes one option is answered by the tap (or Return in the box); one that takes several gets a Next or Send button.
struct QuestionCard: View {
    @EnvironmentObject var store: Store
    @Environment(\.showCard) private var showCard
    let ask: AgentQuestion
    /// The question on show.
    @State private var at = 0
    /// The options picked and the answer typed, per question.
    @State private var picked: [Int: [String]] = [:]
    @State private var typed: [Int: String] = [:]
    @State private var sending = false
    @State private var problem: String?
    @FocusState private var typing: Bool

    #if os(iOS)
    private static let row: CGFloat = 44
    #else
    private static let row: CGFloat = 34
    #endif

    private var last: Bool { at == ask.questions.count - 1 }
    private func text(_ i: Int) -> String { (typed[i] ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
    private var answers: [(picked: [String], other: String)] {
        ask.questions.indices.map { i in
            let t = text(i)
            return (!t.isEmpty && !ask.questions[i].multi ? [] : picked[i] ?? [], t)
        }
    }
    private func done(_ i: Int) -> Bool { !text(i).isEmpty || !(picked[i] ?? []).isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                Lamp(color: Theme.warn, live: true)
                Text("\(ask.vendor.isEmpty ? "The agent" : Names.vendor(ask.vendor, store.state)) asks · #\(ask.task_id)")
                    .font(.ui(.caption).weight(.medium))
                    .foregroundStyle(Theme.muted)
                if ask.questions.count > 1 {
                    Spacer(minLength: 8)
                    Text("\(at + 1) of \(ask.questions.count)")
                        .font(.ui(.caption).weight(.medium).monospacedDigit())
                        .foregroundStyle(Theme.muted)
                        .accessibilityLabel("Question \(at + 1) of \(ask.questions.count)")
                }
            }
            .id("q\(ask.id)-top")
            if ask.questions.indices.contains(at) {
                let part = ask.questions[at]
                VStack(alignment: .leading, spacing: 8) { self.part(at, part) }.id(at)
                if part.multi || at > 0 {
                    HStack(spacing: 8) {
                        if part.multi {
                            Button(last ? "Send" : "Next", action: next)
                                .buttonStyle(InkButton())
                                .disabled(sending || !done(at))
                        }
                        if at > 0 { Button("Back") { go(to: at - 1) }.buttonStyle(GhostButton()) }
                    }
                }
            }
            if let problem {
                Text(problem).font(.ui(.caption)).foregroundStyle(Theme.bad).fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(padding: 12)
        .landingRing("q\(ask.id)")
        .disabled(sending)
        // The same card may be in the sidebar and in its conversation: both stay at the same question.
        .onChange(of: store.unsent[ask.id], initial: true) { _, kept in
            guard let kept else { return }
            (at, picked, typed, problem) = (kept.at, kept.picked, kept.typed, kept.problem)
        }
        // What is picked and typed goes to the store as it changes, so the card in the sidebar's popover and the one
        // in the conversation show the same answer, and one closed half answered finds it again when it comes back.
        .onChange(of: typed) { keep() }
        .onChange(of: picked) { keep() }
    }

    @ViewBuilder private func part(_ i: Int, _ part: AskPart) -> some View {
        if !part.header.isEmpty { SectionLabel(part.header) }
        Text(part.question).font(.ui(.callout).weight(.medium)).fixedSize(horizontal: false, vertical: true)
        if part.multi {
            Text("Pick any that apply.").font(.ui(.caption)).foregroundStyle(Theme.muted)
        }
        VStack(spacing: 6) {
            ForEach(part.options, id: \.label) { o in
                option(o.label, o.description, on: (picked[i] ?? []).contains(o.label), check: part.multi) { pick(i, part, o.label) }
            }
            otherBox(i, part)
        }
    }

    /// "Something else" is the box itself: typing in it answers in your own words, Return (or its arrow) goes on.
    private func otherBox(_ i: Int, _ part: AskPart) -> some View {
        let has = !text(i).isEmpty
        return HStack(spacing: 8) {
            TextField(part.options.isEmpty ? "Type your answer" : "Something else…",
                      text: Binding(get: { typed[i] ?? "" }, set: { v in
                          typed[i] = v
                          if !part.multi && !v.trimmingCharacters(in: .whitespaces).isEmpty { picked[i] = [] }
                      }))
                .textFieldStyle(.plain)
                .font(.ui(.callout))
                .focused($typing)
                .onSubmit { if has { next() } }
                .accessibilityLabel(part.options.isEmpty ? "Your answer" : "Something else")
            if !part.multi && has {
                Button(action: next) {
                    Image(systemName: "arrow.up")
                        .font(.ui(12, weight: .bold))
                        .foregroundStyle(Theme.bg)
                        .frame(width: 26, height: 26)
                        .background(Theme.text, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(last ? "Send" : "Next question")
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, 5)
        .frame(minHeight: Self.row)
        .background(has ? Theme.surface : Theme.inset, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(has ? Theme.text : Theme.rule))
    }

    private func option(_ label: String, _ note: String, on: Bool, check: Bool, tap: @escaping () -> Void) -> some View {
        Button(action: tap) {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(label).font(.ui(.callout).weight(.medium)).foregroundStyle(Theme.text)
                    if !note.isEmpty {
                        Text(note).font(.ui(.caption)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
                    }
                }
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
                if check {
                    Image(systemName: "checkmark").font(.ui(11, weight: .semibold)).foregroundStyle(Theme.text).opacity(on ? 1 : 0)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .frame(minHeight: Self.row)
            .background(on ? Theme.surface : Theme.inset, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(on ? Theme.text : Theme.rule))
            .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    private func pick(_ i: Int, _ part: AskPart, _ label: String) {
        if part.multi {
            var now = picked[i] ?? []
            if let at = now.firstIndex(of: label) { now.remove(at: at) } else { now.append(label) }
            picked[i] = now
        } else {
            picked[i] = [label]
            typed[i] = nil
            next()
        }
    }

    /// Only what the user changed is kept: a card that was merely opened and closed leaves the other one alone.
    private func keep() {
        guard !sending, store.questions.contains(where: { $0.id == ask.id }) else { return }
        let now = UnsentAnswer(at: at, picked: picked, typed: typed, problem: problem)
        if store.unsent[ask.id] != now { store.unsent[ask.id] = now }
    }

    /// On to the next question, or off with the answers after the last.
    private func next() {
        guard !sending, done(at) else { return }
        if last { Task { await send() } } else { go(to: at + 1) }
    }

    private func go(to i: Int) {
        at = i
        store.unsent[ask.id] = UnsentAnswer(at: i, picked: picked, typed: typed)
        showCard("q\(ask.id)")
        // One with nothing to tap is ready to type in, once its box is there.
        if ask.questions[i].options.isEmpty { Task { typing = true } }
    }

    private func send() async {
        guard !sending else { return }
        sending = true
        defer { sending = false }
        await store.answer(question: ask.id, answers, kept: UnsentAnswer(at: at, picked: picked, typed: typed))
    }
}

/// A question and the answer it got, as one compact pair in the conversation (a "qa" event: "Q: …" then "A: …").
struct QAPair: View {
    let text: String

    private var lines: [(question: Bool, text: String)] {
        text.split(separator: "\n").map { line in
            if line.hasPrefix("Q:") { return (true, line.dropFirst(2).trimmingCharacters(in: .whitespaces)) }
            if line.hasPrefix("A:") { return (false, line.dropFirst(2).trimmingCharacters(in: .whitespaces)) }
            return (false, String(line))
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(Array(lines.enumerated()), id: \.offset) { i, line in
                if line.question {
                    Text(line.text).foregroundStyle(Theme.muted).padding(.top, i == 0 ? 0 : 5)
                } else if line.text == "(no answer)" {
                    Text("No answer").foregroundStyle(Theme.muted)
                } else {
                    Text(line.text).fontWeight(.medium).foregroundStyle(Theme.text)
                }
            }
        }
        .font(.ui(13.5))
        .textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.leading, 12)
        .overlay(alignment: .leading) { Rectangle().fill(Theme.rule).frame(width: 2) }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: The chips

/// The composer's model chip for one of the subscriptions: Auto, or one of the vendor's models.
struct ModelChip: View {
    let vendor: VendorModels
    @Binding var model: String

    var body: some View {
        ChipMenu("Model", icon: "cpu", text: model.isEmpty ? "Auto model" : model, selection: $model) {
            Text("Auto model").tag("")
            ForEach(vendor.models, id: \.id) { Text($0.label).tag($0.id) }
        }
        .accessibilityLabel("Model")
    }
}

/// How hard it thinks: Auto (the vendor's own default), or a level the vendor offers.
struct EffortChip: View {
    let efforts: [String]
    @Binding var effort: String

    var body: some View {
        ChipMenu("Effort", icon: Efforts.icon(effort), text: Efforts.name(effort), selection: $effort) {
            Text("Auto effort").tag("")
            ForEach(efforts, id: \.self) { Text(Efforts.name($0)).tag($0) }
        }
        .help("How hard it thinks. More effort is slower and uses more quota.")
        .accessibilityLabel("Effort")
    }
}

/// The reply box's model and effort chips: what the task's next turn runs with.
struct NextTurnChips: View {
    @EnvironmentObject var store: Store
    @ObservedObject private var catalog = Catalog.shared
    let task: TaskItem
    /// Run a session call, show its error under the box and reload the task.
    let run: (() async throws -> Void) async -> Bool
    /// What was just picked, shown until the daemon has it.
    @State private var modelPick: String?
    @State private var effortPick: String?
    @State private var agentPick: String?

    private var vendorId: String { agentPick.map { String($0.prefix { $0 != "/" }) } ?? task.vendorPin ?? task.vendor ?? "" }

    var body: some View {
        let vendor = catalog.vendor(vendorId)
        let model = agentPick == nil ? modelPick ?? task.modelPin ?? "" : ""
        let effort = effortPick ?? task.effort ?? ""
        let efforts = catalog.efforts(for: vendorId)
        let agents = catalog.agents(for: task), agent = agentPick ?? catalog.agent(of: task)
        Group {
            if !agents.isEmpty {
                ChipMenu("Agent", icon: "arrow.triangle.branch", text: agents.first { $0.id == agent }?.name ?? agent, selection: Binding(get: { agent }, set: { setAgent($0, from: agent) })) {
                    ForEach(agents) { Text($0.name).tag($0.id) }
                }
                .help("Who carries on from the next turn")
                .accessibilityLabel("Agent for the next turn")
            }
            if let vendor {
                // A model picked by hand that the vendor doesn't list (an alias, say) stays in the menu.
                let ids = (model.isEmpty || vendor.models.contains { $0.id == model } ? [] : [model]) + vendor.models.map(\.id)
                if !ids.isEmpty {
                    ChipMenu("Model", icon: "cpu", text: model.isEmpty ? "Auto model" : model, selection: Binding(get: { model }, set: { setModel($0, from: model) })) {
                        if !vendor.extra { Text("Auto model").tag("") }
                        ForEach(ids, id: \.self) { Text($0).tag($0) }
                    }
                    .help("The model for the next turn")
                    .accessibilityLabel("Model for the next turn")
                }
            }
            if !efforts.isEmpty {
                ChipMenu("Effort", icon: Efforts.icon(effort), text: Efforts.name(effort), selection: Binding(get: { effort }, set: { setEffort($0, from: effort) })) {
                    Text("Auto effort").tag("")
                    ForEach(efforts, id: \.self) { Text(Efforts.name($0)).tag($0) }
                }
                .help("How hard it thinks from the next turn on")
                .accessibilityLabel("Effort for the next turn")
            }
        }
    }

    private func setAgent(_ agent: String, from old: String) {
        guard agent != old else { return }
        agentPick = agent
        Task {
            _ = await run { try await store.setAgent(task: task.id, agent) }
            agentPick = nil
        }
    }

    private func setModel(_ model: String, from old: String) {
        guard model != old else { return }
        modelPick = model
        Task {
            _ = await run { try await store.setNext(task: task.id, model: model) }
            modelPick = nil
        }
    }

    private func setEffort(_ effort: String, from old: String) {
        guard effort != old else { return }
        effortPick = effort
        Task {
            _ = await run { try await store.setNext(task: task.id, effort: effort) }
            effortPick = nil
        }
    }
}
