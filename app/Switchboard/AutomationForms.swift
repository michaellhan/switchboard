import SwiftUI

// The sheets of the Automations page: a schedule, a chain, a watcher, a chain's blanks, a history, and "Then…"
// on a task. Each sends what the dashboard's forms send (web/automation.js) and shows the daemon's answer when
// it says no.

// MARK: The sheet itself

/// A sheet's frame: a title, the form, and a foot with what went wrong, Cancel and the one ink button.
struct AutoSheetFrame<Content: View>: View {
    @Environment(\.dismiss) private var dismiss
    let title: String
    /// The ink button's word; without one the sheet only closes.
    var ok: String? = nil
    var ready = true
    var act: () async throws -> Void = {}
    @ViewBuilder let content: () -> Content
    @State private var busy = false
    @State private var problem: String?

    var body: some View {
        VStack(spacing: 0) {
            Text(title)
                .font(.ui(.headline))
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 20)
                .padding(.top, 18)
                .padding(.bottom, 12)
            Rectangle().fill(Theme.rule).frame(height: 1)
            ScrollView {
                VStack(alignment: .leading, spacing: 16) { content() }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(20)
            }
            #if os(iOS)
            .scrollDismissesKeyboard(.interactively)
            #endif
            Rectangle().fill(Theme.rule).frame(height: 1)
            HStack(spacing: 10) {
                if let problem {
                    Text(problem).font(.ui(.caption)).foregroundStyle(Theme.bad).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                Button(ok == nil ? "Close" : "Cancel") { dismiss() }
                    .buttonStyle(QuietButton())
                    .keyboardShortcut(.cancelAction)
                if let ok {
                    // ⌘Return, as in the composer: Return alone belongs to the text being typed.
                    Button(busy ? "Saving…" : ok) { run() }
                        .buttonStyle(InkButton())
                        .disabled(!ready || busy)
                        .keyboardShortcut(.return, modifiers: .command)
                }
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
        }
        .background(Theme.bg)
        .tint(Theme.text)
        #if os(macOS)
        .frame(width: 580)
        .frame(minHeight: 360, idealHeight: 620, maxHeight: 700)
        #else
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        #endif
    }

    private func run() {
        busy = true
        problem = nil
        Task {
            defer { busy = false }
            do {
                try await act()
                dismiss()
            } catch {
                problem = AutoText.sentence(error.localizedDescription)
            }
        }
    }
}

/// A labelled part of a form.
struct AutoGroup<Content: View>: View {
    let title: String
    @ViewBuilder let content: () -> Content

    init(_ title: String, @ViewBuilder content: @escaping () -> Content) {
        self.title = title
        self.content = content
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel(title)
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

extension View {
    /// A form's text field, as in Settings.
    func autoField() -> some View {
        self.textFieldStyle(.plain)
            .padding(.horizontal, 10)
            .padding(.vertical, 9)
            .background(Theme.inset, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Theme.rule))
    }

    /// The small print under a part of a form.
    func autoHint() -> some View {
        self.font(.ui(.caption)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
    }
}

/// A short field for a number inside a sentence: "every [5] minutes".
struct NumField: View {
    @Binding var text: String
    let label: String
    var width: CGFloat = 40

    var body: some View {
        TextField("", text: $text)
            .multilineTextAlignment(.center)
            .font(.ui(.callout).monospacedDigit())
            #if os(iOS)
            .keyboardType(.numberPad)
            #endif
            .frame(width: width)
            .autoField()
            .accessibilityLabel(label)
    }
}

/// A word in a sentence that has fields in it.
@MainActor private func word(_ s: String) -> some View {
    Text(s).font(.ui(.callout)).foregroundStyle(Theme.text)
}

private struct PausedToggle: View {
    @Binding var on: Bool
    let note: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Toggle(isOn: $on) { Text("Paused").font(.ui(.callout)) }
                .tint(Theme.text)
                #if os(macOS)
                .toggleStyle(.switch)
                .controlSize(.small)
                #endif
            Text(note).autoHint()
        }
    }
}

// MARK: A request and its choices

/// A request being written: the prompt and the composer's choices.
struct JobDraft: Equatable {
    var prompt = ""
    /// "" = Auto, "none" = no repo, "same" = the project of the task before (only for "Then…"), or a project.
    var repo = ""
    var cls = ""
    var vendor = ""
    var model = ""
    var mode = "smart"

