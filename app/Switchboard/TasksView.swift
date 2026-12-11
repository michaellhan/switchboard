import SwiftUI

/// The left column: new task, approvals waiting on you, the tasks, and the vendors' quota at the bottom.
struct Sidebar: View {
    @EnvironmentObject var store: Store
    let current: Route?
    let go: (Route) -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Mark()
                Text("Switchboard").font(.headline)
                Spacer()
                Button { go(.settings) } label: {
                    Image(systemName: "gearshape").font(.body).frame(width: 30, height: 30).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(current == .settings ? Theme.text : Theme.muted)
                .accessibilityLabel("Settings")
            }
            .padding(.horizontal, 16)
            .padding(.top, 10)
            .padding(.bottom, 8)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    Button { go(.compose) } label: {
                        HStack(spacing: 9) {
                            Image(systemName: "square.and.pencil").frame(width: 16)
                            Text("New task")
                            Spacer()
                        }
                        .font(.callout.weight(.medium))
                        .rowBackground(selected: current == .compose)
                    }
                    .buttonStyle(.plain)
                    .keyboardShortcut("n", modifiers: .command)

                    if let e = store.error {
                        Label(e, systemImage: "exclamationmark.triangle.fill")
                            .font(.caption)
                            .foregroundStyle(Theme.bad)
                            .padding(9)
                    }
                    if let d = store.tasks {
                        if !d.approvals.isEmpty {
                            SectionLabel("Needs you").sectionSpacing()
                            ForEach(d.approvals) { ApprovalCard(approval: $0).padding(.bottom, 6) }
                        }
                        let live = d.tasks.filter(\.isLive)
                        let rest = d.tasks.filter { !$0.isLive }
                        if !live.isEmpty {
                            SectionLabel("Running").sectionSpacing()
                            ForEach(live) { row($0, now: d.now) }
                        }
                        if !rest.isEmpty {
                            SectionLabel("Earlier").sectionSpacing()
                            ForEach(rest) { row($0, now: d.now) }
                        }
                        if d.tasks.isEmpty {
                            Text("No tasks yet.").font(.callout).foregroundStyle(Theme.muted).padding(9)
                        }
                    } else if !store.configured {
                        Text("Add your switchboard server in Settings.").font(.callout).foregroundStyle(Theme.muted).padding(9)
                    } else if store.error == nil {
                        ProgressView().controlSize(.small).padding(9)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.bottom, 12)
            }
            .refreshable { await store.refresh() }

            QuotaStrip(selected: current == .quota) { go(.quota) }
        }
        .background(Theme.sidebar)
    }

    private func row(_ t: TaskItem, now: Double) -> some View {
        Button { go(.task(t.id)) } label: {
            HStack(alignment: .top, spacing: 9) {
                Lamp(color: Tint.task(t), live: t.isLive && t.status != "queued").padding(.top, 5)
                VStack(alignment: .leading, spacing: 2) {
                    Text(t.title).font(.callout).foregroundStyle(Theme.text).lineLimit(1)
                    Text("\(Names.status[t.status] ?? t.status) · \(t.repo.isEmpty ? "no repo" : t.repo) · \(When.ago(t.updatedAt, now: now))")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            .rowBackground(selected: current == .task(t.id))
        }
        .buttonStyle(.plain)
    }
}

private extension View {
    func rowBackground(selected: Bool) -> some View {
        self.padding(.horizontal, 9)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(selected ? Theme.rule : Color.clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    func sectionSpacing() -> some View {
        self.padding(.horizontal, 9).padding(.top, 16).padding(.bottom, 5)
    }
}

/// The three subscriptions as lines at the foot of the sidebar: name, how much of the tightest window is used.
struct QuotaStrip: View {
    @EnvironmentObject var store: Store
    let selected: Bool
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    SectionLabel("Quota")
                    Spacer()
                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .bold)).foregroundStyle(Theme.faint)
                }
                ForEach(["claude", "codex", "agy"], id: \.self) { id in
                    QuotaStripRow(id: id, verdict: store.state?.vendors[id])
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(selected ? Theme.rule.opacity(0.6) : Color.clear)
            .overlay(alignment: .top) { Rectangle().fill(Theme.rule).frame(height: 1) }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Quota and routing")
    }
}

