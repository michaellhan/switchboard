import Charts
import SwiftUI

/// What the tasks added up to over the last 7, 30 or 90 days: how many, how long, what they cost, per agent and
/// per project, and which agent does best at which kind of task.
struct UsageView: View {
    @EnvironmentObject var store: Store
    @Environment(\.horizontalSizeClass) private var width
    @AppStorage("usage.days") private var days = 30
    @AppStorage("usage.by") private var by = "tasks"
    @State private var data: UsageResp?
    @State private var problem: String?

    private var compact: Bool { width == .compact }
    private let cards = [GridItem(.adaptive(minimum: 128), spacing: 12, alignment: .top)]
    private static let stats = ["Tasks", "Finished well", "Typical time", "Agent time", "Tokens", "Paid"]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: compact ? 18 : 24) {
                if compact {
                    switches
                } else {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 12) { title; Spacer(minLength: 12); switches }
                        VStack(alignment: .leading, spacing: 12) { title; switches }
                    }
                }
                if let u = data, u.days == days {
                    if u.totals.tasks == 0, u.vendors.isEmpty { empty(u) } else { filled(u) }
                } else if let problem {
                    Text(problem).font(.ui(.callout)).foregroundStyle(Theme.bad)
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
        .refreshable { await load() }
        .navigationTitle("Usage")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.large)
        #endif
        .task(id: days) { await load() }
    }

    private var title: some View { Text("Usage").font(.ui(.title2).weight(.semibold)) }

    private var switches: some View {
        HStack(spacing: 10) {
            Picker("Chart shows", selection: $by) {
                Text("Tasks").tag("tasks")
                Text("Time").tag("time")
            }
            Picker("Time range", selection: $days) {
                ForEach([7, 30, 90], id: \.self) { Text("\($0) days").tag($0) }
            }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .fixedSize()
    }

    private func load() async {
        do {
            data = try await store.usage(days: days)
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
    }

    private func empty(_ u: UsageResp) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Nothing to show yet").font(.ui(.callout).weight(.semibold))
            Text("No tasks in the last \(u.days) days. Once some have run, this page shows how many there were, how long they took, what they cost, and which agent does best at what.")
                .font(.ui(.callout))
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
    }

    @ViewBuilder private func filled(_ u: UsageResp) -> some View {
        let t = u.totals
        LazyVGrid(columns: cards, alignment: .leading, spacing: 12) {
            total("\(t.tasks)", t.tasks == 1 ? "task" : "tasks")
            total(Self.pct(t.rate), "finished well" + (t.ok + t.bad > 0 ? " (\(t.ok) of \(t.ok + t.bad))" : ""))
            total(Self.took(t.medianSecs), "typical time to finish")
            total(When.short(t.secs), "agent time")
            total(Usage.count(t.tokens), "tokens")
            total(t.usd >= 0.005 ? String(format: "$%.2f", t.usd) : "$0", "paid")
        }

        section(by == "time" ? "Agent time a day" : "Tasks a day") {
            UsageChart(days: u.daily, time: by == "time") { name($0, u) }
        }

        if !u.vendors.isEmpty {
            section("By agent") {
                StatTable(first: "Agent", columns: Self.stats, rows: agentRows(u))
                fine(counted(u))
            }
        }

        if !u.projects.isEmpty {
            section("By project") {
                StatTable(first: "Project", columns: Self.stats, rows: projectRows(u))
            }
        }

        let columns = bestColumns(u)
        if !u.best.isEmpty, !columns.isEmpty {
            section("Who is best at what") {
                if !u.takeaways.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(u.takeaways) { x in
                            HStack(alignment: .top, spacing: 8) {
                                Circle().fill(Theme.muted).frame(width: 5, height: 5).padding(.top, 7)
                                Text(x.text).font(.ui(.callout)).fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    .padding(.bottom, 2)
                }
                StatTable(first: "Kind of task", columns: columns.map { $0.name ?? $0.id }, rows: bestRows(u, columns), lines: true)
                fine(u.takeaways.isEmpty
                    ? "Each cell: how often that agent's tasks of this kind finished well, out of how many, and the typical time. A comparison is written out only when two agents have each done at least 8 tasks of a kind and the gap between them is wide."
                    : "Each cell: how often that agent's tasks of this kind finished well, out of how many, and the typical time.")
            }
        }
    }

    private func agentRows(_ u: UsageResp) -> [StatRow] {
        var rows: [StatRow] = u.vendors.map { v in
            let reviews = v.reviews ?? 0
            let note: String? = reviews > 0 ? "+ \(reviews) review\(reviews == 1 ? "" : "s")" : nil
            return StatRow(id: v.id, lamp: Self.colour(v.vendor ?? ""), title: v.name ?? v.id, note: note, cells: cells(v))
        }
        let tokens = u.unsplit.tokensIn + u.unsplit.tokensOut
        if u.unsplit.secs >= 1 || tokens > 0 {
            let time = u.unsplit.secs >= 1 ? When.short(u.unsplit.secs) : "–"
            rows.append(StatRow(id: " unsplit", lamp: Theme.faint, title: "Not split by agent", cells: ["", "", "", time, Usage.count(tokens), ""]))
        }
        return rows
    }

    private func counted(_ u: UsageResp) -> String {
        let start: String
        if let since = u.since {
            start = "Time and tokens are counted per agent since \(Self.date(since)). Before that a task kept one total for everyone who worked on it, shown as not split."
        } else {
            start = "Time and tokens per agent start being counted with the next task. Until now a task kept one total for everyone who worked on it, shown as not split."
        }
        return start + " Finished well means merged, deployed or answered; held, failed, cancelled and failed deploys count against. Open PRs and unfinished tasks are left out."
    }

    private func projectRows(_ u: UsageResp) -> [StatRow] {
        u.projects.map { p in
            let repo = p.repo ?? ""
            let route: Route? = repo.isEmpty ? nil : .insight(.memory(repo))
            return StatRow(id: repo, title: repo.isEmpty ? "No project" : repo, cells: cells(p), route: route)
        }
    }

    /// The agents that have a number for at least one kind of task.
    private func bestColumns(_ u: UsageResp) -> [UsageSums] {
        u.vendors.filter { v in u.best.contains { b in b.rows.contains { $0.vendor == v.vendor } } }
    }

    private func bestRows(_ u: UsageResp, _ columns: [UsageSums]) -> [StatRow] {
        u.best.map { b in
            let found: [UsageBest.Row?] = columns.map { v in b.rows.first { $0.vendor == v.vendor } }
            let cells: [String] = found.map { r in r.map(Self.cell) ?? "–" }
            let faint: [Bool] = found.map { r in r?.thin ?? true }
            return StatRow(id: b.kind, title: b.name, cells: cells, faint: faint)
        }
    }

    private func total(_ value: String, _ label: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(value).font(.ui(22, weight: .semibold)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.7)
            Text(label).font(.ui(.caption)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(padding: 12)
        .accessibilityElement(children: .combine)
    }

    private func section<V: View>(_ title: String, @ViewBuilder content: () -> V) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel(title)
            content()
        }
    }

    private func fine(_ text: String) -> some View {
        Text(text).font(.ui(.caption)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true).padding(.horizontal, 2)
    }

    private func cells(_ s: UsageSums) -> [String] {
        [
            "\(s.tasks)",
            Self.pct(s.rate) + (s.vendor != nil && s.ok + s.bad > 0 ? " (\(s.ok) of \(s.ok + s.bad))" : ""),
            Self.took(s.medianSecs),
            s.secs >= 1 ? When.short(s.secs) : "–",
            s.tokens > 0 ? Usage.count(s.tokens) : "–",
            s.usd >= 0.005 ? String(format: "$%.2f", s.usd) : "–",
        ]
    }

    /// A chart series as people say it.
    private func name(_ key: String, _ u: UsageResp) -> String {
        switch key {
        case "unsplit": "Not split by agent"
        case "none": "Not picked up"
        default: u.vendors.first { $0.vendor == key }?.name ?? Names.vendor(key, store.state)
        }
    }

    private static func cell(_ r: UsageBest.Row) -> String {
        var s = "\(pct(r.rate)) of \(r.n)"
        if let m = r.medianSecs { s += " · \(When.short(m))" }
        if r.thin { s += " · too few to tell" }
        return s
    }

    /// A series' colour: the three agents' own, grey for the extra models, fainter for what belongs to no agent.
    static func colour(_ key: String) -> Color {
        if ["claude", "codex", "agy"].contains(key) { return Tint.vendor(key) }
        return key == "unsplit" || key == "none" ? Theme.faint : Theme.muted
    }

    static func pct(_ rate: Double?) -> String { rate.map { "\(Int(($0 * 100).rounded()))%" } ?? "–" }
    static func took(_ secs: Double?) -> String { secs.map(When.took) ?? "–" }
    static func date(_ t: Double) -> String { Date(timeIntervalSince1970: t).formatted(date: .abbreviated, time: .omitted) }
}