    init() {}

    init(_ j: AutoJob?) {
        prompt = j?.prompt ?? ""
        repo = j?.repo ?? ""
        cls = j?.cls ?? ""
        vendor = j?.vendor ?? ""
        model = j?.model ?? ""
        mode = Modes.asked(j?.mode)
    }

    init(step s: AutoStep) {
        prompt = s.prompt
        repo = s.repo ?? ""
        cls = s.cls ?? ""
        vendor = s.vendor ?? ""
        model = s.model ?? ""
        mode = Modes.asked(s.mode)
    }

    var body: [String: Any] {
        ["prompt": prompt, "repo": repo, "class": cls, "vendor": vendor, "model": model, "mode": mode]
    }

    var written: Bool { !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}

/// The prompt box and its chips: project, kind, who runs it, mode. The same choices as a new task's.
struct JobEditor: View {
    @EnvironmentObject var store: Store
    @Binding var job: JobDraft
    let placeholder: String
    /// Offer "Same project" (the task before it).
    var same = false

    private var extra: ExtraSource? { store.state?.extra?[job.vendor] }
    private var extras: [(id: String, source: ExtraSource)] {
        (store.state?.extra ?? [:]).filter { !$0.value.models.isEmpty || $0.key == job.vendor }.sorted { $0.key < $1.key }.map { ($0.key, $0.value) }
    }
    private var repos: [String] {
        let known = store.tasks?.repos ?? []
        return ["", "none", "same"].contains(job.repo) || known.contains(job.repo) ? known : known + [job.repo]
    }
    private var kinds: [String] {
        let known = (store.state?.routes ?? [:]).keys.sorted()
        return job.cls.isEmpty || known.contains(job.cls) ? known : known + [job.cls]
    }
    private var models: [String] {
        let known = extra?.ordered ?? []
        return job.model.isEmpty || known.contains(job.model) ? known : known + [job.model]
    }
    private var repoLabel: String {
        switch job.repo {
        case "": "Auto project"
        case "none": "No repo"
        case "same": "Same project"
        default: job.repo.hasPrefix("folder:") ? "All of \(job.repo.dropFirst(7))" : job.repo
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            TextField(placeholder, text: $job.prompt, axis: .vertical)
                .lineLimit(3...10)
                .font(.ui(.callout))
                .autoField()
                .newlineKeys()
                .accessibilityLabel(placeholder)
            Flow(spacing: 2, lineSpacing: 2) {
                ChipMenu(icon: job.repo == "none" ? "bubble.left" : "folder", text: repoLabel, selection: $job.repo) {
                    if same { Text("Same project").tag("same") }
                    Text("Auto project").tag("")
                    Text("No repo").tag("none")
                    Divider()
                    ForEach(Array(Set(repos.filter { $0.contains("/") && !$0.hasPrefix("archive/") && !$0.hasPrefix("folder:") }.compactMap { $0.split(separator: "/").first.map(String.init) })).sorted(), id: \.self) { Text("All of \($0)").tag("folder:\($0)") }
                    Divider()
                    ForEach(repos.filter { !$0.hasPrefix("folder:") }, id: \.self) { Text($0).tag($0) }
                }
                ChipMenu(icon: "square.grid.2x2", text: job.cls.isEmpty ? "Auto kind" : job.cls.replacingOccurrences(of: "_", with: " "), selection: $job.cls) {
                    Text("Auto kind").tag("")
                    ForEach(kinds, id: \.self) { Text($0.replacingOccurrences(of: "_", with: " ")).tag($0) }
                }
                ChipMenu(icon: "arrow.triangle.branch", text: job.vendor.isEmpty ? "Auto by quota" : Names.vendor(job.vendor, store.state), selection: $job.vendor) {
                    Text("Auto by quota").tag("")
                    ForEach(["claude", "codex", "agy"], id: \.self) { Text(Names.vendors[$0] ?? $0).tag($0) }
                    ForEach(extras, id: \.id) { Text($0.source.name).tag($0.id) }
                }
                if extra != nil {
                    ChipMenu(icon: "cpu", text: job.model.isEmpty ? "Choose model" : job.model, selection: $job.model) {
                        ForEach(models, id: \.self) { Text($0).tag($0) }
                    }
                }
                ChipMenu(icon: Modes.icon[job.mode] ?? "hand.raised", text: Modes.askedLabel(job.mode), tint: job.mode == "bypass" ? Theme.warn : Theme.text, selection: $job.mode) {
                    ForEach(Modes.asked, id: \.self) { Text(Modes.askedLabel($0)).tag($0) }
                }
                .help("How much it may do without asking")
            }
        }
        // An extra source (OpenRouter, a local model) needs its model picked too; the three plans pick their own.
        .onChange(of: job.vendor) {
            if let e = extra {
                if !e.models.contains(job.model) { job.model = e.ordered.first ?? "" }
            } else {
                job.model = ""
            }
        }
    }
}

/// The blanks of a chain template, one field each.
private struct BlankFields: View {
    let names: [String]
    @Binding var values: [String: String]

