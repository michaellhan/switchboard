import SwiftUI

struct TasksView: View {
    @EnvironmentObject var store: Store

    var body: some View {
        List {
            if store.error != nil { ErrorBanner() }
            if let d = store.tasks {
                if !d.approvals.isEmpty {
                    Section("Needs your OK") {
                        ForEach(d.approvals) { ApprovalRow(approval: $0) }
                    }
                }
                Section("Tasks") {
                    if d.tasks.isEmpty {
                        Text("No tasks yet. Start one from New task.").foregroundStyle(.secondary)
                    }
                    ForEach(d.tasks) { t in
                        NavigationLink(value: t.id) { TaskRow(task: t, now: d.now) }
                    }
                }
            } else if store.configured, store.error == nil {
                ProgressView()
            } else if !store.configured {
                Text("Add your switchboard server in Settings.").foregroundStyle(.secondary)
            }
        }
        .navigationTitle("Tasks")
        .navigationDestination(for: Int.self) { TaskDetailView(id: $0) }
        .refreshable { await store.refresh() }
    }
}

struct ApprovalRow: View {
    @EnvironmentObject var store: Store
    let approval: Approval

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Task #\(approval.task_id) · \(Names.vendor(approval.vendor, store.state)) asks")
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(approval.summary).font(.body.weight(.medium))
            if let d = approval.detail, !d.isEmpty {
                Text(d)
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(8)
                    .textSelection(.enabled)
            }
            HStack {
                Button("Allow") { Task { await store.decide(approval.id, allow: true) } }
                    .buttonStyle(.borderedProminent)
                Button("Deny", role: .destructive) { Task { await store.decide(approval.id, allow: false) } }
                    .buttonStyle(.bordered)
            }
        }
        .padding(.vertical, 4)
    }
}

struct TaskRow: View {
    @EnvironmentObject var store: Store
    let task: TaskItem
    let now: Double

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                Text("#\(task.id) \(task.title)").lineLimit(2)
                Spacer(minLength: 8)
                Pill(text: Names.status[task.status] ?? task.status, color: Tint.task(task.status))
            }
            Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
        }
        .padding(.vertical, 2)
    }

    private var subtitle: String {
        var parts = [task.repo]
        if let v = task.vendor { parts.append("\(Names.vendor(v, store.state)) \(task.model ?? "")".trimmingCharacters(in: .whitespaces)) }
        if let h = task.host { parts.append(h) }
        parts.append(When.ago(task.updatedAt, now: now))
        return parts.joined(separator: " · ")
    }
}

struct TaskDetailView: View {
    @EnvironmentObject var store: Store
    let id: Int
    @State private var task: TaskItem?
    @State private var events: [TaskEvent] = []
    @State private var problem: String?

    var body: some View {
        ScrollViewReader { proxy in
            List {
                if let t = task {
                    Section {
                        HStack {
                            Pill(text: Names.status[t.status] ?? t.status, color: Tint.task(t.status))
                            Spacer()
                            Text(meta(t)).font(.caption).foregroundStyle(.secondary)
                        }
                        Text(t.prompt).textSelection(.enabled)
                        if let r = t.result, !r.isEmpty {
                            Text(r).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
                        }
                        if let u = t.url, let link = URL(string: u), u.hasPrefix("http") {
                            Link(u, destination: link).font(.callout).lineLimit(1)
                        }
                        if t.isLive || t.canRetry {
                            HStack {
                                if t.isLive {
                                    Button("Cancel task", role: .destructive) { Task { await store.act(t.id, "cancel"); await load() } }
                                }
                                if t.canRetry {
                                    Button("Retry") { Task { await store.act(t.id, "retry"); await load() } }
                                }
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                    Section("Log") {
                        if events.isEmpty { Text("No events yet.").foregroundStyle(.secondary) }
                        ForEach(events) { e in
                            VStack(alignment: .leading, spacing: 2) {
                                Text("\(clock(e.at)) \(e.kind)")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(kindColor(e.kind))
                                Text(e.text).font(.caption.monospaced()).textSelection(.enabled)
                            }
                            .id(e.id)
                        }
                    }
                } else if let problem {
                    Text(problem).foregroundStyle(.red)
                } else {
                    ProgressView()
                }
            }
            .onChange(of: events.count) {
                if let last = events.last { withAnimation { proxy.scrollTo(last.id, anchor: .bottom) } }
            }
        }
        .navigationTitle("Task #\(id)")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .task(id: id) {
            events = []
            while !Task.isCancelled {
                await load()
                try? await Task.sleep(for: .seconds(3))
            }
        }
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
        var parts = [t.repo, t.taskClass.replacingOccurrences(of: "_", with: " ")]
        if let p = t.vendorPin { parts.append("picked \(Names.vendor(p, store.state))") }
        if let b = t.branch { parts.append(b) }
        return parts.joined(separator: " · ")
    }

    private func clock(_ at: Double) -> String {
        Date(timeIntervalSince1970: at).formatted(date: .omitted, time: .shortened)
    }

    private func kindColor(_ kind: String) -> Color {
        switch kind {
        case "error", "limit": .red
        case "approval": .orange
        case "route", "info": .secondary
        case "tool": .blue
        default: .primary
        }
    }
}