/// A stacked bar a day, a colour per agent.
private struct UsageChart: View {
    struct Bar: Identifiable {
        let day: Date
        let series: String
        let value: Double
        var id: String { "\(day.timeIntervalSince1970) \(series)" }
    }

    let days: [UsageDay]
    let time: Bool
    let name: (String) -> String

    private static let order = ["claude", "codex", "agy"]
    private static let parse: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    /// The series in the order they stack: the three agents, the extra ones, then what belongs to no agent.
    private var series: [String] {
        func rank(_ k: String) -> Int { Self.order.firstIndex(of: k) ?? (k == "unsplit" || k == "none" ? 99 : 9) }
        return Set(days.flatMap { (time ? $0.secs : $0.tasks).keys }).sorted { (rank($0), $0) < (rank($1), $1) }
    }

    var body: some View {
        let keys = series
        let top = days.map { d in (time ? d.secs : d.tasks).values.reduce(0, +) }.max() ?? 0
        // Time is drawn in the unit that suits the tallest day.
        let unit: Double = !time ? 1 : top > 7200 ? 3600 : top > 120 ? 60 : 1
        let mark = !time ? "" : unit == 3600 ? "h" : unit == 60 ? "m" : "s"
        let bars: [Bar] = days.flatMap { d -> [Bar] in
            guard let day = Self.parse.date(from: d.day) else { return [] }
            let values = time ? d.secs : d.tasks
            return keys.compactMap { k -> Bar? in
                guard let v = values[k], v > 0 else { return nil }
                return Bar(day: day, series: name(k), value: v / unit)
            }
        }
        Group {
            if top <= 0 {
                Text(time ? "No agent time recorded in these days." : "No tasks in these days.")
                    .font(.ui(.callout))
                    .foregroundStyle(Theme.muted)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Chart(bars) { b in
                    BarMark(x: .value("Day", b.day, unit: .day), y: .value(time ? "Time" : "Tasks", b.value))
                        .foregroundStyle(by: .value("Agent", b.series))
                }
                .chartForegroundStyleScale(domain: keys.map(name), range: keys.map(UsageView.colour))
                .chartXScale(domain: span)
                .chartXAxis {
                    AxisMarks(values: .automatic(desiredCount: days.count <= 7 ? days.count : 4)) { _ in
                        AxisValueLabel(format: .dateTime.month(.abbreviated).day())
                    }
                }
                .chartYAxis {
                    AxisMarks(values: .automatic(desiredCount: 4)) { v in
                        AxisGridLine().foregroundStyle(Theme.rule)
                        AxisValueLabel {
                            if let n = v.as(Double.self) { Text(String(format: "%g", n) + mark) }
                        }
                    }
                }
                .chartLegend(position: .bottom, alignment: .leading, spacing: 10)
                .frame(height: 220)
                .accessibilityLabel(time ? "Agent time a day, by agent" : "Tasks a day, by agent")
            }
        }
        .card()
    }