    var body: some View {
        ForEach(names, id: \.self) { name in
            VStack(alignment: .leading, spacing: 6) {
                SectionLabel(name)
                TextField(name, text: Binding(get: { values[name] ?? "" }, set: { values[name] = $0 }), axis: .vertical)
                    .lineLimit(1...4)
                    .font(.ui(.callout))
                    .autoField()
                    .newlineKeys()
                    .accessibilityLabel(name)
            }
        }
    }
}

// MARK: The daemon's clock

/// Times of day and dates in the daemon Mac's time zone, which is where schedules live.
@MainActor
enum AutoClock {
    static var zone: TimeZone { TimeZone(identifier: Automations.shared.list?.tz ?? "") ?? .current }
    static var calendar: Calendar {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = zone
        return c
    }
    /// Monday first, with the numbers the daemon uses (0 = Sunday).
    static let week: [(n: Int, name: String)] = [(1, "Mon"), (2, "Tue"), (3, "Wed"), (4, "Thu"), (5, "Fri"), (6, "Sat"), (0, "Sun")]

    /// "09:00" as a moment a time picker can hold: that time on a winter day with no clock change near it.
    static func time(_ hhmm: String?) -> Date {
        let parts = (hhmm ?? "09:00").split(separator: ":").compactMap { Int($0) }
        let (h, m) = parts.count == 2 ? (parts[0], parts[1]) : (9, 0)
        return calendar.date(from: DateComponents(year: 2001, month: 1, day: 15, hour: h, minute: m)) ?? Date()
    }

    static func hhmm(_ d: Date) -> String {
        let c = calendar.dateComponents([.hour, .minute], from: d)
        return String(format: "%02d:%02d", c.hour ?? 9, c.minute ?? 0)
    }

    /// "2026-12-24T09:30" on the daemon's clock, and back.
    static func date(_ at: String?) -> Date? {
        guard let at else { return nil }
        let n = at.split(whereSeparator: { "-T:".contains($0) }).compactMap { Int($0) }
        guard n.count == 5 else { return nil }
        return calendar.date(from: DateComponents(year: n[0], month: n[1], day: n[2], hour: n[3], minute: n[4]))
    }

    static func at(_ d: Date) -> String {
        let c = calendar.dateComponents([.year, .month, .day, .hour, .minute], from: d)
        return String(format: "%04d-%02d-%02dT%02d:%02d", c.year ?? 2000, c.month ?? 1, c.day ?? 1, c.hour ?? 0, c.minute ?? 0)
    }
}

// MARK: A schedule

struct ScheduleForm: View {
    @EnvironmentObject var store: Store
    @ObservedObject private var auto = Automations.shared
    let editing: AutoSchedule?
    @State private var name: String
    /// daily, weekly, monthly, every or once.
    @State private var type: String
    @State private var n: String
    @State private var unit: String
    @State private var day: String
    @State private var time: Date
    @State private var at: Date
    @State private var days: Set<Int>
    /// "" = a request; otherwise the id of the chain template it runs.
    @State private var what: String
    @State private var values: [String: String]
    @State private var job: JobDraft
    @State private var paused: Bool

