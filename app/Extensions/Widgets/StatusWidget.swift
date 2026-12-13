import SwiftUI
import WidgetKit

// The widget: what is running, how many tasks need you, and the three subscriptions' quota. It asks the daemon
// itself (every 15 minutes or so, when the system lets it) and is told to redraw by the app when something changes.

struct StatusEntry: TimelineEntry {
    let date: Date
    var snapshot: SBSnapshot?
    /// Why there is nothing to show: this device isn't paired, or the server can't be reached and nothing was kept.
    var problem: String?
    /// The picture is an old one: the server didn't answer this time.
    var old = false

    static let sample = StatusEntry(date: .now, snapshot: SBSnapshot(
        at: Date().timeIntervalSince1970,
        running: [
            SBTask(id: 1, title: "Add a dark mode switch to Settings", status: "running", vendor: "claude"),
            SBTask(id: 2, title: "Fix the flaky upload test", status: "testing", vendor: "codex"),
        ],
        approvals: [SBApproval(id: 1, task: 1, vendor: "claude", summary: "Run npm install")],
        quota: [SBQuota(vendor: "claude", usedPct: 42, state: "green"), SBQuota(vendor: "codex", usedPct: 71, state: "amber"), SBQuota(vendor: "agy", usedPct: 18, state: "green")]))
}

struct StatusProvider: TimelineProvider {
    func placeholder(in context: Context) -> StatusEntry { .sample }

    func getSnapshot(in context: Context, completion: @escaping @Sendable (StatusEntry) -> Void) {
        if context.isPreview { return completion(.sample) }
        Task { completion(await Self.load()) }
    }

    func getTimeline(in context: Context, completion: @escaping @Sendable (Timeline<StatusEntry>) -> Void) {
        Task {
            let entry = await Self.load()
            completion(Timeline(entries: [entry], policy: .after(Date().addingTimeInterval(15 * 60))))
        }
    }

    static func load() async -> StatusEntry {
        let kept = SBShared.snapshot
        // The app just wrote a fresh picture and asked for a redraw: no need to ask the server again.
        if let kept, Date().timeIntervalSince1970 - kept.at < 20 { return StatusEntry(date: .now, snapshot: kept) }
        do {
            let fresh = try await SBClient.paired(timeout: 8).snapshot()
            SBShared.snapshot = fresh
            return StatusEntry(date: .now, snapshot: fresh)
        } catch let e as SBError where e == .notPaired {
            return StatusEntry(date: .now, problem: "Open Switchboard to set it up.")
        } catch {
            if let kept { return StatusEntry(date: .now, snapshot: kept, old: true) }
            return StatusEntry(date: .now, problem: "Can't reach switchboard.")
        }
    }
}

struct StatusWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "SwitchboardStatus", provider: StatusProvider()) { entry in
            StatusWidgetView(entry: entry)
                .containerBackground(for: .widget) { Palette.bg }
        }
        .configurationDisplayName("Switchboard")
        .description("What is running, what needs you, and how much quota is left.")
        .supportedFamilies(Self.families)
    }

    private static var families: [WidgetFamily] {
        #if os(iOS)
        [.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular, .accessoryInline]
        #else
        [.systemSmall, .systemMedium]
        #endif
    }
}

/// The widget in whichever size the system asks for.
private struct StatusWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: StatusEntry

    var body: some View { StatusView(entry: entry, family: family) }
}

struct StatusView: View {
    let entry: StatusEntry
    let family: WidgetFamily

    private var snap: SBSnapshot? { entry.snapshot }
    private var running: [SBTask] { snap?.running ?? [] }
    private var asks: [SBApproval] { snap?.approvals ?? [] }
    /// Where a tap on the widget as a whole goes: the task that needs you, else the newest running one.
    private var link: URL {
        if let a = asks.first { return SBLink.task(a.task) }
        if let t = running.first { return t.link }
        return SBLink.open
    }
    private var runningWords: String { running.isEmpty ? "Nothing running" : "\(running.count) running" }
    private var needsWords: String { "\(asks.count) need\(asks.count == 1 ? "s" : "") you" }

    var body: some View {
        Group {
            switch family {
            case .systemMedium: medium
            #if os(iOS)
            case .accessoryCircular: circular
            case .accessoryRectangular: rectangular
            case .accessoryInline: Text(asks.isEmpty ? runningWords : "\(runningWords), \(needsWords)")
            #endif
            default: small
            }
        }
        .widgetURL(link)
    }

    // MARK: Small

