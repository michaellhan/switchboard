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

/// One task as a transcript: what was asked, who took it, what it did, how it ended. Under it, a box to message
/// the session: follow up, steer it while it works, or ask about it on the side.
struct TaskDetailView: View {
    @EnvironmentObject var store: Store
    let id: Int
    @State private var task: TaskItem?
    @State private var events: [TaskEvent] = []
    @State private var messages: [SessionMessage] = []
    @State private var problem: String?
    // The reply box. RootView makes this view once per task (.id(id)) and the 3 s refresh only fills the state
    // above, so the text being typed stays through a refresh and starts empty on another task.
    @State private var draft = ""
    /// "queue" (Queue while it runs, Continue once it has finished), "now" or "side".
    @State private var how = "queue"
    @State private var sending = false
    @State private var sayProblem: String?
    /// A mode just picked in the chip, shown until the daemon has it.
    @State private var modePick: String?
    @State private var jump = 0
    @FocusState private var typing: Bool

    private var approvals: [Approval] { (store.tasks?.approvals ?? []).filter { $0.task_id == id } }
    private var side: [SessionMessage] { messages.filter { $0.kind == "side" } }
    private var waiting: [SessionMessage] { messages.filter { $0.kind != "side" && $0.state == "pending" } }
    private var live: Bool { task?.isLive ?? false }
    /// What the send button does with the text: "now" only means something while the task runs.
    private var sendHow: String { how == "side" ? "side" : live && how == "now" ? "now" : "queue" }
    private var trimmed: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
    /// Changes when something lands at the foot of the transcript, or a message was just sent.
    private var tail: String { "\(events.count)|\(side.count)|\(side.filter { $0.answer != nil }.count)|\(jump)" }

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
                            EventRow(event: e, vendor: t.vendor).id(e.id)
                        }
                        ForEach(approvals) { ApprovalCard(approval: $0) }
                        if let r = t.result, !r.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                SectionLabel(t.planned ? "Plan" : "Result")
                                Text(r).font(.callout).textSelection(.enabled)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .card()
                        }
                        if !side.isEmpty { sideChat }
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
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: tail) { withAnimation { proxy.scrollTo("end", anchor: .bottom) } }
        }
        .background(Theme.bg)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let t = task { reply(t) }
        }
        .navigationTitle("Task #\(id)")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        // Queue and Continue are the same choice; Send now goes away when the task stops.
        .onChange(of: live) { if how != "side" { how = "queue" } }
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

    /// Questions asked on the side, answered from a copy of the session.
    private var sideChat: some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel("Side chat · the task doesn't see this")
            VStack(alignment: .leading, spacing: 4) {
                ForEach(side) { m in
                    Text(m.text).font(.callout.weight(.semibold)).textSelection(.enabled)
                        .padding(.top, m.id == side.first?.id ? 0 : 8)
                    if let a = m.answer {
                        Text(a).font(.callout).textSelection(.enabled)
                    } else {
                        HStack(spacing: 8) {
                            Lamp(color: Theme.faint, live: true)
                            Text("answering…").font(.callout).foregroundStyle(Theme.muted)
                        }
                    }
                }
            }
            .padding(.leading, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(alignment: .leading) { Capsule().fill(Theme.rule).frame(width: 2) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
    }

    // MARK: The reply box

    private func reply(_ t: TaskItem) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if !waiting.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(waiting) { pending($0) }
                }
            }
            VStack(alignment: .leading, spacing: 8) {
                TextField(how == "side" ? "Ask about this task…" : live ? "Message it while it works…" : "Follow up…",
                          text: $draft, axis: .vertical)
                    .lineLimit(1...6)
                    .textFieldStyle(.plain)
                    .font(.body)
                    .focused($typing)
                    .padding(.horizontal, 4)
                    .padding(.top, 2)
                    .accessibilityLabel("Message this session")
                HStack(spacing: 8) {
                    // Chips on the left and the task's buttons on the right; on a narrow screen the row scrolls.
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 6) {
                            chips(t)
                            Spacer(minLength: 8)
                            buttons(t)
                        }
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                chips(t)
                                buttons(t)
                            }
                            .padding(.vertical, 1)
                        }
                    }
                    Button { Task { await send() } } label: { SendFace(ready: !trimmed.isEmpty, busy: sending) }
                        .buttonStyle(.plain)
                        .disabled(trimmed.isEmpty || sending)
                        .keyboardShortcut(.return, modifiers: .command)
                        .accessibilityLabel("Send message")
                }
            }
            .padding(12)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(typing ? Theme.faint : Theme.rule))
            .shadow(color: .black.opacity(0.05), radius: 10, y: 3)
            if let sayProblem {
                Text(sayProblem).font(.caption).foregroundStyle(Theme.bad).padding(.horizontal, 4)
            }
            Text(hint).font(.caption).foregroundStyle(Theme.muted).padding(.horizontal, 4)
        }
        .frame(maxWidth: 760, alignment: .leading)
        .padding(.horizontal, 24)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity)
        .background(Theme.bg)
    }

    /// Same words as the web dashboard's HOW.
    private var hint: String {
        switch sendHow {
        case "side": "Side chat: answered from a copy of the session. The task doesn't see it and nothing changes."
        case "now": "Sent now: it steers the agent as it works (Claude and Antigravity stop and pick it up)."
        default: live ? "Queued: it gets this when its current turn ends." : "Continues this session: same context, a new run."
        }
    }

    @ViewBuilder private func chips(_ t: TaskItem) -> some View {
        let label = sendHow == "side" ? "Side chat" : sendHow == "now" ? "Send now" : live ? "Queue" : "Continue"
        let icon = sendHow == "side" ? "bubble.left.and.bubble.right" : sendHow == "now" ? "paperplane" : live ? "clock" : "arrow.turn.down.right"
        ChipMenu(icon: icon, text: label, selection: Binding(get: { sendHow }, set: { how = $0 })) {
            Text(live ? "Queue" : "Continue").tag("queue")
            if live { Text("Send now").tag("now") }
            Text("Side chat").tag("side")
        }
        .accessibilityLabel("How to send it")
        let mode = modePick ?? t.mode
        ChipMenu(icon: Modes.icon[mode] ?? "hand.raised", text: Modes.label[mode] ?? mode, tint: mode == "bypass" ? Theme.warn : Theme.text,
                 selection: Binding(get: { mode }, set: { setMode($0, from: mode) })) {
            ForEach(Modes.all, id: \.self) { Text(Modes.label[$0] ?? $0).tag($0) }
        }
        .help("How much it may do without asking")
        .accessibilityLabel("Permission mode")
    }

    @ViewBuilder private func buttons(_ t: TaskItem) -> some View {
        if let l = link(t) {
            Link(destination: l) { Label("Open link", systemImage: "arrow.up.right") }.buttonStyle(QuietButton())
        }
        if t.isLive {
            Button("Cancel") { Task { await store.act(t.id, "cancel"); await load() } }
                .buttonStyle(QuietButton(tint: Theme.bad))
                .accessibilityLabel("Cancel task")
        }
        if t.canRetry {
            Button("Retry") { Task { await store.act(t.id, "retry"); await load() } }.buttonStyle(QuietButton())
        }
        // A plan the user accepts: the same session carries it out, asking first as usual.
        if t.planned {
            Button("Go ahead") { Task { await say { try await store.message(task: id, text: "Go ahead with the plan.", mode: "ask") } } }
                .buttonStyle(InkButton())
        }
    }

    /// A message that hasn't reached the agent yet, with a way to take it back.
    private func pending(_ m: SessionMessage) -> some View {
        HStack(spacing: 0) {
            Text(m.kind == "now" ? "next · " : "queued · ").foregroundStyle(Theme.muted)
            Text(m.text).fontWeight(.medium).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail)
            Button { Task { await say { try await store.unqueue(task: id, message: m.id) } } } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(Theme.muted)
                    .padding(.horizontal, 9)
                    .padding(.vertical, Theme.tap + 2)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove this message")
        }
        .font(.callout)
        .padding(.leading, 12)
        .padding(.trailing, 3)
        .background(Theme.inset, in: Capsule())
        .overlay(Capsule().strokeBorder(Theme.rule, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
    }

    private func send() async {
        let text = trimmed
        guard !text.isEmpty, !sending else { return }
        sending = true
        defer { sending = false }
        let sent = await say { try await store.message(task: id, text: text, how: sendHow) }
        guard sent else { return }
        if trimmed == text { draft = "" }
        jump += 1
    }

    private func setMode(_ mode: String, from old: String) {
        guard mode != old else { return }
        modePick = mode
        Task {
            await say { try await store.setMode(task: id, mode: mode) }
            modePick = nil
        }
    }

    /// Run one of the session calls, show its error under the box, and reload the task.
    @discardableResult private func say(_ call: () async throws -> Void) async -> Bool {
        var ok = true
        do {
            try await call()
            sayProblem = nil
        } catch {
            sayProblem = error.localizedDescription
            ok = false
        }
        await load()
        return ok
    }

    private func link(_ t: TaskItem) -> URL? {
        guard let u = t.url, u.hasPrefix("http") else { return nil }
        return URL(string: u)
    }

    private func load() async {
        do {
            let d = try await store.detail(id, after: events.last?.id ?? 0)
            task = d.task
            messages = d.messages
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
        if t.mode != "ask" { parts.append(Modes.name[t.mode] ?? t.mode) }
        if !t.tools.isEmpty { parts.append("uses " + t.tools.map(Connectors.short).joined(separator: ", ")) }
        return parts.joined(separator: " · ")
    }
}

/// One line of a task's log. An agent's own output hangs off a rule in its vendor's colour, and what the user
/// said to the session sits on the right as a bubble.
struct EventRow: View {
    let event: TaskEvent
    /// Who runs the task: the colour of the agent's output ("text", "tool", "step"…).
    var vendor: String? = nil

    var body: some View {
        switch event.kind {
        case "user":
            Text(event.text)
                .font(.callout)
                .textSelection(.enabled)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(Theme.inset, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Theme.rule))
                .padding(.leading, 48)
                .padding(.vertical, 2)
                .frame(maxWidth: .infinity, alignment: .trailing)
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
                .overlay(alignment: .leading) { Capsule().fill(line).frame(width: 2) }
        }
    }

    /// An event tagged with a vendor keeps that vendor's colour; anything else is the task's own agent.
    private var line: Color {
        if ["claude", "codex", "agy", "local"].contains(event.kind) { return Tint.vendor(event.kind) }
        return vendor.map(Tint.vendor) ?? Theme.faint
    }

    private var clock: String {
        Date(timeIntervalSince1970: event.at).formatted(date: .omitted, time: .shortened)
    }
}