    init(editing s: AutoSchedule?) {
        editing = s
        let spec = s?.spec
        _name = State(initialValue: s?.name ?? "")
        _type = State(initialValue: spec?.type ?? "daily")
        _n = State(initialValue: String(spec?.n ?? 2))
        _unit = State(initialValue: spec?.unit == "minutes" ? "minutes" : "hours")
        _day = State(initialValue: String(spec?.day ?? 1))
        _time = State(initialValue: AutoClock.time(spec?.time))
        // A one-off starts an hour from now.
        _at = State(initialValue: AutoClock.date(spec?.at) ?? Date().addingTimeInterval(3600))
        _days = State(initialValue: Set(spec?.days ?? [1, 2, 3, 4, 5]))
        _what = State(initialValue: s?.job.template.map { String($0) } ?? "")
        _values = State(initialValue: s?.job.values ?? [:])
        _job = State(initialValue: s?.job.template == nil ? JobDraft(s?.job) : JobDraft())
        _paused = State(initialValue: s?.paused ?? false)
    }

    private var templates: [AutoTemplate] { auto.list?.templates ?? [] }
    private var template: AutoTemplate? { templates.first { String($0.id) == what } }
    private var typeLabel: String {
        switch type {
        case "weekly": "On chosen days of the week"
        case "monthly": "Every month"
        case "every": "Every few minutes or hours"
        case "once": "Once"
        default: "Every day"
        }
    }

    var body: some View {
        AutoSheetFrame(title: editing == nil ? "New schedule" : "Edit schedule", ok: editing == nil ? "Create schedule" : "Save", act: save) {
            AutoGroup("Name") {
                TextField("Nightly cleanup", text: $name).font(.ui(.callout)).autoField()
            }
            AutoGroup("When") {
                Flow(spacing: 8, lineSpacing: 8) {
                    ChipMenu(icon: "calendar", text: typeLabel, selection: $type) {
                        Text("Every day").tag("daily")
                        Text("On chosen days of the week").tag("weekly")
                        Text("Every month").tag("monthly")
                        Text("Every few minutes or hours").tag("every")
                        Text("Once").tag("once")
                    }
                    if type == "every" {
                        word("every")
                        NumField(text: $n, label: "How many")
                        ChipMenu(icon: "clock", text: unit, selection: $unit) {
                            Text("hours").tag("hours")
                            Text("minutes").tag("minutes")
                        }
                    }
                    if type == "monthly" {
                        word("on day")
                        NumField(text: $day, label: "Day of the month")
                    }
                    if ["daily", "weekly", "monthly"].contains(type) {
                        word("at")
                        DatePicker("Time of day", selection: $time, displayedComponents: .hourAndMinute)
                            .labelsHidden()
                            .fixedSize()
                    }
                    if type == "once" {
                        DatePicker("Date and time", selection: $at, displayedComponents: [.date, .hourAndMinute])
                            .labelsHidden()
                            .fixedSize()
                    }
                }
                .environment(\.calendar, AutoClock.calendar)
                .environment(\.timeZone, AutoClock.zone)
                if type == "weekly" {
                    Flow(spacing: 2, lineSpacing: 2) {
                        ForEach(AutoClock.week, id: \.n) { d in
                            Button(d.name) {
                                if days.contains(d.n) { days.remove(d.n) } else { days.insert(d.n) }
                            }
                            .buttonStyle(GhostButton(on: days.contains(d.n)))
                            .accessibilityAddTraits(days.contains(d.n) ? .isSelected : [])
                        }
                    }
                }
                Text("Times are the switchboard Mac's\(auto.list.map { ": \($0.tzLabel)" } ?? ""). If switchboard is off when a run is due, it runs once when it is back, if that is within \(Int(auto.list?.graceHours ?? 6)) hours. A run is skipped while the one before it is still going.")
                    .autoHint()
            }
            AutoGroup("What it runs") {
                if !templates.isEmpty {
                    ChipMenu(icon: template == nil ? "text.bubble" : "arrow.turn.down.right", text: template.map { "The chain: \($0.name)" } ?? "A request", selection: $what) {
                        Text("A request").tag("")
                        ForEach(templates) { Text("The chain: \($0.name)").tag(String($0.id)) }
                    }
                }
                if let t = template {
                    if t.blanks.isEmpty {
                        Text("This chain has no blanks to fill in.").autoHint()
                    } else {
                        BlankFields(names: t.blanks, values: $values)
                    }
                } else {
                    JobEditor(job: $job, placeholder: "What should get done each time?")
                }
            }
            PausedToggle(on: $paused, note: "A paused schedule keeps its times and runs nothing.")
        }
    }

