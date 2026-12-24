import SwiftUI

/// Which sheet the Automations page has up.
enum AutoSheet: Identifiable {
    case schedule(AutoSchedule?)
    /// A chain template to edit, a new one, or a new one made from the steps of a chain that ran.
    case template(AutoTemplate?, steps: [JobDraft]?)
    case runTemplate(AutoTemplate)
    case watcher(AutoWatcher?)
    case history(kind: String, id: Int, name: String)

    var id: String {
        switch self {
        case .schedule(let s): "schedule-\(s?.id ?? 0)"
        case .template(let t, _): "template-\(t?.id ?? 0)"
        case .runTemplate(let t): "run-\(t.id)"
        case .watcher(let w): "watcher-\(w?.id ?? 0)"
        case .history(let kind, let id, _): "history-\(kind)-\(id)"
        }
    }
}

/// Tasks that start by themselves: schedules, chains ("when this finishes, do that") and watchers.
/// The same page as the dashboard's /automations; the sentences come from the daemon.
struct AutomationsView: View {
    @EnvironmentObject var store: Store
    @Environment(\.horizontalSizeClass) private var width
    @ObservedObject private var auto = Automations.shared
    let go: (Route) -> Void
    @State private var sheet: AutoSheet?
    @State private var removing: Removal?
    @State private var problem: String?
    /// What a button just did: "Started task #12". It leaves after a few seconds.
    @State private var note: String?

    private struct Removal {
        let what: String
        let name: String
        let path: String
    }

    /// The chains part lists chains that are under way and, after them, the saved templates.
    private enum ChainEntry: Identifiable {
        case chain(AutoChain)
        case template(AutoTemplate)

        var id: String {
            switch self {
            case .chain(let c): "chain-\(c.id)"
            case .template(let t): "template-\(t.id)"
            }
        }
    }