private struct QuotaStripRow: View {
    let id: String
    let verdict: VendorVerdict?

    var body: some View {
        let used = verdict?.windows.compactMap(\.usedPct).max()
        HStack(spacing: 8) {
            Lamp(color: Tint.vendor(id))
            Text(Names.vendors[id] ?? id).font(.caption.weight(.medium)).foregroundStyle(Theme.text)
                .frame(width: 76, alignment: .leading)
            Meter(value: (used ?? 0) / 100, color: Tint.quota(verdict?.state ?? "unknown"))
            Text(used.map { "\(Int($0.rounded()))%" } ?? "–")
                .font(.caption2.monospaced())
                .foregroundStyle(Theme.muted)
                .frame(width: 34, alignment: .trailing)
        }
    }
}

/// A step an agent can't take without you.
struct ApprovalCard: View {
    @EnvironmentObject var store: Store
    let approval: Approval

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                Lamp(color: Theme.warn, live: true)
                Text("\(Names.vendor(approval.vendor, store.state)) asks · #\(approval.task_id)")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Theme.muted)
            }
            Text(approval.summary).font(.callout.weight(.medium)).fixedSize(horizontal: false, vertical: true)
            if let d = approval.detail, !d.isEmpty {
                Text(d).font(.caption.monospaced()).foregroundStyle(Theme.muted).lineLimit(6).textSelection(.enabled)
            }
            HStack(spacing: 8) {
                Button("Allow") { Task { await store.decide(approval.id, allow: true) } }.buttonStyle(InkButton())
                Button("Deny") { Task { await store.decide(approval.id, allow: false) } }.buttonStyle(QuietButton(tint: Theme.bad))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(padding: 12)
    }
}

/// One task as a transcript: what was asked, who took it, what it did, how it ended.
struct TaskDetailView: View {
    @EnvironmentObject var store: Store
    let id: Int
    @State private var task: TaskItem?
    @State private var events: [TaskEvent] = []
    @State private var problem: String?