    private func save() async throws {
        var spec: [String: Any] = ["type": type]
        switch type {
        case "every":
            spec["n"] = Int(n.trimmingCharacters(in: .whitespaces)) ?? 0
            spec["unit"] = unit
        case "weekly":
            spec["days"] = days.sorted()
            spec["time"] = AutoClock.hhmm(time)
        case "monthly":
            spec["day"] = Int(day.trimmingCharacters(in: .whitespaces)) ?? 0
            spec["time"] = AutoClock.hhmm(time)
        case "once":
            spec["at"] = AutoClock.at(at)
        default:
            spec["time"] = AutoClock.hhmm(time)
        }
        var body: [String: Any] = ["name": name, "spec": spec, "paused": paused]
        if let t = template {
            body["job"] = ["template": t.id, "values": values] as [String: Any]
        } else {
            body["job"] = job.body
        }
        try await auto.send(store, editing.map { "schedules/\($0.id)" } ?? "schedules", body)
    }
}

// MARK: A chain

private struct StepDraft: Identifiable {
    let id = UUID()
    var job = JobDraft()
}

/// A chain's steps, kept as a template to run again.
struct TemplateForm: View {
    @EnvironmentObject var store: Store
    @ObservedObject private var auto = Automations.shared
    let editing: AutoTemplate?
    @State private var name: String
    @State private var steps: [StepDraft]

    /// `from`: the steps of a chain that ran, to keep as a template.
    init(editing t: AutoTemplate?, from: [JobDraft]? = nil) {
        editing = t
        _name = State(initialValue: t?.name ?? "")
        let jobs = t?.steps.map { JobDraft($0) } ?? from ?? [JobDraft(), JobDraft()]
        _steps = State(initialValue: jobs.map { StepDraft(job: $0) })
    }

    var body: some View {
        AutoSheetFrame(title: editing == nil ? "New chain" : "Edit chain", ok: editing == nil ? "Save chain" : "Save", act: save) {
            AutoGroup("Name") {
                TextField("Fix, then write it up", text: $name).font(.ui(.callout)).autoField()
            }
            Text("Each step starts when the one before it ends well, and stops the chain if it fails. Write {{previous}} where the result of the step before should go (it is added at the end otherwise), and {{any name}} for a blank you fill in each time you run it.")
                .autoHint()
            ForEach(Array(steps.enumerated()), id: \.element.id) { i, s in
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 2) {
                        Text("Step \(i + 1)").font(.ui(.callout).weight(.semibold))
                        Spacer()
                        if i > 0 {
                            Button("Move up") { move(s.id) }.buttonStyle(GhostButton())
                        }
                        if steps.count > 1 {
                            Button("Remove") { steps.removeAll { $0.id == s.id } }.buttonStyle(GhostButton())
                        }
                    }
                    JobEditor(job: job(s.id), placeholder: "What should this step do?")
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .card(padding: 12)
            }
            if steps.count < 12 {
                Button { steps.append(StepDraft()) } label: { Label("Add a step", systemImage: "plus") }
                    .buttonStyle(GhostButton())
            }
        }
    }

    /// A step's request by its id, so that removing a step never leaves a binding pointing past the end.
    private func job(_ id: UUID) -> Binding<JobDraft> {
        Binding(get: { steps.first { $0.id == id }?.job ?? JobDraft() },
                set: { new in if let i = steps.firstIndex(where: { $0.id == id }) { steps[i].job = new } })
    }