    /// From the first day to the end of the last, so empty days at either end keep their place.
    private var span: ClosedRange<Date> {
        let first = days.first.flatMap { Self.parse.date(from: $0.day) } ?? Date()
        let last = days.last.flatMap { Self.parse.date(from: $0.day) } ?? first
        return first...max(first, last).addingTimeInterval(86400)
    }
}

/// One line of a table: a name, perhaps a lamp, and a value per column.
struct StatRow: Identifiable {
    let id: String
    var lamp: Color? = nil
    let title: String
    var note: String? = nil
    let cells: [String]
    /// Columns whose value is too thin to lean on, drawn fainter.
    var faint: [Bool] = []
    /// Where a press on the name goes.
    var route: Route? = nil
}

/// A small table that is a grid where there is room, and a stack of rows with their values written out where
/// there isn't (an iPhone).
struct StatTable: View {
    let first: String
    let columns: [String]
    let rows: [StatRow]
    /// Narrow, each value gets a line of its own instead of running on one line.
    var lines = false

    var body: some View {
        ViewThatFits(in: .horizontal) {
            wide
            narrow
        }
        .card(padding: 0)
    }

    private var wide: some View {
        Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 20, verticalSpacing: 0) {
            GridRow {
                Text(first).frame(maxWidth: .infinity, alignment: .leading)
                ForEach(columns, id: \.self) { Text($0) }
            }
            .font(.ui(.caption))
            .foregroundStyle(Theme.muted)
            .padding(.vertical, 8)
            ForEach(rows) { r in
                Rectangle().fill(Theme.rule).frame(height: 1).gridCellUnsizedAxes(.horizontal)
                GridRow {
                    name(r).frame(maxWidth: .infinity, alignment: .leading)
                    ForEach(Array(r.cells.enumerated()), id: \.offset) { i, cell in
                        Text(cell).font(.ui(.callout)).monospacedDigit().lineLimit(1)
                            .foregroundStyle(i < r.faint.count && r.faint[i] ? Theme.faint : Theme.text)
                    }
                }
                .padding(.vertical, 9)
            }
        }
        .padding(.horizontal, 14)
    }

    private var narrow: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.element.id) { n, r in
                if n > 0 { Rectangle().fill(Theme.rule).frame(height: 1) }
                VStack(alignment: .leading, spacing: 4) {
                    name(r)
                    let pairs = zip(columns, r.cells).filter { !$0.1.isEmpty && $0.1 != "–" }
                    if lines {
                        ForEach(Array(pairs.enumerated()), id: \.offset) { _, p in
                            Text("\(p.0): \(p.1)").font(.ui(.caption)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
                        }
                    } else {
                        Text(pairs.map { "\($0.0.lowercased()) \($0.1)" }.joined(separator: " · "))
                            .font(.ui(.caption))
                            .foregroundStyle(Theme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }
        }
    }

    @ViewBuilder private func name(_ r: StatRow) -> some View {
        let label = HStack(spacing: 7) {
            if let lamp = r.lamp { Lamp(color: lamp) }
            Text(r.title).font(.ui(.callout).weight(.medium)).foregroundStyle(Theme.text).lineLimit(1)
            if let note = r.note { Text(note).font(.ui(.caption)).foregroundStyle(Theme.muted).lineLimit(1) }
        }
        if let route = r.route {
            RouteLink(route: route) { label }.buttonStyle(.plain).help("What agents are told about this project")
        } else {
            label
        }
    }
}