    private var small: some View {
        VStack(alignment: .leading, spacing: 0) {
            title
            Spacer(minLength: 6)
            if let problem = entry.problem {
                Text(problem).font(.caption).foregroundStyle(Palette.muted)
                Spacer(minLength: 0)
            } else {
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    Text(running.isEmpty ? "Idle" : "\(running.count)")
                        .font(.system(size: running.isEmpty ? 22 : 30, weight: .semibold, design: .rounded))
                        .foregroundStyle(running.isEmpty ? Palette.muted : Palette.text)
                    if !running.isEmpty { Text("running").font(.caption).foregroundStyle(Palette.muted) }
                }
                .lineLimit(1)
                .minimumScaleFactor(0.7)
                .accessibilityElement()
                .accessibilityLabel(runningWords)
                if asks.isEmpty, let t = running.first {
                    Text(t.title).font(.caption).foregroundStyle(Palette.muted).lineLimit(1)
                }
                needs.padding(.top, 2)
                Spacer(minLength: 8)
                VStack(spacing: 5) {
                    ForEach(snap?.quota ?? []) { q in
                        HStack(spacing: 6) {
                            Dot(color: Palette.vendor(q.vendor), size: 6)
                            Bar(value: (q.usedPct ?? 0) / 100, color: Palette.quota(q.state))
                        }
                        .accessibilityElement()
                        .accessibilityLabel("\(SBWords.vendors[q.vendor] ?? q.vendor): \(q.usedPct.map { "\(Int($0.rounded())) percent used" } ?? "no reading")")
                    }
                }
            }
        }
    }

    private var title: some View {
        HStack(spacing: 6) {
            Logo(size: 14)
            Text("Switchboard").font(.caption.weight(.semibold)).foregroundStyle(Palette.text)
            Spacer(minLength: 0)
            if entry.old { Image(systemName: "wifi.slash").font(.caption2).foregroundStyle(Palette.faint).accessibilityLabel("Not updated") }
        }
    }

    @ViewBuilder private var needs: some View {
        if !asks.isEmpty {
            HStack(spacing: 5) {
                Dot(color: Palette.warn, size: 7)
                Text(needsWords).font(.caption.weight(.semibold)).foregroundStyle(Palette.text)
            }
        }
    }

    // MARK: Medium

    private var medium: some View {
        HStack(alignment: .top, spacing: 14) {
            VStack(alignment: .leading, spacing: 6) {
                title
                if let problem = entry.problem {
                    Text(problem).font(.caption).foregroundStyle(Palette.muted)
                } else {
                    HStack(spacing: 8) {
                        Text(runningWords).font(.caption).foregroundStyle(Palette.muted)
                        needs
                    }
                    // As many tasks as the widget has room for: its height differs from one device to the next.
                    ViewThatFits(in: .vertical) {
                        list(3)
                        list(2)
                        list(1)
                        list(0)
                    }
                }
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            VStack(alignment: .leading, spacing: 7) {
                Text("QUOTA").font(.system(size: 9, weight: .semibold, design: .monospaced)).tracking(0.9).foregroundStyle(Palette.muted)
                ForEach(snap?.quota ?? []) { q in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 5) {
                            Dot(color: Palette.vendor(q.vendor), size: 6)
                            Text(SBWords.vendors[q.vendor] ?? q.vendor).font(.caption2.weight(.medium)).foregroundStyle(Palette.text).lineLimit(1)
                            Spacer(minLength: 2)
                            Text(q.usedPct.map { "\(Int($0.rounded()))%" } ?? "–").font(.caption2.monospaced()).foregroundStyle(Palette.muted)
                        }
                        Bar(value: (q.usedPct ?? 0) / 100, color: Palette.quota(q.state))
                    }
                    .accessibilityElement(children: .combine)
                }
                Spacer(minLength: 0)
            }
            .frame(width: 112)
        }
    }

    /// What needs you first, then the newest running tasks, `most` rows at most.
    private func list(_ most: Int) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if let a = asks.first, most > 0 {
                Link(destination: SBLink.task(a.task)) {
                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                        Dot(color: Palette.warn, size: 7)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(a.summary.isEmpty ? "A task is waiting for your OK" : a.summary)
                                .font(.caption.weight(.medium)).foregroundStyle(Palette.text).lineLimit(1)
                            Text("\(SBWords.vendors[a.vendor] ?? snap?.names[a.vendor] ?? "An agent") asks").font(.caption2).foregroundStyle(Palette.muted).lineLimit(1)
                        }
                    }
                }
            }
            ForEach(running.prefix(max(0, most - (asks.isEmpty ? 0 : 1)))) { t in
                Link(destination: t.link) { row(t) }
            }
        }
    }

    /// A running task: its lamp, its title, and who is running it.
    private func row(_ t: SBTask) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
            Dot(color: Palette.status(t.status, vendor: t.vendor, live: Palette.faint), size: 7)
            VStack(alignment: .leading, spacing: 1) {
                Text(t.title).font(.caption.weight(.medium)).foregroundStyle(Palette.text).lineLimit(1)
                Text(who(t)).font(.caption2).foregroundStyle(Palette.muted).lineLimit(1)
            }
        }
    }

    /// "Codex · Testing", or "Queued" before anyone has it.
    private func who(_ t: SBTask) -> String {
        guard let v = t.vendor, !v.isEmpty, let snap else { return SBWords.status(t.status) }
        return "\(snap.who(t)) · \(SBWords.status(t.status))"
    }

    // MARK: Lock screen

    #if os(iOS)
    private var circular: some View {
        ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: -1) {
                Text("\(asks.isEmpty ? running.count : asks.count)").font(.system(size: 20, weight: .semibold, design: .rounded))
                Text(asks.isEmpty ? "live" : "ask").font(.system(size: 9, weight: .medium))
            }
        }
        .accessibilityElement()
        .accessibilityLabel(asks.isEmpty ? runningWords : needsWords)
    }

    private var rectangular: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text("Switchboard").font(.headline)
            if let problem = entry.problem {
                Text(problem).font(.caption)
            } else {
                Text(asks.isEmpty ? runningWords : "\(runningWords) · \(needsWords)").font(.caption)
                if let t = running.first { Text(t.title).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    #endif
}