    private func move(_ id: UUID) {
        guard let i = steps.firstIndex(where: { $0.id == id }), i > 0 else { return }
        steps.swapAt(i, i - 1)
    }

    private func save() async throws {
        let body: [String: Any] = ["name": name, "steps": steps.map { $0.job.body }]
        try await auto.send(store, editing.map { "templates/\($0.id)" } ?? "templates", body)
    }
}

/// Fill in a template's blanks and run it.
struct RunTemplateForm: View {
    @EnvironmentObject var store: Store
    let template: AutoTemplate
    @State private var values: [String: String] = [:]

    var body: some View {
        AutoSheetFrame(title: "Run \(template.name)", ok: "Run chain", act: run) {
            Text("Fill in the blanks for this run.").autoHint()
            BlankFields(names: template.blanks, values: $values)
        }
        #if os(macOS)
        .frame(height: 380)
        #endif
    }

    private func run() async throws {
        try await Automations.shared.send(store, "templates/\(template.id)/run", ["values": values])
        await store.refresh()
    }
}

// MARK: A watcher

struct WatcherForm: View {
    @EnvironmentObject var store: Store
    let editing: AutoWatcher?
    @State private var name: String
    /// url or command.
    @State private var kind: String
    @State private var url: String
    @State private var urlEvery: String
    @State private var urlFails: String
    /// "500": a server error or no answer; "400": any error or no answer.
    @State private var failFrom: String
    @State private var timeoutSec: String
    @State private var contains: String
    @State private var repo: String
    @State private var host: String
    @State private var command: String
    @State private var cmdEvery: String
    @State private var timeoutMin: String
    @State private var job: JobDraft
    @State private var dailyCap: String
    @State private var cooldownMin: String
    @State private var paused: Bool

    init(editing w: AutoWatcher?) {
        editing = w
        let isUrl = w?.kind != "command", isCmd = w?.kind == "command"
        _name = State(initialValue: w?.name ?? "")
        _kind = State(initialValue: isCmd ? "command" : "url")
        _url = State(initialValue: w?.url ?? "")
        _urlEvery = State(initialValue: String(isUrl ? w?.everyMin ?? 5 : 5))
        _urlFails = State(initialValue: String(isUrl ? w?.failures ?? 3 : 3))
        _failFrom = State(initialValue: w?.failFrom == 400 ? "400" : "500")
        _timeoutSec = State(initialValue: String(w?.timeoutSec ?? 15))
        _contains = State(initialValue: w?.contains ?? "")
        _repo = State(initialValue: w?.repo ?? "")
        _host = State(initialValue: w?.host ?? "")
        _command = State(initialValue: w?.command ?? "")
        _cmdEvery = State(initialValue: String(isCmd ? w?.everyMin ?? 30 : 30))
        _timeoutMin = State(initialValue: String(w?.timeoutMin ?? 10))
        _job = State(initialValue: JobDraft(w?.job))
        _dailyCap = State(initialValue: String(w?.dailyCap ?? 3))
        _cooldownMin = State(initialValue: String(w?.cooldownMin ?? 60))
        _paused = State(initialValue: w?.paused ?? false)
    }

    private var repos: [String] {
        let known = store.tasks?.repos ?? []
        return repo.isEmpty || known.contains(repo) ? known : known + [repo]
    }
    private var hosts: [String] {
        let known = (store.tasks?.workers ?? []).map(\.host).filter { !$0.isEmpty }
        return host.isEmpty || known.contains(host) ? known : known + [host]
    }