    private var compact: Bool { width == .compact }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: compact ? 18 : 24) {
                VStack(alignment: .leading, spacing: 6) {
                    if !compact {
                        Text("Automations").font(.ui(.title2).weight(.semibold))
                    }
                    Text("Tasks that start by themselves. They are routed by quota and reviewed like any task.\(auto.list.map { " Times are the switchboard Mac's: \($0.tzLabel)." } ?? "")")
                        .font(.ui(.callout))
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    if let note {
                        HStack(spacing: 7) {
                            Lamp(color: Theme.ok)
                            Text(note).font(.ui(.callout)).foregroundStyle(Theme.text)
                        }
                        .padding(.top, 4)
                        .accessibilityElement(children: .combine)
                    }
                }
                if let l = auto.list {
                    sections(l)
                } else if let p = auto.problem {
                    Text("Automations couldn't be read. \(AutoText.sentence(p)) The switchboard server may need updating.")
                        .font(.ui(.callout))
                        .foregroundStyle(Theme.bad)
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    ProgressView()
                }
            }
            .frame(maxWidth: 860, alignment: .leading)
            .padding(.horizontal, compact ? 16 : 24)
            .padding(.vertical, compact ? 14 : 24)
            .frame(maxWidth: .infinity)
        }
        .background(Theme.bg)
        .refreshable { await auto.load(store) }
        .navigationTitle("Automations")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.large)
        #endif
        // The page keeps itself current while it is open.
        .task {
            while !Task.isCancelled {
                await auto.load(store)
                try? await Task.sleep(for: .seconds(5))
            }
        }
        .task(id: note) {
            guard note != nil else { return }
            try? await Task.sleep(for: .seconds(4))
            if !Task.isCancelled { note = nil }
        }
        .sheet(item: $sheet) { which in
            form(which).environmentObject(store)
        }
        .alert("Delete this \(removing?.what ?? "automation")?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } })) {
            Button("Delete", role: .destructive) {
                if let r = removing { call(r.path) }
                removing = nil
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("\u{201C}\(removing?.name ?? "")\u{201D} is removed. Tasks it already started are kept.")
        }
        .alert("That didn't work", isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(problem ?? "")
        }
    }

    @ViewBuilder private func form(_ which: AutoSheet) -> some View {
        switch which {
        case .schedule(let s): ScheduleForm(editing: s)
        case .template(let t, let steps): TemplateForm(editing: t, from: steps)
        case .runTemplate(let t): RunTemplateForm(template: t)
        case .watcher(let w): WatcherForm(editing: w)
        case .history(let kind, let id, let name): HistorySheet(kind: kind, id: id, name: name) { go(.task($0)) }
        }
    }

    // MARK: The three parts

    @ViewBuilder private func sections(_ l: AutoList) -> some View {
        let open = l.chains.filter(\.open)
        let finished = Array(l.chains.filter { !$0.open }.prefix(8))
        let chains = open.map(ChainEntry.chain) + l.templates.map(ChainEntry.template)

        group("Schedules", add: "New schedule", new: { sheet = .schedule(nil) }) {
            if l.schedules.isEmpty {
                empty("Nothing is scheduled. A schedule runs a saved request every day, on chosen days, every month, every few hours, or once.")
            } else {
                card(l.schedules) { scheduleRow($0) }
            }
        }
        group("Chains", add: "New chain", new: { sheet = .template(nil, steps: nil) }) {
            Text("When one step finishes, the next starts with its result. To add a step after a task, use Then… in the task's menu.")
                .font(.ui(.caption))
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
            if chains.isEmpty {
                empty("No chains yet.")
            } else {
                card(chains) { e in
                    switch e {
                    case .chain(let c): chainRow(c)
                    case .template(let t): templateRow(t)
                    }
                }
            }
        }
        if !finished.isEmpty {
            group("Finished chains") {
                card(finished) { chainRow($0) }
            }
        }
        group("Watchers", add: "New watcher", new: { sheet = .watcher(nil) }) {
            if l.watchers.isEmpty {
                empty("Nothing is watched. A watcher checks a web address or runs a command every few minutes, and starts a fix task when it breaks.")
            } else {
                card(l.watchers) { watcherRow($0) }
            }
        }
    }

    private func group<V: View>(_ title: String, add: String? = nil, new: @escaping () -> Void = {}, @ViewBuilder content: () -> V) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                SectionLabel(title)
                Spacer()
                if let add {
                    Button(action: new) { Label(add, systemImage: "plus") }.buttonStyle(GhostButton())
                }
            }
            .frame(minHeight: 30)
            content()
        }
    }

    private func empty(_ text: String) -> some View {
        Text(text)
            .font(.ui(.callout))
            .foregroundStyle(Theme.muted)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
    }

    /// A card of rows separated by rules.
    private func card<T: Identifiable, V: View>(_ items: [T], @ViewBuilder row: @escaping (T) -> V) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { i, item in
                if i > 0 { Rectangle().fill(Theme.rule).frame(height: 1) }
                row(item)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
            }
        }
        .card(padding: 0)
    }

    /// One automation: a lamp, its name and lines, and its buttons: beside it on a wide window, under it on an iPhone.
    private func entry<Lines: View, Actions: View>(lamp: Color, live: Bool = false, name: String, @ViewBuilder lines: () -> Lines, @ViewBuilder actions: () -> Actions) -> some View {
        let layout = compact ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout(alignment: .top, spacing: 8))
        return layout {
            HStack(alignment: .top, spacing: 10) {
                Lamp(color: lamp, live: live).padding(.top, 6)
                VStack(alignment: .leading, spacing: 3) {
                    Text(name).font(.ui(.callout).weight(.semibold)).foregroundStyle(Theme.text).lineLimit(2)
                    lines()
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack(spacing: 2) { actions() }
                .padding(.leading, compact ? 9 : 0)
        }
    }

    private func line(_ text: String) -> some View {
        Text(text).font(.ui(.caption)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
    }

    private func more<Items: View>(_ name: String, @ViewBuilder items: @escaping () -> Items) -> some View {
        GhostMenu(icon: "ellipsis", label: "More actions for \(name)", items: items)
    }

    // MARK: Rows

    private func scheduleRow(_ s: AutoSchedule) -> some View {
        entry(lamp: s.state == "active" ? Theme.ok : Theme.faint, live: AutoText.live(s.runs.first?.status), name: s.name) {
            line(s.line)
            if let what = s.job.what, !what.isEmpty { line(what) }
            runs(s.runs)
        } actions: {
            Button {
                call("schedules/\(s.id)/run") { $0.taskId.map { "Started task #\($0)" } ?? "Started" }
            } label: { Label("Run now", systemImage: "play") }
                .buttonStyle(GhostButton())
            pauseButton(s.paused, "schedules/\(s.id)/pause")
            more(s.name) {
                Button { sheet = .schedule(s) } label: { Label("Edit…", systemImage: "pencil") }
                Button { sheet = .history(kind: "schedule", id: s.id, name: s.name) } label: { Label("History", systemImage: "clock") }
                Divider()
                Button(role: .destructive) { removing = Removal(what: "schedule", name: s.name, path: "schedules/\(s.id)/delete") } label: { Label("Delete…", systemImage: "trash") }
            }
        }
    }

    private func templateRow(_ t: AutoTemplate) -> some View {
        entry(lamp: Theme.faint, name: t.name) {
            line("Template · \(t.steps.count) step\(t.steps.count == 1 ? "" : "s")\(t.blanks.isEmpty ? "" : " · you fill in \(t.blanks.joined(separator: ", "))")")
            line(t.steps.map { AutoText.firstLine($0.prompt ?? "", 50) }.joined(separator: " → "))
        } actions: {
            Button {
                if t.blanks.isEmpty {
                    call("templates/\(t.id)/run", ["values": [String: String]()]) { _ in "Chain started" }
                } else {
                    sheet = .runTemplate(t)
                }
            } label: { Label(t.blanks.isEmpty ? "Run" : "Run…", systemImage: "play") }
                .buttonStyle(GhostButton())
            more(t.name) {
                Button { sheet = .template(t, steps: nil) } label: { Label("Edit…", systemImage: "pencil") }
                Divider()
                Button(role: .destructive) { removing = Removal(what: "chain", name: t.name, path: "templates/\(t.id)/delete") } label: { Label("Delete…", systemImage: "trash") }
            }
        }
    }

    private func chainRow(_ c: AutoChain) -> some View {
        let lamp: Color = c.state == "running" || c.state == "done" ? Theme.ok : c.state == "stopped" ? Theme.warn : Theme.faint
        return entry(lamp: lamp, live: c.state == "running", name: c.name) {
            line("\(c.line) · started \(c.when)\(c.origin.map { " by the schedule \($0.name)" } ?? "")")
            VStack(alignment: .leading, spacing: 3) {
                ForEach(c.steps) { step($0, now: c.open && $0.n - 1 == c.at) }
            }
            .padding(.top, 3)
        } actions: {
            if c.canContinue {
                Button { call("chains/\(c.id)/continue") { _ in "Carrying on" } } label: { Label("Continue from here", systemImage: "play") }
                    .buttonStyle(GhostButton())
            }
            if c.open {
                Button("Stop") { call("chains/\(c.id)/stop") { _ in "Nothing more will follow" } }
                    .buttonStyle(GhostButton())
            }
            more(c.name) {
                Button { sheet = .template(nil, steps: c.steps.map { JobDraft(step: $0) }) } label: { Label("Save as a chain to run again…", systemImage: "doc.on.doc") }
                if c.state != "running" {
                    Divider()
                    Button(role: .destructive) { call("chains/\(c.id)/delete") } label: { Label("Remove from this list", systemImage: "xmark") }
                }
            }
        }
    }

    /// A chain's step: its number and first line, then its task and how that stands.
    @ViewBuilder private func step(_ s: AutoStep, now: Bool) -> some View {
        let gone = s.status == "deleted"
        let state = s.taskId == nil ? (s.state == "dropped" ? "not run" : s.state == "stopped" ? "not started" : "waiting") : AutoText.status(s.status)
        let label = HStack(spacing: 6) {
            Lamp(color: s.taskId == nil || gone ? Theme.faint : AutoText.lamp(s.status), live: !gone && AutoText.live(s.status), size: 6)
            Text("\(s.n). \(AutoText.firstLine(s.prompt))").font(.ui(.caption)).foregroundStyle(now ? Theme.text : Theme.muted).lineLimit(1)
            Text(s.taskId.map { "#\($0) · \(state)" } ?? state).font(.ui(.caption)).foregroundStyle(Theme.faint).lineLimit(1).layoutPriority(1)
        }
        if let id = s.taskId, !gone {
            Button { go(.task(id)) } label: { label.roomToTap() }.buttonStyle(.plain)
        } else {
            label
        }
    }

    private func watcherRow(_ w: AutoWatcher) -> some View {
        let lamp: Color = w.status == "ok" ? Theme.ok : w.status == "failing" ? Theme.warn : w.status == "tripped" ? Theme.bad : Theme.faint
        return entry(lamp: lamp, live: w.state.checking, name: w.name) {
            line(w.line)
            line(w.summary)
            runs(w.runs)
        } actions: {
            Button {
                call("watchers/\(w.id)/check") { $0.asked == "queued" ? "A worker will run it in a few seconds" : "Checked" }
            } label: { Label("Check now", systemImage: "arrow.clockwise") }
                .buttonStyle(GhostButton())
            pauseButton(w.paused, "watchers/\(w.id)/pause")
            more(w.name) {
                Button { sheet = .watcher(w) } label: { Label("Edit…", systemImage: "pencil") }
                Button { sheet = .history(kind: "watcher", id: w.id, name: w.name) } label: { Label("History", systemImage: "clock") }
                Divider()
                Button(role: .destructive) { removing = Removal(what: "watcher", name: w.name, path: "watchers/\(w.id)/delete") } label: { Label("Delete…", systemImage: "trash") }
            }
        }
    }

    @ViewBuilder private func pauseButton(_ paused: Bool, _ path: String) -> some View {
        if paused {
            Button("Resume") { call(path, ["on": false]) }.buttonStyle(GhostButton())
        } else {
            Button { call(path, ["on": true]) } label: { Label("Pause", systemImage: "pause") }.buttonStyle(GhostButton())
        }
    }

    /// The last few runs: each task opens when tapped.
    @ViewBuilder private func runs(_ list: [AutoRun]) -> some View {
        if !list.isEmpty {
            VStack(alignment: .leading, spacing: 3) {
                ForEach(list.prefix(3)) { run($0) }
            }
            .padding(.top, 3)
        }
    }

    @ViewBuilder private func run(_ r: AutoRun) -> some View {
        if let id = r.taskId, r.status != "deleted" {
            Button { go(.task(id)) } label: {
                HStack(spacing: 6) {
                    Lamp(color: AutoText.lamp(r.status), live: AutoText.live(r.status), size: 6)
                    Text("#\(id) \(AutoText.status(r.status)) · \(r.when)").font(.ui(.caption)).foregroundStyle(Theme.muted).lineLimit(1)
                }
                .roomToTap()
            }
            .buttonStyle(.plain)
            .help(r.note)
        } else {
            let chain = r.chainId != nil
            let text: String = r.taskId.map { "#\($0) deleted · \(r.when)" } ?? (chain ? "\(AutoText.status(r.status)) · \(r.when)" : "\(r.when): \(r.note)")
            HStack(alignment: .top, spacing: 6) {
                Lamp(color: chain ? AutoText.lamp(r.status) : Theme.faint, live: chain && AutoText.live(r.status), size: 6).padding(.top, 5)
                Text(text)
                    .font(.ui(.caption))
                    .foregroundStyle(Theme.muted)
                    .lineLimit(2)
            }
        }
    }

    // MARK: Buttons

    /// Send a button's request, say what it did, and show the daemon's reason when it says no.
    private func call(_ path: String, _ body: [String: Any] = [:], done: ((AutoAck) -> String)? = nil) {
        Task {
            do {
                let ack = try await auto.send(store, path, body)
                if let done { note = done(ack) }
                await store.refresh()
            } catch {
                problem = AutoText.sentence(error.localizedDescription)
                await auto.load(store)
            }
        }
    }
}