    private var approvals: [Approval] { (store.tasks?.approvals ?? []).filter { $0.task_id == id } }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if let t = task {
                        header(t)
                        if t.prompt.contains("\n") {
                            Text(t.prompt)
                                .textSelection(.enabled)
                                .padding(12)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(Theme.inset, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }
                        Rectangle().fill(Theme.rule).frame(height: 1).padding(.vertical, 4)
                        if events.isEmpty {
                            Text(t.status == "queued" ? "Waiting for a free worker." : "Nothing logged yet.")
                                .font(.callout)
                                .foregroundStyle(Theme.muted)
                        }
                        ForEach(events) { e in
                            EventRow(event: e).id(e.id)
                        }
                        ForEach(approvals) { ApprovalCard(approval: $0) }
                        if let r = t.result, !r.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                SectionLabel("Result")
                                Text(r).font(.callout).textSelection(.enabled)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .card()
                        }
                        Color.clear.frame(height: 1).id("end")
                    } else if let problem {
                        Text(problem).foregroundStyle(Theme.bad)
                    } else {
                        ProgressView().frame(maxWidth: .infinity).padding(.top, 60)
                    }
                }
                .frame(maxWidth: 760, alignment: .leading)
                .padding(.horizontal, 24)
                .padding(.vertical, 20)
                .frame(maxWidth: .infinity)
            }
            .onChange(of: events.count) { withAnimation { proxy.scrollTo("end", anchor: .bottom) } }
        }
        .background(Theme.bg)
        .safeAreaInset(edge: .bottom, spacing: 0) { bar }
        .navigationTitle("Task #\(id)")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .task(id: id) {
            while !Task.isCancelled {
                await load()
                try? await Task.sleep(for: .seconds(3))
            }
        }
    }

    private func header(_ t: TaskItem) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Lamp(color: Tint.task(t), live: t.isLive && t.status != "queued", size: 9)
                Text(Names.status[t.status] ?? t.status).font(.callout.weight(.semibold))
                Text("#\(t.id)").font(.callout.monospaced()).foregroundStyle(Theme.muted)
            }
            Text(t.title).font(.title2.weight(.semibold)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            if let v = t.vendor {
                PatchLine(pick: Pick(vendor: v, model: t.model ?? "", billing: nil))
            }
            Text(meta(t)).font(.caption.monospaced()).foregroundStyle(Theme.muted).textSelection(.enabled)
        }
    }

    @ViewBuilder private var bar: some View {
        if let t = task, t.isLive || t.canRetry || link(t) != nil {
            HStack(spacing: 10) {
                if let l = link(t) {
                    Link(destination: l) { Label("Open link", systemImage: "arrow.up.right") }.buttonStyle(QuietButton())
                }
                Spacer()
                if t.isLive {
                    Button("Cancel task") { Task { await store.act(t.id, "cancel"); await load() } }
                        .buttonStyle(QuietButton(tint: Theme.bad))
                }
                if t.canRetry {
                    Button("Retry") { Task { await store.act(t.id, "retry"); await load() } }.buttonStyle(InkButton())
                }
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 10)
            .background(Theme.bg)
            .overlay(alignment: .top) { Rectangle().fill(Theme.rule).frame(height: 1) }
        }
    }

    private func link(_ t: TaskItem) -> URL? {
        guard let u = t.url, u.hasPrefix("http") else { return nil }
        return URL(string: u)
    }

    private func load() async {
        do {
            let d = try await store.detail(id, after: events.last?.id ?? 0)
            task = d.task
            events.append(contentsOf: d.events.filter { e in !events.contains { $0.id == e.id } })
            problem = nil
        } catch {
            if task == nil { problem = error.localizedDescription }
        }
    }

    private func meta(_ t: TaskItem) -> String {
        var parts = [t.repo.isEmpty ? "no repo" : t.repo, t.taskClass.replacingOccurrences(of: "_", with: " ")]
        if let h = t.host { parts.append(h) }
        if let p = t.vendorPin { parts.append("picked \(Names.vendor(p, store.state))") }
        if let b = t.branch { parts.append(b) }
        return parts.joined(separator: " · ")
    }
}

/// One line of a task's log. An agent's own output is tagged with its vendor and hangs off a rule in that
/// vendor's colour, so the implementer and the reviewer read apart.
struct EventRow: View {
    let event: TaskEvent

    var body: some View {
        switch event.kind {
        case "info", "route", "status":
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(clock).font(.caption2.monospaced()).foregroundStyle(Theme.muted)
                Text(event.text).font(.caption).foregroundStyle(Theme.muted).textSelection(.enabled)
            }
        case "error", "limit":
            Label(event.text, systemImage: "exclamationmark.triangle.fill").font(.callout).foregroundStyle(Theme.bad)
                .textSelection(.enabled)
        case "approval":
            Label(event.text, systemImage: "hand.raised.fill").font(.callout).foregroundStyle(Theme.warn)
        case "review", "result":
            VStack(alignment: .leading, spacing: 5) {
                SectionLabel(event.kind)
                Text(event.text).font(.callout).textSelection(.enabled)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 4)
        default:
            Text(event.text)
                .font(.callout)
                .textSelection(.enabled)
                .padding(.leading, 12)
                .padding(.vertical, 1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .overlay(alignment: .leading) { Capsule().fill(Tint.vendor(event.kind)).frame(width: 2) }
        }
    }

    private var clock: String {
        Date(timeIntervalSince1970: event.at).formatted(date: .omitted, time: .shortened)
    }
}