    var body: some View {
        AutoSheetFrame(title: editing == nil ? "New watcher" : "Edit watcher", ok: editing == nil ? "Create watcher" : "Save", act: save) {
            AutoGroup("Name") {
                TextField("Website is up", text: $name).font(.ui(.callout)).autoField()
            }
            AutoGroup("What it checks") {
                ChipMenu(icon: kind == "url" ? "globe" : "terminal", text: kind == "url" ? "A web address" : "A command in a project", selection: $kind) {
                    Text("A web address").tag("url")
                    Text("A command in a project").tag("command")
                }
                if kind == "url" { urlFields } else { commandFields }
            }
            AutoGroup("The fix task it starts") {
                JobEditor(job: $job, placeholder: "The site is down. Find out why and fix it.")
                Text("What the check found is put where you write {{evidence}}, or added at the end. One task per outage: it stays quiet until the check passes again.")
                    .autoHint()
                Flow(spacing: 8, lineSpacing: 8) {
                    word("At most")
                    NumField(text: $dailyCap, label: "Fix tasks a day")
                    word("fix tasks a day,")
                    word("at least")
                    NumField(text: $cooldownMin, label: "Minutes between fix tasks", width: 48)
                    word("minutes apart")
                }
            }
            PausedToggle(on: $paused, note: "A paused watcher checks nothing and starts nothing.")
        }
    }

    @ViewBuilder private var urlFields: some View {
        TextField("https://example.com/", text: $url)
            .font(.ui(.callout))
            .autocorrectionDisabled()
            #if os(iOS)
            .textInputAutocapitalization(.never)
            .keyboardType(.URL)
            #endif
            .autoField()
            .accessibilityLabel("Address")
        Flow(spacing: 8, lineSpacing: 8) {
            word("every")
            NumField(text: $urlEvery, label: "Minutes between checks")
            word("minutes, and act after")
            NumField(text: $urlFails, label: "Failed checks in a row")
            word("failed checks in a row")
        }
        Flow(spacing: 8, lineSpacing: 8) {
            word("It is down when it gives")
            ChipMenu(icon: "exclamationmark.triangle", text: failFrom == "400" ? "any error or no answer" : "a server error or no answer", selection: $failFrom) {
                Text("a server error or no answer").tag("500")
                Text("any error or no answer").tag("400")
            }
            word("within")
            NumField(text: $timeoutSec, label: "Seconds to wait")
            word("seconds")
        }
        VStack(alignment: .leading, spacing: 6) {
            word("or when the page doesn't contain")
            TextField("(optional) some text", text: $contains)
                .font(.ui(.callout))
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
                .autoField()
                .accessibilityLabel("Text the page must contain")
        }
    }

    @ViewBuilder private var commandFields: some View {
        Flow(spacing: 8, lineSpacing: 8) {
            word("In")
            ChipMenu(icon: "folder", text: repo.isEmpty ? "Pick a project" : repo, selection: $repo) {
                ForEach(repos, id: \.self) { Text($0).tag($0) }
            }
            word("on")
            ChipMenu(icon: "desktopcomputer", text: host.isEmpty ? "any Mac that has it" : host, selection: $host) {
                Text("any Mac that has it").tag("")
                ForEach(hosts, id: \.self) { Text($0).tag($0) }
            }
        }
        TextField("Leave empty to run the project's tests", text: $command)
            .font(.ui(.callout).monospaced())
            .autocorrectionDisabled()
            #if os(iOS)
            .textInputAutocapitalization(.never)
            #endif
            .autoField()
            .accessibilityLabel("Command")
        Flow(spacing: 8, lineSpacing: 8) {
            word("every")
            NumField(text: $cmdEvery, label: "Minutes between checks", width: 48)
            word("minutes (10 at least),")
            word("stopped after")
            NumField(text: $timeoutMin, label: "Minutes before it is stopped")
            word("minutes")
        }
        Text("A worker runs it in the project's folder at low priority, never while a task is at work in that project. It is broken when the command fails.")
            .autoHint()
    }

    private func save() async throws {
        let num = { (s: String) in s.trimmingCharacters(in: .whitespaces) }
        var body: [String: Any] = ["name": name, "kind": kind, "job": job.body, "cooldownMin": num(cooldownMin), "dailyCap": num(dailyCap), "paused": paused]
        if kind == "url" {
            body["url"] = url
            body["everyMin"] = num(urlEvery)
            body["failures"] = num(urlFails)
            body["failFrom"] = failFrom == "400" ? 400 : 500
            body["timeoutSec"] = num(timeoutSec)
            body["contains"] = contains
        } else {
            body["repo"] = repo
            body["host"] = host
            body["command"] = command
            body["everyMin"] = num(cmdEvery)
            body["timeoutMin"] = num(timeoutMin)
        }
        try await Automations.shared.send(store, editing.map { "watchers/\($0.id)" } ?? "watchers", body)
    }
}

// MARK: History

/// The last runs of a schedule, or what a watcher has seen and started.
struct HistorySheet: View {
    @EnvironmentObject var store: Store
    @Environment(\.dismiss) private var dismiss
    /// schedule or watcher.
    let kind: String
    let id: Int
    let name: String
    let open: (Int) -> Void
    @State private var runs: [AutoRun]?
    @State private var problem: String?

    var body: some View {
        AutoSheetFrame(title: "\(name): history") {
            if let runs {
                if runs.isEmpty {
                    Text("Nothing has run yet.").font(.ui(.callout)).foregroundStyle(Theme.muted)
                } else {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(runs.enumerated()), id: \.element.id) { i, r in
                            if i > 0 { Rectangle().fill(Theme.rule).frame(height: 1) }
                            row(r).padding(.horizontal, 14).padding(.vertical, 10)
                        }
                    }
                    .card(padding: 0)
                }
            } else if let problem {
                Text(problem).font(.ui(.callout)).foregroundStyle(Theme.bad)
            } else {
                ProgressView()
            }
        }
        .task {
            do {
                let got: AutoHistory = try await store.request("/api/automations/\(kind)s/\(id)/history")
                runs = got.runs
            } catch {
                problem = AutoText.sentence(error.localizedDescription)
            }
        }
    }

    @ViewBuilder private func row(_ r: AutoRun) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(r.when).font(.ui(.caption).monospacedDigit()).foregroundStyle(Theme.muted)
            if let task = r.taskId {
                if r.status == "deleted" {
                    Text("Task #\(task) (deleted)").font(.ui(.callout)).foregroundStyle(Theme.muted)
                } else {
                    Button {
                        dismiss()
                        open(task)
                    } label: {
                        HStack(spacing: 7) {
                            Lamp(color: AutoText.lamp(r.status), live: AutoText.live(r.status))
                            Text("#\(task) \(AutoText.status(r.status))").font(.ui(.callout).weight(.medium)).foregroundStyle(Theme.text)
                            Text(AutoText.firstLine(r.title ?? "", 70)).font(.ui(.callout)).foregroundStyle(Theme.muted).lineLimit(1)
                        }
                        .roomToTap()
                    }
                    .buttonStyle(.plain)
                }
            } else if r.chainId != nil {
                Text("\(AutoText.status(r.status)): \(r.title ?? "")").font(.ui(.callout)).foregroundStyle(Theme.text).lineLimit(2)
            }
            if !r.note.isEmpty {
                Text(r.note).font(.ui(.caption)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: Then…

/// "Then…" on a task: the request that runs when it finishes, with its result.
struct ThenSheet: View {
    @EnvironmentObject var store: Store
    let task: TaskItem
    @State private var job: JobDraft

    init(task: TaskItem) {
        self.task = task
        var j = JobDraft()
        j.repo = "same"
        j.mode = Modes.asked(task.modeAuto ? "smart" : task.mode)
        _job = State(initialValue: j)
    }

    var body: some View {
        let title = "\u{201C}\(AutoText.firstLine(task.title, 60))\u{201D}"
        AutoSheetFrame(title: "After #\(task.id), then…", ok: task.isLive ? "Run it after" : "Run it now", ready: job.written, act: send) {
            Text(task.isLive
                ? "Runs when \(title) finishes, with its result. If that task fails or is stopped, this waits for you."
                : "\(title) has finished, so this starts now, with its result.")
                .autoHint()
            JobEditor(job: $job, placeholder: "Now write the tests for it…", same: true)
            Text("The result is put where you write {{previous}}, or added at the end.").autoHint()
        }
        #if os(macOS)
        .frame(height: 400)
        #endif
    }

    private func send() async throws {
        var body = job.body
        body["taskId"] = task.id
        try await Automations.shared.send(store, "chains/then", body)
        await store.refresh()
    }
}
